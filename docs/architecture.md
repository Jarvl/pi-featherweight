# pi-featherweight: architecture

The design keeps pi's core unchanged and puts all small-model behaviour in one extension package. It targets a working window of 32K tokens on a 12 GB card, with nothing in context that the current turn does not need.

The evidence behind each choice is in [research.md](research.md).

## Goals and constraints

| Constraint | Reference setup | Design target |
| --- | --- | --- |
| GPU | RTX 4070 Ti, 12 GB VRAM | Model + KV cache fully on GPU |
| Default model | Qwen3.5-9B Q6_K | Same; a fast small model for side jobs |
| Context window | 64K | 32K working window, 64K only on demand |
| Fixed prompt overhead | Not measured yet | Under 3K tokens before the first user message |
| Compaction | pi default (reserve 16K, keep 20K) | Handoff note at 75% of the window |
| Serving | llama.cpp router | Unchanged, tuned for prefix reuse |

Five principles:

1. **Pay only for what this turn uses.** Tools, skills and MCP schemas stay out of context until asked for. Small models lose quality quickly as tools, rules and text pile up.
2. **End every call with the task.** The task, plan and current step go last, where a small model's attention is most reliable.
3. **Never break the cached prefix.** Anything that changes per turn goes at the end of the prompt, so llama.cpp reuses the KV cache and prompt processing stays near zero.
4. **Check with code, not with instructions.** Completion checks, linting and format constraints run in the harness instead of being requested in the prompt.
5. **Everything is a module you can swap.** Each behaviour is its own pi extension with its own settings, so you can turn it off, measure, and replace it.

## Context budget

Of a 32K window, about 4K is fixed overhead, about 3K holds the handoff note, about 1.5K is the tail anchor, and about 19K is left for the actual work. The rest is response headroom. Every slot has a hard cap enforced by an extension, and each cap is a fraction of the window so the same rules work at 16K or 64K.

| Slot | Cap at 32K | Rule | Enforced by |
| --- | --- | --- | --- |
| System prompt | 1.5K | pi base prompt plus at most 12 small-model rules | `before_agent_start` |
| Active tool schemas | 1.5K | Only allowlisted tools, terse descriptions | `setActiveTools` |
| Skill index | 0.3K | One line per skill; body loaded on demand | pi skills |
| Project memory and lessons | 1K | AGENTS.md truncated with a pointer; top lessons only | `before_agent_start` |
| Handoff note | 3K (10%) | Written at compaction, replaces old turns | `session_before_compact` |
| Working turns | about 19K | Last 10 turns whole; past half the window, older tool output and thinking masked | `context` |
| Tail anchor | 1.5K | Task, plan, current step, any tool card; appended after the newest tool result past 40% of the window, then kept | `context` |
| One tool result | 4.8K (15%) | Head kept, rest replaced with a "read lines N to M" hint | `tool_result` |
| Response headroom | 4K | Thinking (capped) then the tool call | pi settings, llama.cpp |

Compaction fires at 75% of the window (about 24K at 32K), the ratio NVIDIA used. Observation masking should keep most sessions well below that, so compaction becomes the exception. These numbers are starting points; the first build step measures real overhead so the caps can be set from data.

## Layered architecture

pi stays a stock install that you update normally. All small-model behaviour lives in one package of extensions between pi and llama.cpp, one module per concern.

```
┌──────────────────────────────────────────────────────────────────────┐
│ pi core (unchanged)                                                  │
│ agent loop, JSONL sessions, read/edit/write/bash, skills, TUI        │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ events and hooks
┌──────────────────────────────────▼───────────────────────────────────┐
│ pi-featherweight                                                     │
│  Context budget       Observation masking     Handoff compaction     │
│  Tail anchor *        Allowlist and catalog   Lean tool interface    │
│  Repair + loop guard  Completion gate *       Telemetry              │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ assembled prompt, stable prefix first
┌──────────────────────────────────▼───────────────────────────────────┐
│ llama.cpp router                                                     │
│ Qwen3.5-9B at 32K, thinking on with a cap, q8_0 KV, prompt caching   │
└──────────────────────────────────────────────────────────────────────┘
```

Each module is a separate TypeScript file with its own settings block, so it can be switched off to measure its effect. The two starred modules, the tail anchor and the completion gate, have the strongest evidence for raising a small model's output quality.

Almost every module is a hook, not a tool. Hooks run between pi and the model and cost zero context. Only tools the model can call cost context.

## Context lifecycle

Each model call is assembled from most stable to least stable, so the cached prefix survives from turn to turn.

1. **Stable prefix:** system prompt, active tool schemas, skill index, capped AGENTS.md and top lessons. This changes only between sessions, or once when a catalog tool is activated.
2. **Handoff note**, if a compaction has happened.
3. **Working turns:** messages and tool results since the last handoff. The last 10 turns stay whole. Older tool output is replaced by a one-line placeholder that points to the saved output file.
4. **Tail anchor:** the task (its first 1,500 characters, keeping start and end), the plan with each step's state (written by the model through a small `plan` tool), any tool card a rule triggered, and unread parts of files. Capped at 5% of the window. Once the context passes 40% of the window, it is appended to the newest tool result and kept there on later requests; a new copy is added when its text changes or every 8 turns, and old copies go with masked turns. Never saved to the session.

The anchor is append-only because of what the SWE-bench run showed. A block rebuilt at the very end of every request sits between the history and the model's reply, so on the next call llama.cpp has to roll back past it and reprocess the previous reply, thinking included. Featherweight runs reprocessed 6 to 8 times as many prompt tokens as stock pi this way: a median of 1,339 vs 136 uncached tokens per call on Ornith-1.5-35B-A3B, and 2,046 vs 433 on Qwen 4. The research behind the anchor found that the end of the prompt matters most past about half the window, so below 40% it is left out.

Masking runs in the `context` hook and changes only what is sent; pi's session file keeps every output whole. Each batch rewrites earlier context, so the server reprocesses most of the prompt: 14K to 20K tokens per batch in the SWE-bench run, to remove 0.2K to 4K. With a local prefix cache, tokens already cached cost almost nothing, so masking saves context space, not compute; the "half the cost" result it is based on counts billed input tokens. So a batch starts only once the context passes half the window, and it masks enough old turns to bring the context down to about 30%, which makes batches rare. Masked turns also lose their thinking: both models tested keep thinking in the history, and it was 60 to 80% of everything the model saw again, which masking tool output alone never touched. Idle tool unloading runs on the same turn as a batch, so it adds no extra rebuild. Masking is preferred over summarizing because it matched LLM summarization on solve rate, and it costs no model call.

Tool output is capped as it arrives. A result over 15% of the window, counted in real tokens with llama.cpp's `/tokenize`, is cut to whole lines. A file read keeps its head and points back to the file at the next offset. Command output keeps its tail, where errors are. Anything else keeps its head, and its full output is saved to a session file on disk. If counting fails, the cap falls back to 4 characters per token.

Compaction is a handoff, not a summary of everything. At 75% of the window, the model writes a structured note:

- The task, copied near-verbatim
- Current status and the next step
- Remaining plan and what counts as done
- Facts established, with file paths and line numbers
- Changes made so far
- Dead ends to avoid
- Files already read
- Tools in use: MCP tool signatures, added by the harness (see Tool lifecycle)

The next call starts from the stable prefix, the note, the latest request and the last assistant reply. The note is capped at 10% of the window. A loop guard stops the turn after 3 compactions without new user input. pi still keeps the full session in its JSONL file, so `/tree` can revisit anything.

A task ends only when the completion gate passes. When the model says it is done, the harness re-reads the task, runs the checks it detects in the repo (typecheck, lint, tests), and sends any failure back as the next turn.

### Completion checks

pi has no completion checks of its own; this module is based on the completion controls in [Mingbird](https://arxiv.org/pdf/2610.02001). A check is a shell command with a kind (typecheck, lint or test) and a timeout. The gate detects checks from the repo's own files when a session starts, shows them in the status line, and runs them only when the model says it is done and files have changed. Full builds are left out by default because they are slow, and a typecheck catches the same compile errors much faster.

| Repo has | Checks detected |
| --- | --- |
| `package.json` | Its `typecheck`, `lint` and `test` scripts, run with the package manager its lockfile implies (npm, pnpm, yarn or bun) |
| `tsconfig.json` with no typecheck script | `tsc --noEmit` |
| `pyproject.toml` | `ruff check`, `mypy` or `pyright` if configured, `pytest -q` if pytest is a dependency |
| `Cargo.toml` | `cargo check`, then `cargo test` |
| `go.mod` | `go vet ./...`, then `go test ./...` |
| `.sln` or `.csproj` | `dotnet build --no-restore` (the only compile check .NET has), then `dotnet test --no-build` |
| `Makefile` | Its `check`, `lint` and `test` targets, if present |

Checks run cheapest first and stop at the first failure. Commands run through the same shell as pi's `bash` tool. A slow test suite can be narrowed to tests related to the changed files where the runner supports it, such as `vitest related` or `jest --findRelatedTests`.

To override detection in one repo, add a block to its AGENTS.md:

```markdown
completion-checks:
- npm run lint
- npm test -- --run
```

`completion-checks: none` turns the gate off for that repo. When a task changes no code, or a repo has no checks, the gate falls back to re-showing the task and the plan's done criteria and asking the model to confirm each one.

Lint-on-edit is separate and much smaller: a syntax check of the one edited file using the language's parser, which takes milliseconds.

## Tools and integrations

The model sees a small, fixed set of tools per session. Everything else is reachable through skills or one catalog search tool, so adding an integration costs about one line of context until it is used.

| Layer | What lives there | Context cost |
| --- | --- | --- |
| Core tools | read, edit, write, bash, grep, find, in lean versions | Always on, about 1K |
| Allowlist | One list of direct tools. Any tool not on it stays in the catalog, disabled | Only what is listed |
| Skills | How to use a CLI or script (gh, git, your own scripts). One-line index entry, SKILL.md read on demand | About 20 tokens each |
| Tool catalog | One search tool over every MCP tool and every tool from installed pi packages | About 200 tokens total |
| Tools activated this session | Community tools the model found and used; active until the session ends | Each tool's schema, this session only |
| Promoted tools | Catalog tools that earned a place on the allowlist, about 1K tokens in total | Each tool's schema |

Prefer a CLI plus a skill over an MCP server when both exist. A 9B model handles one bash call more reliably than the two-step search-then-call pattern, and the skill costs less context.

The tool set belongs to one session. Each session starts from the allowlist, which is the only global part. Within the session, `tool_search` loads tools and idle unloading removes them again (see Tool lifecycle). pi records each change in that session's history, so two pi windows keep separate sets and a resumed session gets back what it had. The allowlist itself changes only between sessions, when you approve a promotion or demotion.

The tools follow SWE-agent's interface findings:

- `read` returns 100 to 200 numbered lines at a time, with the total line count and the call for the next chunk.
- Search returns matching file names and counts, not snippets.
- `edit` lints the result and rejects edits that break syntax.
- A command with no output says so explicitly.

Tool descriptions are terse, and the system prompt holds 12 rules or fewer. Everything else becomes a tool card with one example call, added to the tail anchor only when a rule fires. Tool calls are constrained to valid JSON by llama.cpp's grammar, and the model reasons before it calls, not inside the call. A repetition guard escalates from a reminder to disabling a tool when the same call repeats.

### Tool catalog

You can install any number of public pi packages and MCP servers, and the model still sees one search tool until it needs one of them.

pi 1.8 connects MCP servers itself (`~/.pi/agent/mcp.json`) and registers each server tool as `mcp__<server>__<tool>`. A server with `deferred` exposure stays out of the prompt until a search loads it, so no separate MCP adapter is needed. pi's own `tool_search` only reaches `deferred` and `codemode` tools, though, and tools from community packages are declared as soon as they are installed. The catalog closes that gap:

1. **Allowlist on startup.** In `session_start`, everything that is not on the allowlist is turned off with `pi.setActiveTools()`, including community tools.
2. **One search tool.** The catalog registers its own `tool_search`, replacing pi's under the same name so pi's MCP support still turns it on for deferred servers. It ranks every tool that is off (deferred and codemode MCP tools, and community tools the allowlist turned off) with BM25 over names, descriptions and parameters.
3. **Activate on first use.** The best few matches (3 by default) are turned on and listed with one-line signatures. They stay on until they sit idle long enough to be unloaded, or the session ends. Further matches are listed but not loaded. A loaded tool is a real tool with a full schema, so llama.cpp can constrain its arguments.
4. **One cache break per activation.** The tool list changes once; after that the prefix is stable again.
5. **Unloaded when idle**, and back to the catalog next session unless the promotion thresholds put the tool on the allowlist.

The active set is enforced at `session_start` and re-applied in `before_agent_start` and `turn_start` (in case a package or MCP server registers or re-enables tools later). It only calls `setActiveTools()` when the set has drifted, so a steady session never breaks the cache. Telemetry logs the declared set with each tool's schema size whenever it changes. A final filter in `before_provider_request` is planned if telemetry shows tools slipping through between turns.

Two protections apply to community packages:

- **Prompt additions move to the search result.** `promptSnippet` and `promptGuidelines` from tools not on the allowlist are kept out of the system prompt, even after the tool is loaded, so the prompt text stays fixed for the session. (The cache gain depends on the chat template: Qwen3.5 renders the tool list before the system prompt, so a load breaks the cache at the new tool either way.) Both are shown in the `tool_search` result that loads the tool (a snippet that only repeats the description is left out) (`tools.moveHints`, built).
- **Hooks are checked at install.** The harness lists which hooks a new package registers. A package that rewrites prompts, messages or compaction is flagged before it runs, and a budget alarm catches any growth in the fixed prefix.

### Tool lifecycle

Every MCP and community tool starts in the catalog and is promoted to the allowlist only when telemetry shows that searching for it costs more than its schema would.

A loaded tool's full definition goes with every request, because the model needs it to call the tool and llama.cpp needs it to check the call. Masking shrinks old tool results but not definitions, so loaded tools would pile up over a long session without idle unloading:

- **Idle threshold.** A tool that `tool_search` loaded and that has not been called for 10 turns (a setting) is unloaded with `pi.setActiveTools()`. Tools on the allowlist are never unloaded.
- **Same turn as masking.** Unloading waits for the next masking batch and runs on that turn, so both changes share one prompt rebuild. A tool is therefore unloaded at the first masking batch after it reaches the idle threshold. Every idle tool is unloaded in the same change. The unload is applied in `turn_end`, because pi applies a tool-set change made there to the next request, the same request where the new batch is masked.
- **Reloading is a search.** If the model needs an unloaded tool again, it searches for it. Its earlier calls stay in the history, which is harmless.
- **Cost.** With llama.cpp, the tool list sits at the top of the prompt in Qwen's chat template, so each load or unload likely reprocesses the whole prompt once. Telemetry logs the declared set on every change, so the real cost shows in prompt processing time.

Within a session, three mechanisms keep a recently used tool usable without searching again, even after its results are masked:

- **Actions survive masking.** Masking keeps the model's own calls and replaces only the results, so an earlier call to a loaded tool stays in context for the model to copy.
- **Masked search results keep a signature.** The placeholder keeps a one-line signature per tool, such as `jira_search(query, project?, max_results?)`.
- **The handoff note carries a "Tools in use" list.** The harness builds it from telemetry, not the model. It includes proxied tools with at least one successful call in the session, most recent first, capped at about 8 tools or 200 tokens. It leaves out core and promoted tools, tools only searched for, tools whose calls all failed, and skills. A tool not called since the previous handoff drops off at the next one.

Promotion and demotion work across sessions. Telemetry proposes each change at the end of a session and you approve it, because it changes the stable prefix.

| Change | Trigger (starting values) |
| --- | --- |
| Promote | More than 2 of the last 10 proxied calls failed |
| Promote | Searched 2 or more times in one session |
| Promote | Used in 3 or more of the last 10 sessions |
| Demote | Least-used promoted tool when promoted schemas pass about 1K tokens in total |
| Demote | Unused for 20 sessions |

## Fast inference

Speed comes mostly from not reprocessing the prompt. With a stable prefix and llama.cpp reusing its KV cache, each turn only processes the new tokens at the tail.

- **Prefix reuse.** One llama.cpp slot per session, with prompt caching on. Only masking batches (which also carry idle tool unloading), tool loads and compaction rewrite earlier context, and all are planned or bounded.
- **Smaller KV cache.** Run at 32K with flash attention and a q8_0 KV cache. The VRAM this frees goes to speed, or to a larger model later.
- **Thinking on, with a cap.** llama.cpp turns thinking off by default for Qwen3.5 9B and smaller. The harness can add a per-reply thinking budget to each request (`thinking.budget`, per model `thinkingBudget`, sent as llama-server's `thinking_budget_tokens`); it is off until tested on the server. In the SWE-bench run one reply thought for 16,384 tokens, hit the output limit and ended the run with no patch. A `/think` command to raise the budget for a planning-heavy turn is not built.
- **Model presets.** Qwen's recommended settings for precise coding with thinking: temperature 0.6, top_p 0.95, top_k 20, presence penalty 0.
- **Side jobs off the main model.** Handoff notes, ranking catalog search results and summarizing long outputs can go to a small fast model if one fits in VRAM. If not, the main model does them.
- **Escalation, not default.** A `/big` command switches the router to a 64K window or a stronger model for one hard task, then returns to the default.

One point to verify early: Qwen3.5 uses a hybrid attention design, and llama.cpp's prefix reuse may behave differently for it, so the baseline should measure prompt processing time per turn directly.

## Configuration

Every number in this doc is a setting, not a constant.

| Group | Examples | How it adapts |
| --- | --- | --- |
| Scales with the window | Compaction at 75%, tool result cap 15%, handoff note 10%, slot budgets | Stored as fractions. The window size is read from the active model's entry in pi's `models.json`, so a 16K or 64K model gets matching caps automatically |
| Tied to the model | Thinking on or off and its budget, sampling values, turns kept whole by masking, tool-call quirks | Keyed by model id and applied automatically when the model changes. A model with no entry uses the defaults |
| Your preferences | Allowlist, idle turns before unloading, promotion and demotion thresholds, loop guard limits, `/big` target | Global, edited by hand or through approved telemetry suggestions |

All three live in one settings file in this repo, with defaults at the top and per-model overrides below. Nothing is configured per project: the completion gate detects each repo's checks on its own, and a line in a repo's AGENTS.md can override them.

The task-set runner can sweep any setting, for example masking at 5, 10 and 15 turns, and write the best value back into that model's entry.

## Measurement loop

Every module ships with a switch and gets judged against a baseline. A `telemetry` extension logs one line per model call to a local JSONL file, and a small task set replays the same work after each change.

| Metric | Source | Why it matters |
| --- | --- | --- |
| Prompt tokens per call, split by slot | `context` hook | Shows which slot is growing |
| Prompt processing time and cached tokens | llama.cpp response timings | Confirms the prefix is being reused |
| Generation tokens per second | llama.cpp response timings | Speed you actually feel |
| Compactions per task | `session_compact` | Too many means caps are too loose or the window is too small |
| Malformed tool calls | `tool_call` | Main failure mode of small models |
| Task pass or fail | Task set | The only metric that says it got better |

The task set starts with 10 to 15 real tasks, each with a check that can run unattended. Add a task every time the harness fails in daily use.

## What lives outside pi

- **llama.cpp server settings:** context size, KV cache type, flash attention, prompt caching, side models.
- **Constrained tool calls:** llama.cpp enforces the JSON grammar when tool calling is enabled; the extension makes sure the request turns it on.
- **The task-set runner:** a separate script that drives pi non-interactively.

## Build order

1. **Measure first.** Repo skeleton, the `telemetry` module, and a baseline of stock pi at 64K and 32K on the task set, with thinking off and on.
2. **Tail anchor and caps.** Tail anchor with a `plan` tool, tool output cap, AGENTS.md cap. Built. The rewrite of the system prompt into 12 rules or fewer was split out and is not built yet.
3. **Observation masking, then handoff compaction**, replacing pi's default for small windows. Built. The harness writes the task, plan, files and tools-in-use parts of the note; the model writes status, facts, changes and dead ends. The tool results kept after a handoff are ones the model has not read yet, so they stay, cut to a shared 10% of the window, and the first request after a handoff stays under 20K at 64K.
4. **Lean tool interface, tool-call repair and the repetition guard.** Repair and the guard are built: duplicate-line warnings on edits, syntax checks that undo edits breaking a file that parsed before, hints on edit-not-found, unknown-tool and schema errors, and a reminder-then-block ladder for identical calls. The read and search interface changes are not built.
5. **Completion gate.** Built, in pi's `turn_end` hook on a turn that ends with a final answer, where the run is still active so Escape stops a running check. It runs the detected or AGENTS.md checks when the model gives its final answer and files changed, sends the first failure back (at most 3 rounds per prompt), and reminds the model once about unfinished plan steps. A baseline run before the first edit of a prompt lets failures that were already there pass, and the message names only new ones. Narrowing tests to related files, lint-on-edit, and confirming done criteria when no code changed are not built.
6. **Allowlist and integrations:** the allowlist and tool catalog (built early, because the first measurements showed tool schemas were the largest prompt slot), then skills for common CLIs.
7. **Speed extras and the lessons file:** side-model jobs, the `/big` command, and itemized lessons.

## Sources

- [pi extension API docs](https://app.unpkg.com/@earendil-works/pi-coding-agent@0.83.0/files/docs/extensions.md)
- [pi README](https://unpkg.com/@earendil-works/pi-coding-agent@0.83.0/README.md)
- [little-coder](https://github.com/itayinbarr/little-coder): small-model extensions built on pi
- [pi-mcp-adapter](https://github.com/nicobailon/pi-mcp-adapter): MCP proxy tool and lazy servers (superseded by pi 1.8's built-in MCP support)
- [Coding agent on a 6 GB GPU](https://blog.wiseprobe.io/posts/coding-agent-6gb-laptop-gpu-4b-model/)
