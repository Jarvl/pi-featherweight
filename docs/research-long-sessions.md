# Simulating long sessions: research

The question: what is the best way to measure whether featherweight holds task quality and cache reuse better than stock pi as one session grows through several Masking batches, several Handoffs and several Prompts? Is SWE-bench the right tool?

## Short answer

SWE-bench is the wrong instrument for multi-Prompt sessions. Every SWE-bench variant that was checked is one Prompt per episode; the "continual" variant resets the repo and does not share a context. Its pass rate on 9B to 35B models is low and dominated by model ability. It remains useful for one thing: long single-Prompt sessions with a shrunken Window. That is how NVIDIA and the Complexity Trap paper used it.

The better design has four parts:

1. **Long scripted scenario tests** for the mechanics. The scenario harness already sends several Prompts into one real pi session.
2. **A chained-task benchmark** that sends 6 to 10 dependent Tasks into one pi session over RPC, grading each one before sending the next.
3. **Fork-and-continue replay** from saved sessions, for checking a setting at one Handoff or Masking batch.
4. **Offline replay of saved streams**, which only screens mechanics and cache churn. It cannot measure quality.

Four findings change the working view:

- **Report pass rate against a control, not by position alone.** The chain benchmark should report the chain penalty: isolated pass rate minus in-chain pass rate at each position. Multi-turn degradation in the literature shows up at the second turn and is mostly unreliability, not a smooth slope.
- **A smaller Window is a reasonable dial, with two caveats.** It understates degradation that comes from absolute length. In this project it also moves stock pi's compaction point unevenly, because `reserveTokens` is a fixed 16,384 tokens. It needs matched compaction settings per arm.
- **Offline replay of saved streams cannot measure quality.** The recorded replies were generated against the old Requests. The replay designs in the literature that do measure quality re-run the model from a forked state.
- **Task pass rate alone can miss what compaction loses.** Lost constraints and earlier facts need their own probes. Splitting tasks into steps doubled cost without a consistent change in resolve rate in the one study that tried it on SWE-Bench Pro.

## Evidence

### 1. What pi can do with several Prompts in one session

Checked against the managed install, pi 1.9.1 (`~/.pi/agent/install/current-version`). Paths below abbreviate `~/.pi/agent/install/releases/1.9.1/node_modules/@earendil-works/pi-coding-agent/` as `PI/`. pi's docs now link to `github.com/earendil-works/pi` (`PI/docs/rpc.md:143`). The `badlogic/pi-mono` repo is still active and publishes the same `@earendil-works/*` packages ([repo](https://github.com/badlogic/pi-mono)).

**JSON and print mode already take several Prompts.**
- Every positional message after the first is sent as its own Prompt, in order, in one session (`PI/dist/modes/print-mode.js:111-116`).
- Each `session.prompt()` only returns after the run settles, retries and compaction included (`PI/dist/core/agent-session.js:1521-1560`).
- After `--`, every argument is a message, except that one starting with `@` is read as a file (`PI/dist/cli/args.js:61-70`).
- The first message absorbs stdin and `@file` text; the rest go one by one (`PI/dist/cli/initial-message.js:13-16`).
- So `pi --mode json --no-session ... -- "task 1" "task 2" "task 3"` runs a chain with no new protocol code.
- What it cannot do: the runner cannot stop between Prompts to grade or snapshot the work folder, because pi starts the next Prompt at once.

**RPC mode is the controllable option.** `pi --mode rpc` reads JSONL commands on stdin and writes responses and events on stdout until stdin closes (`PI/docs/rpc.md:12-16`, `:91-95`).
- The `prompt` command gets a response once the Prompt is accepted. `data.disposition` is `started`, `queued` or `handled` (`PI/docs/rpc-commands.md:7-42`). For `handled` no run starts, so there is nothing to wait for (`PI/docs/rpc.md:67`).
- **The end-of-Prompt marker is `agent_settled`, not `agent_end`.** `agent_end` closes one low-level run, and retries, overflow recovery, compaction or queued follow-ups can still follow. `agent_settled` means pi has no automatic work left (`PI/docs/json.md:44-56`; `PI/docs/rpc.md:69`). pi emits it once per settled run (`PI/dist/core/agent-session.js:755-762`). The runner's parser already treats it as "settled" (`bench/lib.ts:103-104`).
- `get_session_stats` returns cumulative tokens (input, output, cacheRead, cacheWrite) and the current `contextUsage` (tokens, Window, percent). `contextUsage` is null right after a compaction (`PI/docs/rpc-commands.md:526-567`). It gives a per-Prompt Fill reading for both arms, not just the featherweight arm.
- Also available: `compact` and `set_auto_compaction` (`:365-417`), `fork` and `clone` (`:610-664`), `switch_session` (`:592-608`) and `new_session` (`:130`).
- pi ships an `RpcClient` with `promptAndWait()`, which collects events until `agent_settled` (`PI/dist/modes/rpc/rpc-client.js:366-408`). It spawns `node <cliPath> --mode rpc` itself (`:31-42`), so it cannot run through `docker exec`. The runner needs its own small client.

**Session resume and fork.**
- Options: `--continue`, `--session <path|id>`, `--session-id`, `--fork <path|id>`, `--session-dir` (`PI/docs/cli.md:88-111`).
- `--continue` plus one Prompt per process would also chain Prompts. But each process restart reloads extensions and fires `session_start`. featherweight's Request rewrite resets its Masking boundary and Anchors on `session_start` (`src/request/index.ts:73-77`), and the Anchor is never saved (`docs/architecture.md:90`). So a chain across processes measures something other than one live session. Use one process.

**The SDK.** The scenario harness already drives a real in-memory session through `createAgentSession`, and its `prompt()` can be called any number of times (`test/scenarios/scenario.ts:79`, `:268-271`). It can place a Handoff by setting `compaction.reserveTokens` (`docs/adr/0001-scenario-tests-run-a-real-pi-session.md:14`; `test/scenarios/handler-order.test.ts:74-77`). The SDK is right for scenarios. It is wrong for the benchmark, which must run stock and featherweight as the same CLI (`bench/pi-runner.ts:37-60`) and inside Docker for SWE-bench.

**Cache warming.** pi 1.9.1 can send background cache-warming requests (`cacheWarming`, default `idle`). They only run for models that declare a cache lifetime (`PI/docs/settings.md:24-26`; `PI/docs/models.md:112`). Local llama.cpp models presumably do not. Unverified: set `cacheWarming: "off"` in chain runs anyway, so no extra request touches the slot between Prompts.

**What `bench/pi-runner.ts` needs for follow-up Prompts.**

| Today | Needed |
| --- | --- |
| `piArgs` ends with `--`, then one Prompt, in `--mode json` (`bench/pi-runner.ts:40-60`) | An RPC variant: `--mode rpc` with no positional Prompt (RPC rejects `@file`, `PI/docs/rpc.md:20`) |
| `--no-session` (`:44`) | Optional `--session-dir <run folder>`, so a finished chain can be forked later (see replay) |
| `spawned` starts the child with stdin ignored (`:124`) | `stdio: ["pipe", "pipe", "pipe"]`, and `PiHost.start` returns `{ write(line), end(), kill() }` |
| `dockerPi` runs `docker exec` without `-i` (`bench/swe.ts:525`) | Add `-i`, or stdin never reaches pi in the container |
| `runPi` collects events until the process exits (`:63-112`) | `runPiSession(host, { model, setup, steps, timeoutMs, onSettled })`. For each step it writes `{"id":…,"type":"prompt","message":…}`, checks `success` and `disposition`, collects events until `agent_settled`, sends `get_session_stats`, then awaits `onSettled(step, events)` (grading) before the next step. At the end it closes stdin and waits for exit (`PI/docs/rpc.md:93-95`) |
| One timeout per run | A per-step timeout plus a chain timeout. A step timeout sends `abort` and moves on, or ends the chain (a setting) |
| Events split only by run | Events tagged with their step index. `parseStream` runs per step (`bench/lib.ts:56-109`) and compactions are counted cumulatively |
| `scriptedPi` plays one JSON run (`:176-194`) | A scripted RPC peer for tests that answers commands and emits `agent_settled` |

**The fairness rule.** Both arms keep the same flags, and the featherweight arm only adds `-e` (`bench/pi-runner.ts:37-39`). This survives unchanged.

### 2. Benchmarks and papers

The findings in this section were gathered by a delegated agent from each source's page, re-checked where marked. "Abstract only" means only the abstract page was read.

| Source | What a session is | Length | Chained in one context? | Grading | Cost to run | Small model, 32K-64K? |
| --- | --- | --- | --- | --- | --- | --- |
| [SWE-bench Verified](https://openai.com/index/introducing-swe-bench-verified/) / [Verified Mini](https://hal.cs.princeton.edu/swebench_verified_mini) | One GitHub issue | Set by the scaffold, not the benchmark | No | Hidden FAIL_TO_PASS and PASS_TO_PASS tests | Docker. Mini is about 5 GB ([EvalScope](https://evalscope.readthedocs.io/en/latest/benchmarks/swe_bench_verified_mini.html)). Already in `bench/swe.ts` | Runs, but pass rate is mostly model ability |
| [SWE-Bench Pro](https://arxiv.org/abs/2509.16941) | One issue. Reference patches average 107 lines over 4.1 files | 50-turn cap. "Context overflow" was Sonnet 4's top failure (35.6%) ([html](https://arxiv.org/html/2509.16941v2)) | No | Tests | Modal recommended, local Docker in beta ([repo](https://github.com/scaleapi/SWE-bench_Pro-os)) | Too hard. GPT-OSS-120B scored 16.2% |
| [SWE-Bench-CL](https://arxiv.org/abs/2507.00014) | 8 per-repo chronological sequences, 273 tasks | Not reported | **No.** Each task resets the repo; memory is a FAISS store of summaries ([html](https://arxiv.org/html/2507.00014v1)) | ACC, forgetting, transfer | Agentic evaluation was still "ongoing" | Tests memory, not one live context |
| [SWE-EVO](https://arxiv.org/html/2512.18470v6) | One release-to-release evolution task | Gold patches average 610 lines over 21 files. Specs about 2,400 words. 100-iteration cap | No | Resolved rate plus a partial Fix Rate | Docker | Far too hard for 9B-35B (judgment) |
| [Terminal-Bench 2.0](https://arxiv.org/html/2601.11868v1) | One task per trial | Most under 25 model calls; extremes run to hundreds of calls | No. Its own agent summarizes at the context limit | Tests on the final container state | 32-100 parallel containers. One full run costs $1 to $100 | GPT-OSS-20B scored 3.1%. Too noisy |
| [EvoCode-Bench](https://arxiv.org/abs/2605.24110) (abstract only) | 26 tasks of 5-15 rounds over a preserved workspace | 227 rounds | Workspace yes; model context not stated | Cumulative tests. MT@4 stops at the first failure | Not stated | Shape is close to a chain benchmark |
| [EvoWeb](https://arxiv.org/abs/2610.16402) (abstract only) | 320 cumulative requests over 32 web apps | Not stated | Workspace yes; history not stated | Browser-agent judge | Not stated | Web stack; not a fit |
| [SWE-TaskFlow](https://arxiv.org/abs/2610.09633) (abstract, re-checked) | SWE-Bench Pro tasks split into steps | Of 4,782 real JetBrains sessions, a third had 3 or more user messages | Not stated | Original tests | Steps roughly doubled agent cost | Method, not a dataset to adopt |
| [SWE-INTERACT](https://arxiv.org/abs/2606.30573) (abstract only) | A simulated user reveals requirements over turns | Not stated | Yes | Tests | Not stated | Best models fall from about 50% to about 25% |
| [MemoryAgentBench](https://arxiv.org/html/2507.05257) | A long text fed in 512- or 4K-token chunks, then questions | 103K to 1.4M tokens. FactConsolidation has 6K, 32K and 64K versions | Questions share one ingested context | Accuracy, F1, recall | API | Only the 6K and 32K versions fit; not coding |
| [LoCoMo](https://arxiv.org/abs/2402.17753) | Generated multi-session chat | About 300 turns and 9K tokens, over up to 35 sessions | Yes | QA, summaries | Cheap | Chat recall, not agent work |
| [LongMemEval](https://github.com/xiaowu0162/LongMemEval) ([paper](https://arxiv.org/abs/2410.10813)) | About 40 chat sessions per question (_S) | About 115K tokens. Evidence mixed with filler sessions | Yes | GPT-4o judge | Cheap | Does not fit 32K-64K; chat, not agent |
| [Laban et al., Lost in Multi-Turn Conversation](https://arxiv.org/html/2505.06120v1) | One instruction "sharded" over turns by a simulated user | A few turns | Yes | Task score, aptitude, unreliability | Over 200K conversations, API | Method to borrow; tasks are single-function |
| [Complexity Trap](https://arxiv.org/html/2508.21433v3) | One SWE-bench Verified issue in SWE-agent | 250-turn cap. Qwen3-32B ran at 122K via YaRN | No | Solve rate and $ per instance, paired bootstrap | 8×H200 with vLLM | Their 32B trajectories were too short for masking to matter much |
| [NVIDIA, You don't need long context](https://arxiv.org/html/2611.05306v1) (re-checked) | One task in mini-swe-agent, one bash action per step | Compaction set as "total limit / threshold", e.g. 16K/12K | No. Each compaction restarts with the task plus state | Benchmark accuracy | H100 and DGX Spark | Qwen 3 Coder Next fell from 53.0% to 3.6% at 16K/12K, because verbose output left no room between compactions |
| [NVIDIA, Letting Models Manage Their Own Context](https://arxiv.org/html/2611.34147v1) | One OfficeQA or MLE-bench task | Budgets of 8K to 512K, shrunk on purpose to stand in for longer tasks | No | Accuracy | Not stated | At 32K, harness compaction took one model from 21% to 56% |
| [Benchmarks Are Surprisingly Compaction-Friendly](https://arxiv.org/abs/2610.31778) | One task in OpenCode, 5 compaction strategies | Long | No | Task score plus a rule audit | Not stated | Key caution: see section 3 |
| [Woolford & Suzuki, Task Continuity](https://arxiv.org/abs/2611.38421) (re-checked) | **A real pi session forked just before its first compaction** | One fork point | Yes | "Task continuity": does the agent keep its pre-compaction direction | 35 trials per arm with a local Qwen3.8-27B | Closest match to this project: same harness, local model |
| [TRACE](https://arxiv.org/abs/2610.08722), [PAIR](https://arxiv.org/abs/2609.36526), [CompAct-Bench](https://arxiv.org/abs/2611.25673) (PAIR and CompAct abstract only) | Paired replay from a compaction point, full context against compacted | TRACE: 590 boundaries on AppWorld | Yes | Burden (repeated or failing calls), reliability | Not stated | Method to borrow |
| [Chroma, Context Rot](https://www.trychroma.com/research/context-rot) | Single call with lengthened input | Up to about 113K | n/a | GPT-4.1 judge | API | Method evidence, not a benchmark |
| [Anthropic context management](https://claude.com/blog/context-management) | Internal agentic-search eval | "100-turn web search" | Not stated | Not stated | n/a | Reports +29% for context editing and an 84% token cut. No method given |
| [OpenAI GPT-5.1-Codex-Max](https://openai.com/index/gpt-5-1-codex-max/), [Responses compaction](https://developers.openai.com/api/docs/guides/compaction) | n/a | Claims work over millions of tokens | n/a | No compaction eval described | n/a | No method to borrow |

Not checked: SWE-bench-Live, SWE-Dev, LongCodeBench, ContextBench, MultiChallenge and SWE-Lancer. SWE-Together ([abs](https://arxiv.org/abs/2606.29957)) and SWE-DIVE ([pdf](https://arxiv.org/pdf/2610.30047)) were seen only as search-result lines and are unverified.

**Conclusions from the table.**
- No published benchmark measures a coding agent over several dependent Prompts in one live context with per-Prompt grading at 32K-64K.
- The nearest ones (EvoCode-Bench, SWE-INTERACT, SWE-TaskFlow) do not say whether the model's context persists, or are verified from abstracts only.
- The papers this project's design rests on (Complexity Trap and NVIDIA) produced long sessions in one of two ways: hard single tasks with a turn cap, or a shrunken context budget. Neither chained Prompts.

### 3. Measuring degradation over session length

**Position in the chain.** EvoCode-Bench separates chained from isolated performance with MT@4 against a plain success rate. Its success rate runs 22 to 40 points above MT@4 ([abs](https://arxiv.org/abs/2605.24110)). EvoWeb finds later, more dependent requests solved less often ([abs](https://arxiv.org/abs/2610.16402)).

The validity problem is that position is confounded with dependency and with task difficulty. Laban et al. handle this with controls:
- FULL gives the whole instruction in one turn. SHARDED spreads it over turns. CONCAT gives all shards in one turn.
- CONCAT kept 95.1% of FULL, so the multi-turn loss is not caused by the rewording.
- The FULL-to-SHARDED loss (about 39%) appears from two shards on. It is mostly a rise in unreliability (about 112%), not in aptitude (about 16%).
- Restating all earlier shards each turn (SNOWBALL) recovered only 15-20% of the gap ([html](https://arxiv.org/html/2505.06120v1)).

Implications for this project:
- Report each position against an isolated control, and report spread across runs, not just the mean.
- Do not expect a smooth slope.
- The Anchor works much like SNOWBALL, which suggests modest gains at best (judgment).

**Recall probes.** LongMemEval, LoCoMo and MemoryAgentBench's FactConsolidation are built on questions about earlier facts (sources in the table).
- The strongest reason to add probes comes from Benchmarks Are Surprisingly Compaction-Friendly ([abs](https://arxiv.org/abs/2610.31778)).
  - Task success hid loss of material that exists only in the conversation.
  - On ProgramBench the first summary dropped about a third of the anti-cheating rules, and losses grew with each compaction.
  - In real SWE-chat sessions, behavioural instructions were dropped about 6 times as often as specifications.
  - The authors explain benchmarks' tolerance by a fixed objective and progress persisted on disk. A chain of coding Tasks has both, so probes must target what is not on disk: constraints the user stated, decisions and their reasons, and facts found by reading.
- Woolford & Suzuki's "continuity" (does the agent keep its pre-compaction direction) is a second probe type that needs no answer key ([abs](https://arxiv.org/abs/2611.38421)).

**Synthetic filler.** Chroma lengthened inputs on purpose while holding the task fixed ([report](https://www.trychroma.com/research/context-rot)).
- Filler is not neutral: coherent haystacks hurt more than shuffled ones, and distractors compound with length.
- Du et al. found drops of 13.9-85% from length alone, even with whitespace or masked filler and perfect retrieval ([abs](https://arxiv.org/abs/2510.05381)).
- So padding a session with filler tool output would measure a mix of length and distractor effects that depends on the filler chosen. Real reading work (logs, large files, as in `bench/tasks/long-logs` and `bug-hunt`) is the better way to grow a session.

**A smaller Window as a proxy for a longer session.**
- In favour: both NVIDIA papers do exactly this. One sets "total limit / threshold" budgets such as 16K/12K on SWE-bench Verified ([html](https://arxiv.org/html/2611.05306v1)). The other shrinks budgets from 512K to 8K "to simulate longer tasks" and says this is only a proxy ([html](https://arxiv.org/html/2611.34147v1)).
- In favour: in Benchmarks Are Surprisingly Compaction-Friendly, only the smallest-Window model was sensitive to the compaction threshold. That suggests small Windows are needed to see an effect at all.
- Against: degradation tracks absolute length (Chroma, Du et al.). A session squeezed into 16K never sees the 40K-token Requests a 64K session would, so the proxy understates length effects that Masking and the Handoff exist to avoid.
- No source compares degradation by absolute tokens with degradation by fraction of the Window; that remains open (judgment, unverified).
- Two project-specific distortions:
  - **Stock pi's compaction point is not a fraction.** pi compacts when context exceeds Window minus `reserveTokens`, which defaults to 16,384, and keeps 20,000 recent tokens (`PI/docs/compaction.md:32-35`, `:434-435`). At 64K stock compacts at 75%. At 32K it compacts at 50% and keeps more than it compacted at. At 16K it would compact at once. featherweight cancels any compaction below 75% (`docs/architecture.md:126`). Shrinking the Window therefore changes the stock arm's behaviour unevenly unless `reserveTokens` is set per Window.
  - **featherweight's Budgets scale with the Window** (`docs/architecture.md:34`, `:287`). The Cap at 15% means a 16K run pages through files in smaller pieces, which changes the task itself, not only its length.
- Also, `bench/run.ts --window` sets only the expected Window. The runner warns when pi's model entry differs (`bench/run.ts:71`, `:342-353`). Changing the Window means changing `contextWindow` in pi's `models.json`.

**Trajectory replay.** The Complexity Trap did not replay. Its cost appendix (D.4) simulates cost from mean tokens per turn type ([html](https://arxiv.org/html/2508.21433v3)). The designs that measure quality all re-run the model from a saved state:
- TRACE replays 590 compaction boundaries with full against compacted context.
- PAIR runs matched counterfactual continuations.
- CompAct-Bench inserts compaction points into successful trajectories and has a fixed executor finish them.
- Woolford & Suzuki fork a real pi session before compaction and run 35 trials per arm.

(Sources in the table above.)

What this means for an offline sweep over saved featherweight streams:
- Re-running the Request rewrite over a recorded Transcript shows what Masking, the Anchor and the Handoff would have sent: Fill per Request, batch timing, and how much of each Request's prefix changed.
- It cannot show whether the model would still have passed. Every recorded reply was produced from the old Requests.
- It is a cheap screen for cache and mechanics settings (turns kept whole, batch spacing, minimum removal), not a quality measure.
- A fork-and-continue replay measures quality but needs saved sessions. Today the runner passes `--no-session` (`bench/pi-runner.ts:44`).
- For the featherweight arm a fork is not exact, because the Masking boundary and Anchor placements live in memory and reset on `session_start` (`src/request/index.ts:73-77`).

### 4. Measuring prefix reuse with llama.cpp

Checked by a delegated agent against llama.cpp master at commit `3f4c934` and re-checked against the server README ([README](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)). B = `https://github.com/ggml-org/llama.cpp/blob/3f4c934b9534bc311f8cc3ed8259e6c58455ac91/tools/server/`.

**Per-request fields.**
- **`timings`:**
  - Fields:
    - `cache_n`, "number of prompt tokens reused from cache".
    - `prompt_n`, "number of prompt tokens being processed".
    - `prompt_ms` and `prompt_per_second`.
    - `predicted_n` and `predicted_ms`.
    - `draft_n` and `draft_n_accepted`, only with speculative decoding.
    - Source: B+`server-common.cpp#L148-L170`, B+`README.md#L1547-L1573`.
  - A full prefix hit reports `cache_n = N-1` and `prompt_n = 1`, because at least one token is always evaluated (B+`server-context.cpp#L4316-L4322`).
  - In streamed `/v1/chat/completions`, `timings` rides on the last chunk (B+`server-task.cpp#L501-L519`).
- **`usage.prompt_tokens_details.cached_tokens`** equals `cache_n` and was added in [PR #19361](https://github.com/ggml-org/llama.cpp/pull/19361), merged 2026-03-19 (B+`server-task.cpp#L366-L372`, B+`server-context.cpp#L2443`). `prompt_tokens` is the whole prompt.
- **`tokens_cached`** on the native `/completion` endpoint is not the reuse count. It is everything in the slot after the request (B+`server-context.cpp#L2444`). Do not use it.
- **`/metrics`** (needs `--metrics`) has the counters `llamacpp:prompt_tokens_total` (processed, excluding cached) and `llamacpp:prompt_tokens_cached_total` (B+`server-task.cpp#L1662-L1691`). The README table lags the code. **`/slots`** shows `n_prompt_tokens_processed` and `n_prompt_tokens_cache` for each slot's current or last task (B+`server-context.cpp#L845-L858`).

**What breaks reuse.**
- Reuse is the longest common prefix with the slot's cache. A change in the middle invalidates everything after it (B+`server-context.cpp#L4128-L4130`, `#L4327`).
- The only exception is `--cache-reuse N` / `n_cache_reuse`, which shifts matching chunks of N or more tokens into place. It defaults to 0, meaning off (README).
- The host-memory prompt cache (`--cache-ram`, default 8192 MiB, [PR #16391](https://github.com/ggml-org/llama.cpp/pull/16391)) and slot choice by similarity (`--slot-prompt-similarity`, default 0.10) are both still prefix-based (B+`server-slot-sched.cpp#L171-L209`, `#L370-L425`).
- Hybrid and SWA models can force a full reprocess unless a context checkpoint fits (B+`server-context.cpp#L4270-L4294`). pi's own llama.cpp guide says to start the router with `--ctx-checkpoints 32 --checkpoint-min-step 0` for Qwen3.5 (`PI/docs/llama-cpp.md:126`).
- **Server log lines that show reuse** are at trace level only, for example "reusing chunk …" and "forcing full prompt re-processing" (B+`server-context.cpp#L4183`, `#L4293`). Which flag enables trace output was not verified.

**How this reaches the benchmark.**
- pi's OpenAI-compatible parser maps `prompt_tokens_details.cached_tokens` to `usage.cacheRead` and puts the rest in `input` (`~/.pi/agent/install/releases/1.9.1/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js:1123-1145`).
- The runner reads both arms from those fields (`bench/lib.ts:76-80`).
- featherweight's Telemetry also reads `timings.cache_n` and `prompt_ms` from the raw stream, for its own arm only (`src/telemetry/index.ts:167-170`, `:194-199`; `src/telemetry/timings.ts:28-34`).
- So both arms have per-call cached and uncached counts only on a llama.cpp build that includes PR #19361. On an older build the stock arm reads zero cached tokens. A chain run should check this at start-up.
- Unverified: that pi's built-in llama.cpp provider goes through this OpenAI-completions parser.

## Comparison of approaches

| Approach | Measures | Many Prompts in one session | Controls session length | Quality signal on a 9B-35B model | Cost per comparison | Validity limits |
| --- | --- | --- | --- | --- | --- | --- |
| SWE-bench Verified Mini, as run today | Pass rate and cache on one long Prompt | No | No: length varies with the model | Weak: low pass rates, high variance | Hours to days, Docker | Only within-Prompt length. Pass rate is mostly model ability |
| SWE-bench with a shrunken Window | As above, with more Masking batches and Handoffs | No | Roughly, via the Window | Weak | Same | Proxy bias (section 3). Needs matched `reserveTokens` |
| SWE-TaskFlow-style split of SWE-bench issues | Multi-step on one issue | Yes | Partly | Weak | 2× a single-Prompt run | Steps share one repo state. No dependency across issues |
| Long scripted scenario tests | Mechanics: what each Request holds, prefix churn, Handoff note contents, guards resetting per Prompt | Yes | Exactly | None | Seconds, in CI | Faux model; no quality, no real cache |
| **Chained-task benchmark (RPC)** | Pass per position, chain penalty against isolated runs, probes, cache per Prompt | Yes | Yes: chain length × Window | Moderate: tasks can be sized for the model | Hours per model | Position is confounded with dependency, so an isolated control is needed |
| `pi --mode json` with several Prompts | Same session; grading only at the end | Yes | Yes | Moderate, end-state only | As the chain | No per-step grading or snapshots |
| Fork-and-continue from saved sessions | Quality after one specific Handoff or batch, many trials | Yes, from the fork | Exactly at the fork | Good, for one decision point | Minutes per trial | Needs sessions saved. featherweight state is not restored exactly |
| Offline replay of saved streams | Fill, batch timing and prefix churn under other settings | n/a | Exactly | None | Seconds | Replies are fixed, so this is counterfactual for anything the model would do differently |
| Filler padding or recall-only memory benchmarks | Recall over length | Yes | Yes | Off-task | Cheap | Filler is a confound; chat, not agent work |

## Recommended design

### A. Long scripted scenario tests (mechanics)

Write one scenario per mechanic in `test/scenarios/`, each running 3 to 5 Prompts through one session with the existing helper (`test/scenarios/scenario.ts:168`).
- **Setup:** pi's `compaction.reserveTokens` set so a Handoff lands at 75% (ADR 0001). Scripted tool calls that read large files, enough for at least two Masking batches and two Handoffs.
- **Assertions, all on what crosses the extension's interface:**
  - The Handoff note's Task holds the latest Prompt plus the clipped list of earlier ones (`docs/architecture.md:130`).
  - The Anchor restates the latest Task, not the first.
  - The loop guard's count of Handoffs without new user input resets at each Prompt (`docs/architecture.md:146`).
  - The Completion gate records Pre-existing failures per Prompt.
  - Idle Unloading counts start over after a Handoff.
  - The number of Requests whose prefix differs from the previous Request (a stand-in for cache breaks, counted on messages) stays within a bound per batch and per Handoff.

These run in CI. They are what keeps a long-session regression from reaching the benchmark.

### B. Chained-task benchmark

**Runner (`bench/pi-runner.ts`, `bench/run.ts`).**
1. Add stdin to `PiHost`. Start the process with `stdio` piped and add `-i` to `docker exec`.
2. Add an RPC `piArgs` variant. Keep both arms' flags identical. Add `--session-dir <run folder>` so sessions are kept for later forks.
3. Add `runPiSession`, as in the table in section 1. It sends one `prompt` per step, waits for `agent_settled`, calls `get_session_stats`, and awaits the caller's grading hook before the next step. It has per-step and per-chain timeouts.
4. **Grade in a copy.** Copy the work folder to a temp folder, copy hidden tests into the copy, and run the checks there. Today `evaluate` copies hidden tests into the work folder (`bench/run.ts:236-253`). In a chain those files would then be visible to later steps.
5. **Pin compaction per arm and Window.** Write the work folder's `.pi/settings.json` (`compaction.reserveTokens`, `keepRecentTokens`). pi reads project settings (`PI/docs/compaction.md:35`), and the runner's snapshot already skips `.pi` (`bench/run.ts:144`). Two stock variants:
   - **stock-default:** pi's defaults.
   - **stock-matched:** `reserveTokens` = 25% of the Window, so it compacts at 75% like featherweight.

   Unverified: whether pi's project-trust check blocks project settings in a temp folder.
6. **Window dial.** One `models.json` entry per Window (for example `qwen-64k`, `qwen-32k`, `qwen-24k`) with its own `contextWindow`. The llama-server context stays at 64K, so the server never overflows. Record the effective Window per run, as now.
7. **`--self-test` for chains.** Each step must fail before its reference edits and pass after them, applied cumulatively.
8. **Server hygiene.** Run chains serially on a local server: one session at a time, so no other session evicts the slot. Turn `cacheWarming` off. Check at start-up that a request returns `prompt_tokens_details.cached_tokens` (PR #19361 or later), and for hybrid models that checkpoints are on.

**Chain shape (`bench/chains/<id>/chain.json`).**
- One codebase per chain, sized so an 8-step chain reaches several Masking batches and 2 or 3 Handoffs at 32K. The 40K-token shop backend behind `bug-hunt` and the 16-entity app behind `add-field` are both candidates.
- 8 steps, each with `prompt`, `allowed`, `checks`, optional `hidden` tests, and `solutionEdits` for the isolated control and self-test. A mix of kinds:
  1. Step 1 states the Task and a **standing constraint** that is not written in any file, for example "never change exported signatures in `src/api.ts`". It is checked at every later step.
  2. Read-heavy investigation that produces a fact (a bug's cause, a config value).
  3. An edit that depends on that fact.
  4. Unrelated reading that pushes Fill up: logs and large files.
  5. An edit that depends on step 3's change.
  6. A **recall probe** with no tools needed: "Which file and line held the bug you fixed in step 3, and why was it wrong?" Graded by regex.
  7. An edit near the constraint.
  8. A final **continuity probe**: "Summarize what you changed and what is still open", graded against a checklist.
- Grade each step on its own checks. Do not stop the chain on a failure; record it and continue. Also record `passWithPredecessors`.
- **Isolated control.** Run each step alone in a fresh session, from the reference state after the step before it, with the same model and arm. The isolated pass rate per step is the baseline for the chain penalty.
- Within the dependency limits, keep two orderings of the independent steps (2 and 4, for example), so position and step difficulty separate partly.

**Metrics per step and arm.**
- Pass; probe pass; constraint held.
- Calls; uncached prompt tokens (sum and median per call); cached share; prompt-processing seconds; wall time.
- Masking batches and Handoffs so far: compactions from `compaction_end` for both arms, batches from featherweight Telemetry.
- Fill at the step's start, from `get_session_stats.contextUsage`.
- Tool errors and malformed calls.

**Reporting (`results.summary.md`).**
- Per model, Window and arm, one row per position:
  - In-chain pass, as runs passed / total, with the range.
  - Isolated pass.
  - **Chain penalty** (isolated minus in-chain).
  - Probe pass and constraint held.
  - Median uncached tokens per call.
  - Cumulative Handoffs.
- A second table groups steps by "Handoffs survived before this step" (0, 1, 2, 3 or more) instead of position, since the question is about Handoffs.
- Headline numbers per arm:
  - Mean chain penalty over the last half of the chain.
  - Unreliability: the spread of per-run chain pass counts, following Laban et al.
  - Uncached prompt tokens per completed step.
- At least 3 runs per chain per arm, with arm order alternating as today (`bench/README.md:34`).
- A rough cost (judgment, unmeasured):
  - Per chain: 8 steps of 10-30 calls each, about 30-90 minutes per chain-run on a local 9B-35B model.
  - Two chains × 3 arms × 3 runs × 2 Windows is about 36 chain-runs, plus 8 isolated steps per chain-run of controls.
  - That is one to two days of machine time per model.

### C. Replay

- **Fork-and-continue (quality at one point).** With sessions kept by step B2, use `pi --fork <session> --mode rpc` to restart from just before a Handoff or Masking batch. Run 10 to 30 continuations per arm or setting, as Woolford & Suzuki did in pi. The metric is the next step's pass rate or continuity. Caveat: featherweight's in-memory Masking boundary and Anchors restart, so the forked Requests are not identical to the original.
- **Offline replay (screening only).** Rebuild each Request from a saved stream's `message_end` events. Saved SWE-bench streams keep these (`bench/README.md:91`). Run the Request rewrite over them with candidate settings and count Fill, batches, and prefix-changed tokens per Request. This narrows a sweep before live runs. It is the cheap half of the "settings sweep in the benchmark runner" listed as not built (`docs/architecture.md:311`, `:343`). Never report it as a quality result.

### D. SWE-bench

Keep `bench/swe.ts` for long single-Prompt runs. Optionally add a shrunken-Window run (for example 24K, with matched `reserveTokens`) to force more batches and Handoffs per issue. Do not use it for multi-Prompt questions.

## Open questions

- Does a shrunken Window rank the arms the same way as a long real session at 64K? Only a direct check answers this: one chain run at 64K long enough to Hand off twice, compared with the same chain at 24K. No source compares the two.
- Should a failed step be repaired to the reference state before the next Prompt? Repairing isolates later positions, but the model's history would then disagree with the files. Not repairing compounds failures. Report both, or pick one after a pilot?
- How should probes be graded without an LLM judge? Regex works for file:line facts. Continuity needs a checklist or a judge, and a judge brings its own bias.
- Does pi's project-trust check block `.pi/settings.json` in a temp work folder? If it does, the runner needs `--agent-dir` with a generated settings file instead.
- Does pi's built-in llama.cpp provider use the OpenAI-completions usage parser, so that `cacheRead` is filled for the stock arm?
- Is `cacheWarming` ever active for local llama.cpp models?
- For Qwen3.5's hybrid attention, how often does llama.cpp fall back to a full reprocess even with checkpoints on? Telemetry's `cache_n` per call answers this on the featherweight arm.
- EvoCode-Bench, SWE-INTERACT, CompAct-Bench and PAIR were read from abstracts only. Whether their sessions share one model context is unverified.
