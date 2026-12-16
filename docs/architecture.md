# pi-featherweight: architecture

The design keeps pi's core unchanged and puts all small-model behaviour in one extension. It targets a working window of 32K tokens on a 12 GB card, with nothing in context that the current turn does not need.

The evidence behind each choice is in [research.md](research.md). The terms in capitals are defined in [GLOSSARY.md](../GLOSSARY.md), and the decisions that depart from the first design are recorded in [adr/](adr/).

This doc describes the target design. Where the code does not match it yet, the text says so with one of two labels:

- **Not built:** part of the design, with no code yet.
- **To be removed:** in the code today, and no longer part of the design.

## Goals and constraints

| Constraint | Reference setup | Design target |
| --- | --- | --- |
| GPU | RTX 4070 Ti, 12 GB VRAM | Model + KV cache fully on GPU |
| Default model | Qwen3.5-9B Q6_K | Same; a fast small model for side jobs |
| Context window | 64K | 32K working window, 64K only on demand |
| Fixed prompt overhead | Not measured yet | Under 3K tokens before the first user message |
| Compaction | pi default (reserve 16K, keep 20K) | Handoff note at 75% of the window |
| Serving | llama.cpp router | Unchanged, tuned for prefix reuse |

Six principles:

1. **Pay only for what this turn uses.** Tools, skills and MCP schemas stay out of context until asked for. Small models lose quality quickly as tools, rules and text pile up.
2. **End every call with the task.** The task and plan go last, where a small model's attention is most reliable.
3. **Never break the cached prefix.** Anything that changes per turn goes at the end of the prompt, so llama.cpp reuses the KV cache and prompt processing stays near zero.
4. **Check with code, not with instructions.** Completion checks run in the harness instead of being requested in the prompt.
5. **One module per behaviour, each with its own switch.** Every behaviour is a module with its own settings block and on/off switch, so you can turn it off and measure. They ship as one extension, not one each ([ADR 0003](adr/0003-one-extension-not-one-per-behaviour.md)).
6. **Leave pi's tools alone.** The extension never changes what a Built-in tool is given, what it does or what it returns. A better tool is built as an Own tool ([ADR 0004](adr/0004-built-in-tools-are-left-alone.md)).

## Context budget

Of a 32K window, about 4K is fixed overhead, about 3K holds the Handoff note, about 1.5K is the Anchor, and about 19K is left for the actual work. The rest is response headroom. Each Budget is a fraction of the window, so the same rules work at 16K or 64K.

Some Budgets are enforced by cutting. Others cover text the extension cannot cut without breaking it (the system prompt, tool definitions, the skill index); those are targets that Telemetry measures.

| Slot | Budget at 32K | Rule | How it is held |
| --- | --- | --- | --- |
| System prompt | 1.5K | pi's base prompt. A rewrite into at most 12 small-model rules is not built | Target, measured by Telemetry |
| Tool definitions | 1.5K | Only tools on the Allowlist, plus Loaded tools | Target, measured by Telemetry |
| Skill index | 0.3K | One line per skill; body loaded on demand (pi's own skills) | Target, measured by Telemetry |
| Project memory | 1K (3%) | AGENTS.md truncated with a pointer. A lessons file is not built | Cut in `before_agent_start` |
| Handoff note | 3K (10%) | Written at a Handoff, replaces old turns | Cut in `session_before_compact` |
| Working turns | about 19K | No Budget of its own. Masking and the Handoff keep it down | See Context lifecycle |
| Anchor | 1.5K (5%) | Task, Plan and unread file ranges. The Budget is per copy, estimated at 4 characters per token | Cut in the Request rewrite |
| One tool result | 4.8K (15%) | The Cap. The note pointing to the rest is added on top, so a capped result can run 2 to 4% over | Cut in `tool_result` |
| Response headroom | 4K | Thinking, then the tool call | pi and llama.cpp settings; the extension sets nothing |

Telemetry splits each call's prompt tokens into system prompt, skill index, project memory, tool definitions, working turns, Handoff note and Anchor, so every row above has its own number. A slot with nothing in it (no skills, no AGENTS.md, no Handoff yet) reports zero. A budget alarm that warns when a measured slot passes its target is not built.

These numbers are starting points; the first build step measures real overhead so the Budgets can be set from data.

## Layered architecture

pi stays a stock install that you update normally. All small-model behaviour lives in one extension between pi and llama.cpp, one module per behaviour.

```
┌──────────────────────────────────────────────────────────────────────┐
│ pi core (unchanged)                                                  │
│ agent loop, JSONL sessions, read/edit/write/bash, skills, TUI        │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ events and hooks
┌──────────────────────────────────▼───────────────────────────────────┐
│ pi-featherweight                                                     │
│  Cap and Budgets      Masking                 Handoff                │
│  Anchor *             Allowlist and catalog   Output store           │
│  Notes + loop guard   Completion gate *       Telemetry              │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ assembled prompt, stable prefix first
┌──────────────────────────────────▼───────────────────────────────────┐
│ llama.cpp router                                                     │
│ Qwen3.5-9B at 32K, thinking on with a cap, q8_0 KV, prompt caching   │
└──────────────────────────────────────────────────────────────────────┘
```

Each module is a folder under `src/` with its own settings block and switch, so it can be turned off to measure its effect. They are wired together in one place, `createFeatherweight`, which fixes the order of their handlers on shared pi events. The modules share some state: which results are masked, where Anchors were placed, the turn count, the output store. That is why they are one extension; see ADR 0003. Nothing supports replacing one module with another implementation.

The two starred modules, the Anchor and the Completion gate, have the strongest evidence for raising a small model's output quality.

Almost every module is a hook, not a tool. Hooks run between pi and the model and cost zero context. The extension has two Own tools, `plan` and `tool_search`.

## Context lifecycle

Each model call is assembled from most stable to least stable, so the cached prefix survives from turn to turn.

1. **Stable prefix:** system prompt, tool definitions, skill index and capped AGENTS.md. This changes only between sessions, or when a tool is Loaded or Unloaded.
2. **Handoff note**, if a Handoff has happened.
3. **Working turns:** messages and tool results since the last Handoff. The last 3 turns stay whole. Once Fill passes half the window, the largest older tool output is replaced by a one-line Placeholder that points to the Saved output.
4. **Anchor:** the Task (its first 1,500 characters, keeping start and end), the Plan with each step's state (written by the model through the `plan` tool), and the parts of files left unread. Once Fill passes 40% of the window, it is appended to the newest tool result and kept there on later Requests; a new copy is added when its text changes or every 8 turns, and old copies go once Masking strips the thinking of their turn. Never saved to the session.

The Anchor is append-only because of what the SWE-bench run showed. A block rebuilt at the very end of every Request sits between the history and the model's reply, so on the next call llama.cpp has to roll back past it and reprocess the previous reply, thinking included. Featherweight runs reprocessed 6 to 8 times as many prompt tokens as stock pi this way: a median of 1,339 vs 136 uncached tokens per call on Ornith-1.5-35B-A3B, and 2,046 vs 433 on Qwen 4. The research behind the Anchor found that the end of the prompt matters most past about half the window, so below 40% it is left out.

One module, the Request rewrite (`src/request`), is the only `context` hook. It runs Masking, then the cut of the results kept after a Handoff, then the Anchor, and it owns what they share: which results are masked, the turn before which thinking is stripped, where Anchors were placed and the turn count. All of that starts over together after a Handoff.

### Masking

Masking changes only what is sent; pi's session file keeps every output whole. Each Masking batch rewrites earlier context, so the server reprocesses most of the prompt: 14K to 20K tokens per batch in the SWE-bench run, to remove 0.2K to 4K. With a local prefix cache, tokens already cached cost almost nothing, so Masking saves context space, not compute; the "half the cost" result it is based on counts billed input tokens.

So a batch starts only once Fill passes half the window, which makes batches rare. A batch first strips the thinking of every turn older than the last 3: both models tested keep thinking in the history, and it was 60 to 80% of everything the model saw again. It then masks tool results, largest first, until Fill is estimated at about 30%. Nothing is masked between batches, so the Request stays the same from one batch to the next.

A result can be masked once the model has replied to it, meaning a reply follows it in the Transcript. Results after the last reply are never masked, and neither are results in the last 3 turns, because the largest result is often the one in use (a file just read, about to be edited). Two more kinds are never masked: results under 300 characters, and `tool_search` results, which are the only place the model sees a Loaded tool's signature and usage notes.

Results used to be masked oldest first, never within the last 10 turns. Several large results in a row could then carry Fill from 50% to the Handoff at 75% with nothing old enough to mask, which is the kind of Handoff Masking exists to prevent. Size order reaches those results as soon as the model has replied to them.

When the kept turns hold most of the tokens, no batch can reach 30%, and Fill is over half again on the next turn. In the second SWE-bench run that started a batch every one or two turns, 4 to 7 times in a long session, each time for a near-full reread. So batches are at least 5 turns apart, and a batch that would remove less than 10% of the window (thinking included) is skipped until more can be removed.

What is masked is held as the set of masked results and the turn before which thinking is stripped. Both change only in a batch and both start over after a Handoff. An Anchor copy is dropped once that turn passes the copy's own turn. When that drops the only copy, a new one is placed on the same Request, so a Request past 40% Fill is never left without an Anchor.

Replaying the 8 SWE-bench Verified Mini sessions that masked (`scripts/masking-replay.ts`, 65K window) gives no batches closer than 5 turns in either order. Size order with the last 10 turns kept starts 15 batches, the same as age order, and with the last 3 kept it starts 18. The tokens read again after batches fall from about 297K (age order) to about 213K, because each Request is smaller once more is masked. The replay takes Fill from the recorded runs, so it cannot show how Fill evolves under size order. The default of 3 kept turns is provisional until the task set and SWE-bench Mini are run with 0, 3 and 10.

Idle tool Unloading runs on the same turn as a batch, so it adds no extra rebuild. Masking is preferred over summarizing because it matched LLM summarization on solve rate, and it costs no model call.

### The Cap

Tool output is cut as it arrives. A result over 15% of the window, counted in real tokens with llama.cpp's `/tokenize`, is cut to whole lines:

- A file read keeps its head and points back to the file at the next offset.
- Command output keeps its tail, where errors are.
- Anything else keeps its head.

Command output and other results have their full text kept as a Saved output; a read needs none, because the file is the full text. Reading a Saved output back is itself capped, so the model pages through it in chunks. The Cap is the one place the extension changes a Built-in tool's result: nothing else can bound a result the model has not read yet, since Masking only acts on results already read.

Each result is capped on its own. There is no combined limit across results; see the known gap under Masking.

If counting fails, the Cap falls back to an estimate. That is 1 character per token, which can never overshoot (at 4, digit-heavy output could exceed its Budget several times over). The Fill estimate and the Anchor stay at 4.

A whole-file read over the Cap is capped like any other read: it keeps its head and points back to the file at the next offset. ADR 0004 explains why there is no file map.

### Handoff

Compaction is a Handoff, not a summary of everything. pi decides when to ask: at the window minus its `compaction.reserveTokens` setting (16,384 by default). The extension cannot make pi ask earlier; it cancels any ask below 75% of the window. So the Handoff lands at 75% for windows up to 64K. Above that, with pi's default, it lands later (87.5% at 128K) unless `reserveTokens` is set to a quarter of the window. At session start the extension warns when pi's settings would make it land late, naming `compaction.reserveTokens` and the value to use.

The Handoff note has parts written by the harness, which it knows for certain, and parts written by the model:

- The Task: the user's latest request as written, under a short clipped list of the earlier requests since the last Handoff and the Task from the previous note, so a follow-up like "continue" does not become the whole Task (harness). The list takes what the latest request leaves of the Task's share of the note's Budget; the newest earlier requests are kept and older ones are counted.
- The Plan, with every step's state (harness)
- Current status and the next step (model)
- Facts established, with file paths and line numbers (model)
- Changes made so far (model)
- Dead ends to avoid (model)
- Files read and files changed (harness)
- Tools in use: signatures of Loaded tools the model has called (harness; see Tool lifecycle)
- The tool calls whose results follow the note unread (harness)

The model writes its parts with thinking off and no tools. If that call fails, the harness parts remain.

The next call starts from the stable prefix, the note, and the last assistant reply with its tool results. The latest request is not kept as a separate message; the note carries it, and the Anchor restates it at the end. The kept tool results are ones the model has not read yet, so they stay, cut to a shared 10% of the window.

The note's Budget is 10% of the window. The Plan and the file lists are clipped first (the Plan to 20% of the Budget, each file list to 8%), and each says when it was clipped, so the model's parts keep a usable share. The Plan is clipped by leaving out done steps (with a count), then shortening step text; a step not done is never dropped, because the Plan of record is read back from the note, even if that leaves the Plan over its share. If the note is still over, the model's parts are trimmed.

A loop guard stops the turn after 3 Handoffs without new user input. pi still keeps the full session in its JSONL file, so `/tree` can revisit anything.

### A reply cut off at the output limit

When a reply hits the output limit before making a tool call, usually after a long stretch of thinking, pi would end the Prompt with nothing done. The extension sends one short message back and continues, at most twice per Prompt. This rests on one SWE-bench run and has no before-and-after measurement. The thinking budget (see Fast inference) is the real fix; once it is tested and on, this recovery is to be removed.

## Completion gate

pi has no completion checks of its own; this module is based on the completion controls in [Mingbird](https://arxiv.org/pdf/2610.02001). A Completion check is a shell command from the repo's AGENTS.md. The gate takes checks only from there, never guessing them from package.json, a Makefile, tox.ini and the like, and shows them in the status line.

```markdown
completion-checks:
- npm run lint
- npm test -- --run
```

With no block, or `completion-checks: none`, the gate doesn't run.

The gate runs the checks at two moments:

- **Before the first edit of a Prompt**, to record which failures are already there. These are Pre-existing failures and are never sent back.
- **When the model gives its final answer and files have changed.** Checks run in the order listed. The first one with new failures is sent back to the model (a Send-back), naming only the new failures and telling the model to stay within the user's request.

The Prompt ends when the checks pass. It also ends without a pass in these cases, each of which came from a real run:

- After 3 Send-backs in one Prompt. The user is warned. The number 3 has no measurement behind it.
- When the model answers again after a Send-back without changing anything. The user is warned. This is the model's way to say a failure is outside the request.
- When the user has queued messages; those come first.
- When the user presses Escape, which also stops a running check.

A check that cannot start (the command is not found) is sent to the model as its own kind of Send-back, counted against the limit and never treated as a Pre-existing failure, so the model can set the check up.

The gate also reminds the model once per Prompt about unfinished Plan steps, when the Plan was written during that Prompt.

Narrowing tests to the files that changed is not built.

## Tools and integrations

The model sees a small, fixed set of tools per session. Everything else is reachable through skills or one search tool, so adding an integration costs about one line of context until it is used.

| Layer | What lives there | Context cost |
| --- | --- | --- |
| Built-in tools | read, edit, write, bash, grep, find, ls, as pi provides them | Always on, about 1K |
| Own tools | `plan` and `tool_search` | Always on |
| Allowlist | One list of the tools on from the start. Any tool not on it stays in the catalog, off | Only what is listed |
| Skills | How to use a CLI or script (gh, git, your own scripts). One-line index entry, SKILL.md read on demand. The package ships none yet: not built | About 20 tokens each |
| Tool catalog | `tool_search` over every MCP tool and every tool from installed pi packages | About 200 tokens total |
| Loaded tools | Tools the model found and used; on until they go idle or the session ends | Each tool's definition, this session only |
| Promoted tools | Catalog tools that earned a place on the Allowlist. Not built | Each tool's definition |

Prefer a CLI plus a skill over an MCP server when both exist. A 9B model handles one bash call more reliably than the two-step search-then-call pattern, and the skill costs less context.

The tool set belongs to one session. Each session starts from the Allowlist, which is the only global part. Within the session, `tool_search` Loads tools and idle Unloading removes them again. A resumed session gets back what it had.

### Built-in tools are left alone

The extension never changes what a Built-in tool is given, what it does on disk or what it returns. It may choose which tools are offered, stop a run, and shape what is sent to the model in the Request. It may also replace a Built-in tool outright with an Own tool, as `tool_search` does. The reasons are in ADR 0004.

Two narrow allowances:

- **The Cap** cuts an oversized result (see Context lifecycle).
- **Two notes on pi's own errors**, where no tool ran. When a call fails validation, the note shows the correct argument shape for the tool the model named. When the model names a tool that exists but is off, the note says so and points to `tool_search`. When the name matches no tool, the note lists the tools that are on. None ever points at a tool the model did not name.

Better versions of read, search and edit (numbered chunks, names-only search results, an edit that checks syntax) would be built as Own tools. That is out of scope for now.

### Loop guards

- **Identical calls.** The same call with the same arguments runs normally, because a file or an outside system may have changed between calls. Only a runaway loop is stopped: the 8th identical call in a row ends the run.
- **Plan calls.** A 4th `plan` call in a row with no other tool between is refused. One Prompt once made 28 in a row.

### Tool catalog

You can install any number of public pi packages and MCP servers, and the model still sees one search tool until it needs one of them.

pi connects MCP servers itself (`~/.pi/agent/mcp.json`) and registers each server tool as `mcp__<server>__<tool>`. A server with `deferred` exposure stays out of the prompt until a search loads it. pi's own `tool_search` only reaches `deferred` and `codemode` tools, though, and tools from community packages are declared as soon as they are installed. The catalog closes that gap:

1. **Allowlist on startup.** In `session_start`, everything that is not on the Allowlist is turned off with `pi.setActiveTools()`, including community tools.
2. **One search tool.** The catalog registers its own `tool_search`, replacing pi's under the same name. It ranks every tool that is off.
3. **Load on first use.** The best matches are Loaded and listed with one-line signatures. A Loaded tool is a real tool with a full definition, so llama.cpp can constrain its arguments.
4. **One cache break per Load.** The tool list changes once; after that the prefix is stable again.
5. **Unloaded when idle**, and back to the catalog next session.

Ranking is the extension's own code, following the same rules as pi's ranker. A query that is exactly a tool's name puts that tool first. After that, tools matching more of the query's words come first, and a BM25 score breaks ties: a word in the tool's name counts most, a word in its description or parameters less, a word in its MCP server's name a little.

Three limits apply to the ranked list:

| Setting | Default | Effect |
| --- | --- | --- |
| `maxResults` | 6 | Only the top 6 are shown |
| `maxLoad` | 3 | At most 3 of those are Loaded |
| `minRelativeScore` | 0.25 | One is Loaded only if its score is at least a quarter of the top match's |

Matches shown but not Loaded are listed by name and signature, and the model can Load one by searching its exact name. The quarter-score cutoff rests on one case, where a search Loaded a tool that was never used, and ranking accuracy has not been measured.

The active set is enforced at `session_start` and re-applied in `before_agent_start` and `turn_start` (in case a package or MCP server registers or re-enables tools later). It only calls `setActiveTools()` when the set has drifted, so a steady session never breaks the cache. A tool that another tool turns on is treated as Loaded. Telemetry logs the declared set with each tool's definition size whenever it changes.

One protection applies to community packages: **prompt additions move to the search result.** `promptSnippet` and `promptGuidelines` from tools not on the Allowlist are kept out of the system prompt, even after the tool is Loaded, so the prompt text stays fixed for the session. Both are shown in the `tool_search` result that Loads the tool (`tools.moveHints`). The cache gain depends on the chat template: Qwen3.5 renders the tool list before the system prompt, so a Load breaks the cache at the new tool either way.

### Tool lifecycle

A Loaded tool's full definition goes with every Request, because the model needs it to call the tool and llama.cpp needs it to check the call. Masking shrinks old tool results but not definitions, so Loaded tools would pile up over a long session without idle Unloading:

- **Idle threshold.** A Loaded tool that has not been called for 10 turns (a setting) is Unloaded. Tools on the Allowlist are never Unloaded. The count starts again after a Handoff.
- **Same turn as Masking.** Unloading waits for the next Masking batch and runs on that turn, so both changes share one prompt rebuild. It is applied in `turn_end`, because pi applies a tool-set change made there to the next Request. With Masking off, an idle tool is Unloaded at the next `turn_end`.
- **Reloading is a search.** If the model needs an Unloaded tool again, it searches for it.
- **Cost.** With llama.cpp, the tool list sits at the top of the prompt in Qwen's chat template, so each Load or Unload likely reprocesses the whole prompt once.

Within a session, three things keep a recently used tool usable without searching again:

- **Calls survive Masking.** Masking keeps the model's own calls and replaces only the results.
- **Search results are never masked**, so the signature stays in context.
- **The Handoff note carries a "Tools in use" list.** The harness builds it from the Transcript: Loaded tools not on the Allowlist (matched by pattern) with at least one successful call since the last Handoff, most recent first, at most 8. Unloaded tools are left out, since the model cannot call them.

Promote and Demote change the Allowlist itself, across sessions. **Not built.** Telemetry would propose each change at the end of a session and you would approve it, because it changes the stable prefix. It needs counts across sessions, which Telemetry does not keep yet.

| Change | Trigger (starting values) |
| --- | --- |
| Promote | More than 2 of the last 10 calls failed |
| Promote | Searched 2 or more times in one session |
| Promote | Used in 3 or more of the last 10 sessions |
| Demote | Least-used Promoted tool when Promoted definitions pass about 1K tokens in total |
| Demote | Unused for 20 sessions |

## Fast inference

Speed comes mostly from not reprocessing the prompt. With a stable prefix and llama.cpp reusing its KV cache, each turn only processes the new tokens at the tail.

- **Prefix reuse.** One llama.cpp slot per session, with prompt caching on (server configuration). Only Masking batches (which also carry idle tool Unloading), tool Loads and Handoffs rewrite earlier context, and all are planned or bounded.
- **Smaller KV cache.** Run at 32K with flash attention and a q8_0 KV cache. The VRAM this frees goes to speed, or to a larger model later.
- **Thinking on, with a cap.** llama.cpp turns thinking off by default for Qwen3.5 9B and smaller. The harness can add a per-reply thinking budget to each request (`thinking.budget`, per model `thinkingBudget`, sent as llama-server's `thinking_budget_tokens`); it is off until tested on the server. In the SWE-bench run one reply thought for 16,384 tokens, hit the output limit and ended the run with no patch. A `/think` command to raise the budget for a planning-heavy turn is not built.
- **Side jobs off the main model.** Handoff notes and similar chores could go to a small fast model if one fits in VRAM. Not built: the main model does them.
- **Escalation, not default.** A `/big` command to switch to a 64K window or a stronger model for one hard task, then return. Not built.

One point to verify early: Qwen3.5 uses a hybrid attention design, and llama.cpp's prefix reuse may behave differently for it, so the baseline should measure prompt processing time per turn directly.

## Configuration

Nearly every number in this doc is a setting.

| Group | Examples | How it adapts |
| --- | --- | --- |
| Scales with the window | Handoff at 75%, the Cap at 15%, Handoff note 10%, Anchor 5% | Stored as fractions. The window size comes from the model's `contextWindow` in featherweight's settings if set, then from pi's model entry, then 32,768 |
| Tied to the model | Thinking budget, window size, turns kept whole by Masking | Keyed by model id under `models`, with `modelDefaults` for the rest. A model with no entry uses the defaults |
| Your preferences | Allowlist, idle turns before Unloading, search limits, loop guard limits | Global, edited by hand |

All of it lives in one file, `~/.pi/featherweight/settings.json`, next to the Saved outputs and Telemetry. Defaults are in code; the file holds only what you change. Nothing is configured per project: the Completion gate takes each repo's checks from that repo's AGENTS.md.

## Measurement loop

Every module ships with a switch and gets judged against a baseline. The Telemetry module writes Telemetry records to a local JSONL file: one per model call, one per tool call, and one each time a module acts (a Masking batch, a Cap, a Handoff, a Send-back, a Load or Unload). The `/fw-stats` command summarizes the current session.

| Metric | Source | Why it matters |
| --- | --- | --- |
| Prompt tokens per call, split by slot | `context_with_system` hook, which sees the system prompt and tool list after the Request rewrite | Shows which slot is growing |
| Prompt processing time and cached tokens | llama.cpp response timings | Confirms the prefix is being reused |
| Generation tokens per second | llama.cpp response timings | Speed you actually feel |
| Handoffs per task | `session_compact` | Too many means Budgets are too loose or the window is too small |
| Malformed tool calls, by kind | `tool_execution_end`; pi skips `tool_call` for an unknown tool or bad arguments | Main failure mode of small models |
| Task pass or fail | Benchmarks | The only metric that says it got better |

Two benchmarks compare stock pi with featherweight:

- **The task set** (`bench/run.ts`): 11 real tasks, each with a check that can run unattended. Add a task every time the harness fails in daily use.
- **SWE-bench Verified Mini** (`bench/swe.ts`), run in Docker. It produced the findings that reshaped the Anchor and Masking.

Each benchmark result records the featherweight settings it ran with: the defaults with the settings file's changes on top (the defaults alone when there is no file), or that featherweight was not loaded for the stock arm. Not built: a runner option to sweep one setting across several values (for example the turns Masking protects at 0, 3 and 10). You choose the value from the results; nothing is written back automatically.

## What lives outside pi

- **llama.cpp server settings:** context size, KV cache type, flash attention, prompt caching, side models.
- **Sampling and thinking on or off.** Qwen's recommended settings for precise coding with thinking are temperature 0.6, top_p 0.95, top_k 20, presence penalty 0. They are set on the server or in pi's model entry, not by the extension.
- **Constrained tool calls.** The design relies on llama.cpp constraining tool calls to valid JSON when tools are sent. The extension does nothing to turn this on, and that the server does it by default has not been checked.
- **The benchmark runners:** separate scripts that drive pi non-interactively.

## Build status

Built:

- Telemetry and `/fw-stats`
- The Allowlist and tool catalog, with idle Unloading
- Masking, by Fill, largest already-read results first
- The Anchor and the `plan` tool
- The Cap and the AGENTS.md cut
- The Handoff
- The Completion gate, with the baseline run and Pre-existing failures
- The loop guards
- The output store, which keeps Saved outputs for 30 days
- Recovery from a reply cut off at the output limit

To be removed:

- Cut-off reply recovery, once the thinking budget is on

Not built, in rough order:

1. The settings sweep in the benchmark runner (it also sets the number of turns Masking keeps whole)
2. The system prompt rewritten into at most 12 small-model rules
3. The budget alarm
4. Skills for common CLIs
5. Promote and Demote
6. Side-model jobs, `/big`, `/think` and the lessons file
7. Narrowing Completion checks to the files that changed

A baseline of stock pi at 64K and 32K on the task set, with thinking off and on, has tooling but no recorded results yet.

## Sources

- [pi extension API docs](https://app.unpkg.com/@earendil-works/pi-coding-agent@0.83.0/files/docs/extensions.md)
- [pi README](https://unpkg.com/@earendil-works/pi-coding-agent@0.83.0/README.md)
- [little-coder](https://github.com/itayinbarr/little-coder): small-model extensions built on pi
- [pi-mcp-adapter](https://github.com/nicobailon/pi-mcp-adapter): MCP proxy tool and lazy servers (superseded by pi's built-in MCP support)
- [Coding agent on a 6 GB GPU](https://blog.wiseprobe.io/posts/coding-agent-6gb-laptop-gpu-4b-model/)
