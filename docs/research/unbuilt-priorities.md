# Unbuilt features: which should move the needle most

Researched 2026-12-16 against commit `16f203e`. The question: of the features in the design that have no code yet, which do we expect to help most on (a) task pass rate and (b) speed, for a Qwen3.5-9B class model at a 32K window on llama.cpp and a 12 GB card?

## Ranked answer

| Rank | Item | Pass rate | Speed | Confidence | Cost |
| --- | --- | --- | --- | --- | --- |
| 1 | Baseline results on Qwen3.5-9B (coded, not run) | Measurement only | Measurement only | High that it is needed | Low: machine time |
| 2 | Thinking on with a budget (coded, off) | High, could go either way | Slower than thinking off, faster than uncapped | Low | Low: one server test, one benchmark arm |
| 3 | Masking the largest already-read results first (issue 46) | Medium | Medium at 32K, low at 64K | Low | Medium |
| 4 | Settings sweep in the benchmark runner | Measurement only | Measurement only | High | Low |
| 5 | Narrowing Completion checks to changed files | None, small risk | Medium in repos with slow suites | Low | Medium |
| 6 | System prompt as at most 12 rules | Low | None | Medium | Low |
| 7 | Side-model jobs, `/big`, `/think`, lessons file | Low to medium, mixed | Low | Low | High |
| 8 | Promote and Demote | Low | Low | Medium | High |
| 9 | Skills for gh and git | Low | None | Medium | Low |
| 10 | Budget alarm | None | None | High | Low |

**Answer in one paragraph.** Nothing on the "not built" list has pass-rate evidence in this repo, and the benchmark cannot yet tell us, so the two coded-but-unrun items outrank the list. The task set is saturated for the 9B (10 of 11 in both arms, one run, 64K), and there are no 9B results at 32K or on SWE-bench at all. The baseline run is therefore the first step. The largest expected lever on pass rate is thinking on with a cap, which is already coded and waits on a server test. Of the eight unbuilt features, only size-ordered Masking (issue 46) has a mechanism that touches both pass rate and speed at 32K, where the gap between the Masking start and the Handoff is under two Cap-sized results. On speed, recorded Telemetry shows the 9B spends about 90% of model time generating and about 10% processing the prompt, so features that cut uncached prompt tokens have a low ceiling on wall time for this model. The rest of the list is small, unmeasurable with the current benchmarks, or both.

## What is measured in this repo

These facts drive the ranking. Each is from a file, an issue or a PR in this repo, or from the Telemetry files on the development machine.

1. **The task set does not separate the arms.** Qwen3.5-9B passed 10 of 11 tasks with stock pi and 10 of 11 with featherweight, one run each, at a 65,500 window (`bench/results/dry.summary.md` and `dry-small.summary.md` in the main checkout; the same medians are in PR 12). Ornith 35B-A3B scored 30/33 stock and 31/33 featherweight, and 12/20 against 11/20 on SWE-bench Mini (issue 64). Issue 64 calls gaps of one or two tasks noise.
2. **There is no 9B result at 32K, and no 9B result on SWE-bench.** The only 9B runs are the dry pass above, at 64K. `docs/architecture.md:351` says the baseline "has tooling but no recorded results yet". Issue 64 says "Nothing here says whether featherweight helps genuinely small models such as `qwen3.5-9b`".
3. **On the 9B, featherweight was slower in the dry pass because it made more calls and more output.** Heavy tasks: median 74 s against 45 s, 17 calls against 13, 2,853 output tokens against 1,727. Small tasks: 34 s against 25 s, 7 calls against 5 (`dry.summary.md`, `dry-small.summary.md`). The cause is not established. None of the eight unbuilt features targets it.
4. **The 9B spends its time generating, not reading.** In 1,831 recorded calls on `unsloth/Qwen3.5-9B-GGUF:Q6_K` (240 sessions, 10 to 16 December, 65,536 window), prompt processing was 908 s of 9,099 s of model time, about 10%. In the 12 sessions with 20 or more calls it was 19%. Median uncached prompt per call was 385 tokens; median output was 95 tokens; generation ran at a median of 42 tokens per second (`~/.pi/featherweight/telemetry/*.jsonl`, summed for this note). The dry pass shows why: the 9B processes prompt at about 1,700 to 3,300 tokens per second and generates at about 45 (`dry.summary.md`). A full reread of 16K tokens costs it about 5 to 10 s.
5. **Thinking looks off for the 9B in recorded use.** No recorded 9B call reports reasoning tokens, and the 99th percentile of output per call is 1,143 tokens (same Telemetry files). `bench/models.example.json` pins no thinking level for it. This matches the Unsloth guide: "For Qwen3.5 0.8B, 2B, 4B and 9B, reasoning is disabled by default" ([Unsloth](https://unsloth.ai/docs/models/qwen3.5.md)). It was not checked against the server's configuration.
6. **Fixed overhead is already under target.** The system prompt slot has a median of 727 tokens and the tool definitions 1,527 on the 9B (same Telemetry files). The targets are 1.5K each and under 3K in total (`docs/architecture.md:19`, `:40`, `:41`).
7. **Masking by Fill has almost never fired for the 9B at 64K.** Only 4 of 1,831 calls had a prompt over half the window. At a 32K window, 202 calls (11%) would have been over the Masking start of 16K, and 16 over the Handoff point of 24.5K (same Telemetry files; this is a projection from 64K sessions, not a 32K run).
8. **Each Masking batch costs a near-full reread.** In issue 64, cached tokens fell to 4,122 or less after all 35 batches that had a reply after them. PR 65 cut batches in a replay from 37 to 15 and reread tokens from about 961K to about 482K, and notes that "only a fresh benchmark run shows the effect on wall time, pass rate, and how often the Handoff now fires".
9. **The Completion gate does not run in either benchmark.** No task under `bench/tasks/` has an AGENTS.md with `completion-checks:`, and the gate takes checks only from there (`docs/architecture.md:154`, `:162`). PR 21 says "SWE-bench repos have no AGENTS.md, so the gate stays off there". The module the architecture stars as having the strongest evidence (`docs/architecture.md:79`) has no pass-rate measurement here.
10. **Both benchmarks run with `--no-mcp --no-skills`** (`bench/pi-runner.ts:48`, `bench/README.md:33`). Skills, Promote and Demote cannot show up in them.

Caveat on items 4 to 7: the Telemetry files mix daily use, test sessions and benchmark runs, all with featherweight loaded, and span code from before and after PR 20 and PR 65. They are a sample of real use, not a controlled run.

## 1. Baseline results on Qwen3.5-9B (issue 64 follow-up)

- **What it is.** Stock pi and featherweight on the task set and SWE-bench Mini, on the 9B, at 64K and 32K, with thinking off and on (`docs/architecture.md:351`; issue 64, follow-ups 2 and 3).
- **Mechanism.** None on its own. It is the instrument every other item is judged with (`docs/architecture.md:295`, `:304`: "Task pass or fail ... the only metric that says it got better").
- **Evidence for.** Facts 1 and 2 above. Without it, every pass-rate rating in this note is inferred from outside research.
- **Evidence against.** The task set may stay saturated at 32K. Then only SWE-bench Mini has headroom, and one run of 20 tasks cannot resolve a gap of one or two tasks (issue 64). Issue 64 suggests 3 runs per task.
- **Effect.** Measurement only. It is a prerequisite for judging items 2, 3, 5 and 6.
- **Impact.** High as an enabler. Confidence: high.
- **Cost.** Machine time only. `--window` exists (`bench/README.md:27`).
- **Depends on.** Nothing. Two cheap additions would make it cover more: a thinking-on arm (item 2), and an AGENTS.md with `completion-checks:` in the tasks that have tests, so the gate is measured at all (fact 9).

## 2. Thinking on, with a budget (coded, off)

- **What it is.** `thinking.budget` adds `thinking_budget_tokens` to each request; the default is 0, which sends nothing (`src/thinking.ts:18-24`, `src/settings.ts:262-264`). It is "off until tested on the server" (`docs/architecture.md:275`). The test in PR 20's plan is unchecked.
- **Mechanism.** Two separate effects. Turning thinking on lets the model reason before a tool call. The cap stops a reply from spending the whole output limit on thinking.
- **Evidence for, measured here.** One reply thought for 16,384 tokens, hit the output limit and ended a SWE-bench run with no patch (`docs/architecture.md:275`). PR 19 records 76K characters of thinking before a cut-off on `sphinx-10673`. Thinking was 60 to 80% of the history on the two models tested (`docs/architecture.md:100`). None of this was on the 9B.
- **Evidence for, outside.** On SWE-bench Verified with SWE-agent, Qwen3-32B solved 17.0% with thinking off and 23.0% with thinking on, with a median trajectory about 50% shorter ([Complexity Trap](https://arxiv.org/html/2508.21433v3), Table 1). Overthinking has "a strong negative correlation" with resolution, and smaller models overthink more ([Cuadron et al.](https://arxiv.org/html/2502.08235), sections 5.1 and 5.3). Together these support "on, capped". Neither tested a 9B.
- **Evidence against.** The same Complexity Trap table shows thinking interacting badly with context management on another model: Gemini 2.5 Flash with thinking fell from 40.4% to 36.4% under masking. Mingbird ran every small-model arm with thinking off ([Mingbird](https://arxiv.org/html/2610.02001v2), protocol notes), so the Completion gate evidence says nothing about thinking. The server side is unsettled: llama.cpp issue [28182](https://github.com/ggml-org/llama.cpp/issues/28182) reports that a budget cut leaves reasoning and a literal `</think>` in the reply content; it was closed as not planned, with the maintainer pointing to `--reasoning-budget-message`. The canonical request field is `reasoning_budget_tokens`, and `thinking_budget_tokens` is an alias ([llama.cpp PR 23116](https://github.com/ggml-org/llama.cpp/pull/23116)); the server README documents only the `--reasoning-budget` flag in the part that could be read.
- **Speed.** Against the current state (thinking off, fact 5), thinking on is slower: at 42 tokens per second, 500 thinking tokens add about 12 s to a call whose median is 2.9 s (fact 4). Against uncapped thinking, the cap is a large saving. Fewer turns could offset some of it (the Qwen3-32B result above); that is not measured here.
- **Effect.** Pass rate, with a speed cost.
- **Impact.** High on pass rate, in either direction. Confidence: low. There is no measurement of thinking on the 9B in this repo.
- **Cost.** Low. One request to the server to check the cut is clean, then a benchmark arm.
- **Depends on.** Item 1, the llama.cpp build, and possibly a server-side `--reasoning-budget-message`. Once on, cut-off reply recovery is to be removed (`docs/architecture.md:150`).

## 3. Masking the largest already-read results first (issue 46)

- **What it is.** Keep batches and their spacing rules. Pick results by size, not age. Lower `keepTurns` from 10 to 3, pending a sweep (issue 46).
- **Mechanism.** Today a batch cannot touch the last 10 turns, so several large results in a row carry Fill from 50% to the Handoff at 75% with nothing to mask (`docs/architecture.md:106`). At 32K that gap is 8K tokens and the Cap is 4.8K (`docs/architecture.md:47`), so two Cap-sized results in a row cross it. Size order removes them and avoids the Handoff.
- **Evidence for, measured here.** The gap is by construction, from the numbers above. Fact 7 says Fill would pass the Masking start in about 11% of recorded 9B calls at 32K. A Handoff costs a model call for the note and a full reread (`docs/architecture.md:128-142`).
- **Evidence for, outside.** Frequent compaction at a tight window can destroy pass rate: Qwen 3 Coder Next fell from 53.0% to 3.6% on SWE-bench Verified at the tightest setting, attributed to verbose trajectories leaving too little room between compactions ([NVIDIA](https://arxiv.org/html/2611.05306v1), Appendix D). Masking matched summarization on solve rate at about half the billed cost ([Complexity Trap](https://arxiv.org/html/2508.21433v3), Table 1).
- **Evidence against.** No run shows that tool-output Handoffs happen on the 9B: the dry pass had zero compactions (`dry.summary.md`), at 64K. The largest result is often the one in use, so masking it forces a re-read (issue 46, "Risk to test"). The masking paper tested a window of recent turns kept whole, peaking at 10 and falling at 20, and says the window "requires tuning" per agent ([Complexity Trap](https://arxiv.org/html/2508.21433v3), Appendix D.1); it did not test size order or a window of 3, and its smallest open model was 32B. Qwen3-32B without thinking lost 2 points and ran 13% longer under masking (same paper). In issue 64 the one task featherweight lost was masked three times and kept re-investigating.
- **Speed.** Per batch, about the same reread as today; this is reasoning in issue 46, not a measurement. On the 9B a reread costs 5 to 10 s (fact 4), so the gain is from avoided Handoffs, not cheaper batches. On a model with slow prompt processing the stakes are higher: about 100 s per late call on Ornith (issue 64).
- **Effect.** Pass rate and speed, both through fewer Handoffs at 32K.
- **Impact.** Medium on both at 32K; low at 64K, where Masking rarely fires (fact 7). Confidence: low.
- **Cost.** Medium. It replaces the Masking boundary with a set of masked results and touches Telemetry, the Anchor's copy removal and idle Unloading (issue 46, "State"). The Masking module is about 300 lines (`src/masking/`).
- **Depends on.** Item 1 at 32K to show the Handoffs exist. Item 4, or hand-edited settings, for the `keepTurns` comparison its "Done when" requires. Issue 47 (mask after the first reply) is queued behind it.

## 4. Settings sweep in the benchmark runner

- **What it is.** A runner option to run one setting at several values (`docs/architecture.md:311`).
- **Mechanism.** None on its own. It makes "turn it off and measure" (`docs/architecture.md:29`) cheap.
- **Evidence for.** Most defaults have no measurement behind them on a 9B: `keepTurns` 10 came from larger models (`docs/research.md:60`), the 3 Send-backs "has no measurement behind it" (`docs/architecture.md:171`), and the search cutoff "rests on one case" (`docs/architecture.md:238`). Issue 46 needs `keepTurns` at 0, 3 and 10.
- **Evidence against.** It is a convenience, not a hard prerequisite. The runner already reads `~/.pi/featherweight/settings.json`, records the effective settings in every result line, and takes `--out` (`bench/README.md:22`, `:29`). A sweep can be done today by editing the file between runs. The harder limit is statistical: the benchmarks cannot resolve small gaps (fact 1), and a sweep multiplies run time.
- **Effect.** Measurement only.
- **Impact.** Medium as an enabler. Confidence: high.
- **Cost.** Low.
- **Depends on.** Item 1 for a benchmark with headroom.

## 5. Narrowing Completion checks to the files that changed

- **What it is.** Run only the tests related to changed files (`docs/architecture.md:180`; left out of scope in PR 9).
- **Mechanism.** Speed only. The gate runs the checks before the first edit and at each final answer, up to 3 Send-backs (`docs/architecture.md:166-171`). A slow suite is paid several times.
- **Evidence for, measured here.** Sphinx's full suite takes 85 s (PR 14), so a Prompt with a baseline run and one Send-back spends over 4 minutes in checks. In recorded 9B use the checks were short: median 0.9 s, 90th percentile 7.5 s, 175 s in total against 9,099 s of model time (Telemetry files).
- **Evidence against.** In daily use so far the checks are about 2% of time (above). Narrowing can miss a regression in a file the change did not touch, which weakens the one module with strong outside evidence: the executable completion set was worth +0.152 on a 2B model ([Mingbird](https://arxiv.org/html/2610.02001v2), section 6.4, Table 11). Mapping changed files to tests differs per language and runner; no source reviewed here measures it.
- **Effect.** Speed, in repos with slow suites. No pass-rate gain; a small pass-rate risk.
- **Impact.** Medium on speed where the suite is slow, none elsewhere. Confidence: low.
- **Cost.** Medium, and it grows with each test runner supported.
- **Depends on.** Cannot be measured today: the gate is off in both benchmarks (fact 9). The user can already narrow by hand, by listing a faster command in AGENTS.md.

## 6. System prompt rewritten into at most 12 small-model rules

- **What it is.** Replace pi's base prompt with a short rule list (`docs/architecture.md:40`).
- **Mechanism.** Fewer instructions are followed more reliably (`docs/research.md:21`).
- **Evidence for.** Small models fell from 94 to 98% at 10 instructions to 73 to 78% at 50 ([IFScale](https://arxiv.org/html/2507.11538v1)).
- **Evidence against.** pi's base prompt is already short. It is one sentence, a tool list, one rule per tool guideline plus two fixed rules, and a block of pointers to pi's own docs (`dist/core/system-prompt.js` in pi 1.9.1, `buildRules` and `buildSystemPromptSections`). It measures 727 tokens on the 9B, half its 1.5K target (fact 6). IFScale's task is including keywords in a business report; it is not agentic, and it tested no open model under 10B (same paper, limitations). At 10 instructions those models were already at 94 to 98%. The prompt sits in the cached prefix, so trimming it saves no prompt processing after the first call. Forcing a whole prompt replaces pi's structured sections and is a cache miss when it changes (pi `docs/extensions.md`, `before_agent_start`).
- **Effect.** Pass rate, if any. No speed effect.
- **Impact.** Low. Confidence: medium.
- **Cost.** Low to write; some upkeep, since a forced prompt stops following pi's updates.
- **Depends on.** Item 1. The one clear cut is the pi-docs block, which a coding task never needs; that can be done through `systemPromptOptions.sections` without a rewrite.

## 7. Side-model jobs, `/big`, `/think`, lessons file

Four unrelated things under one heading (`docs/architecture.md:275-277`, `:43`).

- **Side-model jobs.** Handoff notes on a small fast model. Speed only. Handoffs are rare (18 in the recorded 9B sessions) and each note is one call. A second model must fit in 12 GB next to the 9B and its KV cache, or the router swaps models and the main model's cache is lost; this was not measured. Impact: low. Confidence: medium.
- **`/big`.** Switch to 64K or a stronger model for one task. It can rescue a task the 9B cannot do, so its pass-rate effect per use could be large. It is manual, so no benchmark will show it, and it does not make the small model better. Impact: medium for the user, unmeasurable here. Confidence: low.
- **`/think`.** Raise the thinking budget for one turn. It has no effect until item 2 is on. Impact: low. Confidence: medium.
- **Lessons file.** Itemized lessons kept across sessions. ACE reports +10.6% on agent benchmarks ([ACE](https://arxiv.org/abs/2510.04618), abstract only; models and task details not read). It adds tokens to the prefix against the "fewer rules" evidence in item 6, and neither benchmark carries state across runs. Impact: low to medium. Confidence: low.
- **Cost.** High as a bundle. **Depends on.** Item 2 for `/think`; server configuration for side models and `/big`.

## 8. Promote and Demote

- **What it is.** Move catalog tools onto and off the Allowlist across sessions, with the user's approval (`docs/architecture.md:259-267`).
- **Mechanism.** A Promoted tool needs no `tool_search` call and no mid-session Load. Each Load likely rereads the whole prompt once (`docs/architecture.md:251`).
- **Evidence for.** `tool_search` was 52 of 1,725 recorded tool calls on the 9B (Telemetry files), so the saving is at most a few calls and rereads per session that uses catalog tools. A reread costs the 9B 5 to 10 s (fact 4).
- **Evidence against.** Every Promoted tool adds its definition to every Request, and the outside evidence favours fewer tools: most of the 1.5B to 8B models tested did better with a reduced tool set, and execution time fell by up to 70% ([Less is More](https://arxiv.org/html/2411.15399v1)). Tool definitions are already at their 1.5K target at the median and over it at the 90th percentile, 2,571 tokens (Telemetry files). It needs counts across sessions that Telemetry does not keep (`docs/architecture.md:259`). The benchmarks run with `--no-mcp`, so it cannot be measured there (fact 10).
- **Effect.** Speed and convenience in MCP-heavy sessions.
- **Impact.** Low. Confidence: medium.
- **Cost.** High: cross-session counts, proposals, an approval step.
- **Depends on.** Cross-session Telemetry.

## 9. Skills for common CLIs (gh, git)

- **What it is.** Ship SKILL.md files for gh and git; one index line each, body read on demand (`docs/architecture.md:191`).
- **Mechanism.** Teach a CLI at about 20 tokens of standing cost, in place of an MCP server (`docs/architecture.md:196`).
- **Evidence for.** One canonical example can lift a very small model's tool use (`docs/research.md:29`; source not re-read for this note).
- **Evidence against.** No task in either benchmark needs gh, and both run with `--no-skills` (fact 10). The skills slot is zero in every recorded 9B call (Telemetry files). In Mingbird's published runs a transcript audit found zero uses of its skills tool across 72 cells, and a skill-load loop at 4B evaded its loop guard ([Mingbird](https://arxiv.org/html/2610.02001v2), skills audit). There is no evidence here that the 9B fails at git or gh through bash.
- **Effect.** Pass rate on gh and git tasks only. Slightly negative on prefix size.
- **Impact.** Low. Confidence: medium.
- **Cost.** Low.
- **Depends on.** A benchmark task that uses gh or git, to measure it at all.

## 10. Budget alarm

- **What it is.** A warning when a measured slot passes its target (`docs/architecture.md:50`).
- **Mechanism.** None on the model. It tells the user a slot is over.
- **Evidence.** The slots are already measured per call and shown by `/fw-stats` (`docs/architecture.md:295`). The system prompt is at half its target; tool definitions pass theirs when catalog tools are Loaded (fact 6, item 8). Idle Unloading already handles that case.
- **Effect.** Observability only. Unlike items 1 and 4 it is not a prerequisite for judging anything.
- **Impact.** None direct. Confidence: high.
- **Cost.** Low.

## Not on the list, but found on the way

- **Featherweight's extra calls on the 9B** (fact 3) are the largest measured speed cost for this model, and nothing on the list addresses them. The cause is not established. `plan` was 181 of 1,725 recorded tool calls.
- **The Completion gate is unmeasured here** (fact 9). Adding `completion-checks:` to the benchmark tasks with tests is cheap and would test the module with the strongest outside evidence.
- **The source for that evidence is narrower than `docs/research.md:26` says.** The +0.152 was measured on one 2B model (gemma4:e2b), on 18 tasks with three replications, with thinking off. Mingbird's matrix covers 2B, 4B, 12B and 35B; there is no 9B ([Mingbird](https://arxiv.org/html/2610.02001v2), section 6.4 and Table 8).
- **The 1,339 against 136 uncached tokens per call** in `docs/architecture.md:92` did not reproduce in issue 64, where both arms were at 638 on the task set.

## What could not be verified

- The Mingbird and NVIDIA pages were read only up to the fetch tool's limit (the first 100K characters, plus a second pass on Mingbird). Later appendices were not read.
- The NVIDIA page's text and its Table 2 disagree on median live context (77 to 99K against 7 to 9K). `docs/research.md:7` uses the table's figure.
- `thinking_budget_tokens` was not found in the part of the llama.cpp server README that was read. Its status as an alias comes from PR 23116's description; the PR said to handle the alias (24517) was not read.
- Whether thinking is off for the 9B on the server was inferred from Telemetry (no reasoning tokens, short outputs), not read from the server's flags.
- Not re-read for this note, and cited only as `docs/research.md` cites them: Veseli et al., Chroma, RAG-MCP, the SWE-agent ACI page, the constrained decoding paper, Manus, Small Models Big Tasks, and the full ACE paper.
- The 32K figures in fact 7 are projected from 64K sessions.

## Sources

Repo, at `16f203e`:

- `docs/architecture.md`, `docs/research.md`, `bench/README.md`, `bench/pi-runner.ts`, `bench/models.example.json`, `src/thinking.ts`, `src/settings.ts`, `src/masking/`
- Issues [46](https://github.com/Jarvl/pi-featherweight/issues/46), [47](https://github.com/Jarvl/pi-featherweight/issues/47), [64](https://github.com/Jarvl/pi-featherweight/issues/64)
- PRs [9](https://github.com/Jarvl/pi-featherweight/pull/9), [12](https://github.com/Jarvl/pi-featherweight/pull/12), [14](https://github.com/Jarvl/pi-featherweight/pull/14), [19](https://github.com/Jarvl/pi-featherweight/pull/19), [20](https://github.com/Jarvl/pi-featherweight/pull/20), [21](https://github.com/Jarvl/pi-featherweight/pull/21), [65](https://github.com/Jarvl/pi-featherweight/pull/65)

Local, not in the repo:

- `bench/results/dry.summary.md` and `dry-small.summary.md` in the main checkout (gitignored), the PC dry pass of 11 December
- `~/.pi/featherweight/telemetry/2026-12-10.jsonl` to `2026-12-16.jsonl`, Telemetry records
- pi 1.9.1 managed install: `dist/core/system-prompt.js` and `docs/extensions.md`

External, fetched for this note:

- [The Complexity Trap](https://arxiv.org/html/2508.21433v3), 2025: Table 1, Appendix D.1
- [Mingbird](https://arxiv.org/html/2610.02001v2), 2026: section 6.4, Tables 8 and 11, section 6.5
- [You don't need long context](https://arxiv.org/html/2611.05306v1), NVIDIA, 2026: Table 2, Appendix D
- [IFScale](https://arxiv.org/html/2507.11538v1), 2025
- [The Danger of Overthinking](https://arxiv.org/html/2502.08235), Cuadron et al., 2025: sections 5.1 to 5.4
- [Less is More](https://arxiv.org/html/2411.15399v1), 2024
- [ACE](https://arxiv.org/abs/2510.04618), 2025: abstract only
- [Qwen3.5 run guide](https://unsloth.ai/docs/models/qwen3.5.md), Unsloth
- [llama.cpp server README](https://raw.githubusercontent.com/ggml-org/llama.cpp/master/tools/server/README.md): `cache_prompt`, `--reasoning-budget`
- [llama.cpp issue 28182](https://github.com/ggml-org/llama.cpp/issues/28182) and [PR 23116](https://github.com/ggml-org/llama.cpp/pull/23116)
