<p align="center">
  <img src="docs/assets/banner.svg" alt="pi-featherweight: lean, low-context extensions for the pi coding agent on small local models" width="100%">
</p>

<p align="center">
  <a href="https://github.com/Jarvl/pi-featherweight/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Jarvl/pi-featherweight/ci.yml?branch=main&amp;label=CI&amp;logo=githubactions&amp;logoColor=white&amp;style=flat-square" alt="CI"></a>
  <a href="package.json"><img src="https://img.shields.io/github/package-json/v/Jarvl/pi-featherweight?label=version&amp;color=2dd4bf&amp;style=flat-square" alt="Version"></a>
  <a href="#readme"><img src="https://img.shields.io/badge/status-early-f59e0b?style=flat-square" alt="Status: early"></a>
  <a href="https://github.com/badlogic/pi-mono"><img src="https://img.shields.io/badge/pi-extension%20package-a78bfa?style=flat-square" alt="pi extension package"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%E2%89%A522.19-339933?logo=nodedotjs&amp;logoColor=white&amp;style=flat-square" alt="Node 22.19 or later"></a>
  <a href="tsconfig.json"><img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white&amp;style=flat-square" alt="TypeScript"></a>
  <a href="biome.json"><img src="https://img.shields.io/badge/lint-Biome-60a5fa?logo=biome&amp;logoColor=white&amp;style=flat-square" alt="Linted with Biome"></a>
  <a href="https://github.com/ggml-org/llama.cpp"><img src="https://img.shields.io/badge/llama.cpp-local%20models-0f172a?style=flat-square" alt="Built for llama.cpp"></a>
  <a href="#license"><img src="https://img.shields.io/badge/license-to%20be%20decided-lightgrey?style=flat-square" alt="License: to be decided"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#modules">Modules</a> ·
  <a href="#settings">Settings</a> ·
  <a href="#how-the-modules-work">How the modules work</a> ·
  <a href="docs/architecture.md">Architecture</a> ·
  <a href="docs/research.md">Research</a>
</p>

Lightweight, low-context extensions for running the [pi](https://github.com/badlogic/pi-mono) coding agent on small local models.

Most agent harnesses are built for frontier models with huge context windows. They spend thousands of tokens on system prompts and tool schemas before you type anything, then compact constantly. On a 9B model with a 32K window and a 12 GB GPU, that overhead costs both quality and speed.

pi-featherweight keeps pi's core stock and adds a package of extensions that shape every call to the model so it carries only what the current turn needs.

> [!NOTE]
> **Status:** early. Telemetry, the tool allowlist and catalog, Masking with idle tool Unloading, the Anchor with a plan tool, output caps, search-first reads, handoff compaction, the completion gate, and error hints with a loop guard are built so far. See [docs/architecture.md](docs/architecture.md) for the design and [docs/research.md](docs/research.md) for the evidence behind it.

## Principles

1. **Pay only for what this turn uses.** Tools, skills and MCP schemas stay out of context until the model asks for them.
2. **End every call with the task.** The task, plan and current step go last, where a small model's attention is most reliable.
3. **Never break the cached prefix.** Per-turn content goes at the tail, so llama.cpp reuses its KV cache and prompt processing stays near zero.
4. **Check with code, not with instructions.** Completion checks, linting and format constraints run in the harness.
5. **One module per behaviour, each with its own switch.** Every behaviour has its own settings and on/off switch, and is measured against a baseline. They ship as one extension.

## Modules

| Module | What it does | Context cost |
| --- | --- | --- |
| Context budget | Caps every prompt slot as a fraction of the window | None (hook) |
| Tail anchor | Restates the task and plan after the newest tool result once the context is 40% full, kept in place so it stays cached | At most 5% of the window |
| Output caps | Caps each tool result at 15% of the window and project instruction files at 3% | None (hook) |
| Observation masking | Once the context is half full, replaces old tool output with short pointers and drops old thinking, in one batch | None (hook) |
| Handoff compaction | Writes a structured handoff note at 75% of the window | Note capped at 10% |
| Built-in tools left alone | pi's read, edit and search tools are not changed; only which tools are offered, and what is sent to the model | None |
| Allowlist and tool catalog | One search tool over every MCP and community tool; nothing else is visible until used | About 100 tokens |
| Error hints and loop guard | Adds notes to pi's own tool errors, stops repeated calls | None (hook) |
| Completion gate | Runs the checks in the repo's AGENTS.md before "done" | Failures only |
| Telemetry | Logs tokens per slot, cache hits and speed per call | None (hook) |

Every number is a setting. Values that depend on the window are stored as fractions, and model-specific values (thinking, sampling) are keyed by model id and applied automatically when the model changes.

## Install

```sh
git clone https://github.com/Jarvl/pi-featherweight
cd pi-featherweight
npm install
pi install ./
```

pi-featherweight replaces pi's built-in `tool_search`, so turn the built-in one off to skip a warning at startup. Add this to `~/.pi/agent/settings.json` (or run `pi config` and turn off `tool-search` under Built-in):

```json
{ "extensions": ["-builtin:tool-search"] }
```

### Session stats

Run `/fw-stats` inside pi to see a summary of the current session: model calls, tokens per prompt slot (system, skills, memory, tools, turns, handoff, anchor), cache hit rate, prompt processing time, generation speed, tool usage, malformed tool calls by kind (a tool that does not exist, arguments the tool rejects), the declared tools with their schema sizes, catalog searches, masking batches, idle unloads, anchor size, capped outputs, and the 4-characters-per-token estimate against llama.cpp's real prompt count.

## Settings

All settings live in one file, `~/.pi/featherweight/settings.json`. Anything you leave out uses the default. A missing or invalid file falls back to defaults with a warning.

<details>
<summary><b>Full settings file with every default</b></summary>

```json
{
  "telemetry": {
    "enabled": true,
    "dir": "~/.pi/featherweight/telemetry",
    "retentionDays": 30
  },
  "tools": {
    "enabled": true,
    "allow": ["read", "bash", "edit", "write", "grep", "find", "ls", "tool_search", "plan"],
    "maxLoad": 3,
    "maxResults": 6,
    "minRelativeScore": 0.25,
    "idleTurns": 10,
    "moveHints": true
  },
  "masking": {
    "enabled": true,
    "trigger": "fill",
    "startFraction": 0.5,
    "targetFraction": 0.3,
    "minSavingFraction": 0.1,
    "stripThinking": true,
    "keepTurns": 10,
    "batchTurns": 5,
    "minChars": 300
  },
  "outputs": {
    "dir": "~/.pi/featherweight/outputs",
    "retentionDays": 30
  },
  "anchor": {
    "enabled": true,
    "minFill": 0.4,
    "refreshTurns": 8,
    "taskChars": 1500,
    "maxFraction": 0.05,
    "planTool": true
  },
  "caps": {
    "enabled": true,
    "toolOutputFraction": 0.15,
    "contextFilesFraction": 0.03
  },
  "handoff": {
    "enabled": true,
    "threshold": 0.75,
    "noteFraction": 0.1,
    "keptFraction": 0.1,
    "maxPerPrompt": 3
  },
  "gate": {
    "enabled": true,
    "maxRounds": 3,
    "timeout": 300,
    "outputFraction": 0.05,
    "planNudge": true,
    "baseline": true
  },
  "repair": {
    "enabled": true,
    "hints": true,
    "lengthRecovery": 2
  },
  "loopGuard": {
    "enabled": true,
    "stopAt": 8
  },
  "thinking": {
    "budget": 0,
    "field": "thinking_budget_tokens"
  },
  "models": {
    "qwen3.5-9b": { "contextWindow": 32768, "keepTurns": 10, "thinkingBudget": 4096 }
  }
}
```

</details>

Fractions are of the model's window: `models.<id>.contextWindow` if set, otherwise the window pi reports for the model, otherwise 32,768 tokens. Where text is not counted, it is estimated at 4 characters per token: characters round up to tokens and tokens round down to characters, so an estimated part never exceeds its budget. Telemetry records the window that was used, with `window_default` set when it was the 32,768 fallback.

## How the modules work

Each module reads its own block of the settings file. Expand one for the details.

<details>
<summary><b>Allowlist and tool catalog</b> &nbsp;<code>tools</code></summary>

`tools.allow` is the only set of tools the model sees at the start of a session. Every other tool, including tools from community packages and MCP servers, stays off until the model finds it with `tool_search`, which loads up to `maxLoad` matches whose score is at least `minRelativeScore` of the best match's. Weaker matches are listed but not loaded. A resumed session keeps the tools it had loaded, from packages and MCP servers alike; a new session starts from the allowlist only. A tool that a tool call turns on itself (pi-web-access's `web_enable` does this) stays on the same way. With `moveHints` on, tools outside the allowlist add nothing to the system prompt, even after `tool_search` loads them: their one-line snippet and usage notes come back in the `tool_search` result that loads them (a snippet that only repeats the description is left out). The system prompt text then stays the same for the whole session, and the notes are shown once instead of in every request. Whether this also saves prompt processing depends on the model's chat template: where the system prompt comes before the tool list, loading a tool no longer reprocesses the tool list. Qwen3.5's template puts the tool list first, so there a load reprocesses from the new tool onward either way. See [docs/mcp.md](docs/mcp.md) for MCP servers.

</details>

<details>
<summary><b>Observation masking and idle unloading</b> &nbsp;<code>masking</code></summary>

Observation masking hides tool output older than the last `keepTurns` turns behind a one-line placeholder, and with `stripThinking` drops the model's thinking from those turns, which is usually most of the history. Each batch makes llama.cpp reprocess most of the prompt, so with the default `trigger` of `"fill"` a batch starts only once the context passes `startFraction` of the window, and it masks enough old turns to bring the context down to about `targetFraction`. A session below half the window is never masked. When the last `keepTurns` turns hold most of the tokens, no batch can reach the target, so two rules stop a batch on every turn: batches are at least `batchTurns` turns apart, and a batch that would remove less than `minSavingFraction` of the window waits until more turns have aged. `"turns"` restores the older behaviour: a batch every `batchTurns` turns once more than `keepTurns` turns exist. The model's own tool calls stay whole, the full output is saved under `outputs.dir` for the model to read again if needed, and pi's session file keeps everything. On the same turn as a batch, tools that `tool_search` loaded and that have not been called for `idleTurns` turns are unloaded. Allowlisted tools never are.

</details>

<details>
<summary><b>Tail anchor and the plan tool</b> &nbsp;<code>anchor</code></summary>

The tail anchor is a short block that restates the latest request as you wrote it (up to `taskChars` characters; a long one keeps its start and end), the plan with each step's state, and any parts of files left unread. Once the context passes `minFill` of the window, it is appended to the newest tool result, and it stays there on later requests, so the prompt only grows at the end and llama.cpp keeps reusing its cache. (A block rebuilt at the very end of every request made the server reprocess the previous reply, thinking included, on every call.) A new anchor is added when its text changes, or after `refreshTurns` turns, so it stays near the end. Older copies go when masking hides their turn. The anchor is never saved to the session, and it is capped at `maxFraction` of the window. The plan comes from the `plan` tool, which the model calls with every step marked todo, doing or done. A plan identical to the last one is answered with a reminder to get on with the work, and a fourth plan call in a row with no other tool between is refused. Set `planTool` to false to drop the tool; the anchor then holds only the request and unread parts.

</details>

<details>
<summary><b>Output caps and search-first reads</b> &nbsp;<code>caps</code></summary>

Output caps keep any single tool result, MCP tools included, within `toolOutputFraction` of the window. A capped read, whole-file or not, starts with a warning naming the lines not shown, and points back to the file at the next offset. While part of a file is unread after a capped read, the tail anchor lists it (up to 3 files) until a later read reaches it or the model greps the file. Bash and PowerShell keep their last lines, with the note first. Other tools keep their first lines, and their full output is saved under `outputs.dir`. A result is left whole when the cut, with its note, would not make it shorter. Caps count real tokens with llama.cpp's `/tokenize` for the model in use, so output that is mostly digits or symbols is cut to the same token budget as prose. Output shorter in characters than the budget in tokens is never counted. If `/tokenize` fails, the caps fall back to 1 character per token, so a capped result is never longer in characters than its budget in tokens, and retry the server after 5 minutes. Project instruction files such as AGENTS.md share `contextFilesFraction` of the window, and a cut file ends with a pointer to the full file.

</details>

<details>
<summary><b>Handoff compaction</b> &nbsp;<code>handoff</code></summary>

Handoff compaction replaces pi's summary when the context passes `threshold` of the window. The old turns are replaced by a handoff note of at most `noteFraction` of the window. pi still keeps the full history in its session file. The harness writes the parts it knows for certain: the latest request as you wrote it, under a short clipped list of the earlier requests since the last handoff (and the task from the previous note), the plan from the `plan` tool, files read and changed, and the signatures of the catalog tools still loaded that the work has used (up to 8, most recent first; tools allowed by an `allow` pattern or since unloaded are left out). The model, with thinking off, writes the status and next step, the facts established, the changes made and the dead ends. Lines about writing the note are dropped, and when the work only read and searched, "Changes made" is set to none. The earlier requests share the task's 30% of the note's budget with the latest one, which keeps what it needs; the plan and the file lists are clipped first (to 20% and 8% of the note's budget, each saying so), so a long plan cannot squeeze out the model's parts. A plan is clipped by leaving out done steps (with a count) and then shortening step text; a step that is not done is never dropped, since the plan is read back from the note. A plan is clipped by leaving out done steps (with a count) and then shortening step text; a step that is not done is never dropped, since the plan is read back from the note. If the model fails, the note keeps the harness parts. Only the last assistant reply is kept after the note. Its tool results have not been read by the model yet, so they stay in context and the note says so; the note writer does not see them. They share `keptFraction` of the window: small results stay whole, and larger ones keep their start, with the full output saved under `outputs.dir`. This keeps the first request after a handoff small. After `maxPerPrompt` handoffs without a new prompt, the turn stops. `/compact` always writes a handoff note, and its instructions focus the note.

pi starts compaction when the context passes the window minus its `compaction.reserveTokens` setting (16,384 by default), which is exactly 75% at a 64K window. Earlier attempts are cancelled until `threshold` is reached. Smaller windows need no change. For a window above 64K, set `compaction.reserveTokens` in `~/.pi/agent/settings.json` to a quarter of the window, so pi asks at the right moment. A larger window with the default reserve would otherwise compact later than 75%. At session start featherweight warns when pi's settings would make the handoff land later than `threshold`, and names the setting and the value to use. No warning appears when `handoff.enabled` is false.

</details>

<details>
<summary><b>Saved outputs</b> &nbsp;<code>outputs</code></summary>

Saved outputs (what caps, masking, the handoff and the completion gate keep on disk) go under `outputs.dir`, one folder per session. Folders older than `outputs.retentionDays` are deleted at session start, whichever of those features are on. A settings file that still sets `masking.outputsDir` or `masking.retentionDays` keeps working.

</details>

<details>
<summary><b>Error hints</b> &nbsp;<code>repair</code></summary>

An `edit` or `write` runs exactly as pi runs it: featherweight does not change its arguments, undo it on disk, or add notes to its result. A failed `read` or `edit` returns pi's own error and nothing more. Pi's own errors where no tool ran get a note: for a name that matches no tool, such as `read_file`, the list of tools that are on (or, if the name is exactly a tool that is off, a note to find it with `tool_search`); it never suggests a tool the model did not name; for arguments the schema rejects, the tool's signature and an example.

When a reply is cut off at the output limit before it makes a tool call (usually a long stretch of thinking), pi would end the run with nothing done. Instead the model gets a short message to stop restating its reasoning and make its next tool call, up to `lengthRecovery` times per prompt (0 turns it off).

</details>

<details>
<summary><b>Loop guard</b> &nbsp;<code>loopGuard</code></summary>

The loop guard is a last resort against runaway loops. Repeated calls run normally and the model sees each real result, since a file or the system may have changed in between. Only when the same tool is called with the same arguments `stopAt` times in a row, with no other call in between, does the run stop with a warning. `plan` has its own guard.

</details>

<details>
<summary><b>Completion gate</b> &nbsp;<code>gate</code></summary>

The completion gate runs the checks a repo's AGENTS.md lists when the model gives its final answer, if files changed since the prompt began or since the last check. Changes are seen through successful `edit` and `write` calls and, in a git repo, through `git status` and `git diff`, so changes made with `bash` count too. Checks run in the same shell as pi's `bash` tool, in the order listed, with `CI=1` so test runners run once, and stop at the first failure. The failure goes back to the model as a message with the command, its exit code and the end of its output (at most `outputFraction` of the window; longer output is saved under `outputs.dir`). Each check times out after `timeout` seconds. The message asks the model to fix the cause only within what your request allows, and to say so instead if a fix would go against the request or the failure is unrelated. After `maxRounds` failures in one prompt, the gate stops and warns you. Escape stops a running check. A check that cannot start (its program or shell is missing) goes back to the model too, with the error, so it can set the check up; it counts against `maxRounds` and is never treated as a failure that was already there. If it still cannot start at the limit, the gate warns you and the prompt ends; the gate stays on for later prompts. If the model answers again without changing anything, the gate warns you instead of running the same checks. If the model made a plan during the prompt and stops with steps not done, it is reminded once first. The status line shows the checks the gate found.

Many repos have tests that already fail before any change (a missing service, an old dependency). So that the model is not sent after those, the gate runs the checks once just before the model's first `edit` or `write` in a prompt, on the unchanged files, and remembers which tests, type errors and lint findings failed. It reads their names from the output of pytest, unittest and Django, TAP and `node --test` (both reporters), vitest and jest, Go, cargo, `tsc`, and `file:line: message` tools such as mypy and ruff, ignoring line numbers and timings. At the end, a check whose failures were all there before counts as passing (the gate tells you), and when there are new ones, the message lists only those and tells the model to ignore the rest. When the names can't be read, a failure counts as an old one only if both runs print a failure count (such as `ℹ fail 2` or `3 failed`) and it did not grow; otherwise it goes back to the model. The baseline is skipped when the files are as the last check run left them, so it usually costs one extra check run per prompt that edits. Set `baseline` to false to send back every failure.

The gate takes its checks only from the AGENTS.md at the root of the folder pi runs in; it doesn't guess them from the repo's other files. Add a block, and the commands run in the order listed:

```markdown
completion-checks:
- npm run lint
- npm test -- --run
```

With no block, or `completion-checks: none`, the gate doesn't run in that repo.

</details>

<details>
<summary><b>Thinking budget</b> &nbsp;<code>thinking</code></summary>

A small model can think for tens of thousands of tokens in one reply and run out of output room before it calls a tool. A `budget` above 0 adds a per-reply cap on thinking tokens to every request, in the request field named by `field`; `models.<id>.thinkingBudget` overrides it per model. The server must support the field; a server that does not know it ignores it. Recent llama-server builds read `thinking_budget_tokens`, but some builds then leak the cut-off reasoning into the reply ([llama.cpp issue 28182](https://github.com/ggml-org/llama.cpp/issues/28182)), so try it on your server before turning it on. Off by default.

</details>

<details>
<summary><b>Telemetry</b> &nbsp;<code>telemetry</code></summary>

Telemetry is written locally as one JSON line per model call, tool call or session event, in daily files under `~/.pi/featherweight/telemetry/`. Files older than `retentionDays` are deleted at session start. Nothing leaves your machine. The system, skills (the skill index), memory (project memory, from AGENTS.md) and tools slots are counted exactly with llama.cpp's `/tokenize` each time they change; the handoff slot (the Handoff note), turns and anchor split the rest of the reported prompt tokens by their share of characters. A tool call that pi rejects, because the tool does not exist or the arguments do not fit its schema, is logged with `malformed` set to `unknown_tool` or `bad_arguments`; an ordinary tool failure is not.

</details>

## Measuring

`scripts/eval-reads.mjs` asks questions about facts in three large generated files (early, middle and late in the file), several times each through `pi --mode json`, and reports how often the answer is right, the prompt tokens used, and how often the model searched. Copy it outside the repo, then run it once per branch with a different `--label`; the summary compares every label in the results file.

`bench/run.ts` runs 11 coding tasks on each model in `bench/models.json`, both with plain pi and with featherweight, and reports pass rates, tokens, cache hits and speed (prompt and generation tokens per second, measured the same way for every model). `bench/swe.ts` does the same on SWE-bench Verified Mini, with pi running inside each task's Docker image and the official grader scoring the patches. Every result line records the featherweight settings that run used (or that featherweight was not loaded, for plain pi), since the settings file is not versioned. See [bench/README.md](bench/README.md).

## Development

```sh
npm run typecheck
npm run lint
npm test
```

## Reference setup

Designed and measured on an RTX 4070 Ti (12 GB) running Qwen3.5-9B through a llama.cpp router, but nothing is specific to that setup.

## License

To be decided.
