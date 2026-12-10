# pi-featherweight

Lightweight, low-context extensions for running the [pi](https://github.com/badlogic/pi-mono) coding agent on small local models.

Most agent harnesses are built for frontier models with huge context windows. They spend thousands of tokens on system prompts and tool schemas before you type anything, then compact constantly. On a 9B model with a 32K window and a 12 GB GPU, that overhead costs both quality and speed.

pi-featherweight keeps pi's core stock and adds a package of extensions that shape every call to the model so it carries only what the current turn needs.

> **Status:** early. Telemetry, the tool allowlist and catalog, and observation masking with idle tool unloading are built so far. See [docs/architecture.md](docs/architecture.md) for the design and [docs/research.md](docs/research.md) for the evidence behind it.

## Principles

1. **Pay only for what this turn uses.** Tools, skills and MCP schemas stay out of context until the model asks for them.
2. **End every call with the task.** The task, plan and current step go last, where a small model's attention is most reliable.
3. **Never break the cached prefix.** Per-turn content goes at the tail, so llama.cpp reuses its KV cache and prompt processing stays near zero.
4. **Check with code, not with instructions.** Completion checks, linting and format constraints run in the harness.
5. **Everything is a module you can swap.** Each behaviour is its own extension with its own settings, measured against a baseline.

## Modules

| Module | What it does | Context cost |
| --- | --- | --- |
| Context budget | Caps every prompt slot as a fraction of the window | None (hook) |
| Tail anchor | Rebuilds the task, plan and current step at the end of every call | About 1.5K at 32K |
| Observation masking | Replaces old tool output with short pointers, in batches | None (hook) |
| Handoff compaction | Writes a structured handoff note at 75% of the window | Note capped at 10% |
| Lean tool interface | Bounded reads, file-list search, lint on edit | Smaller than pi's defaults |
| Allowlist and tool catalog | One search tool over every MCP and community tool; nothing else is visible until used | About 100 tokens |
| Repair and loop guard | Fixes malformed tool calls, stops repeated ones | None (hook) |
| Completion gate | Runs the repo's typecheck, lint and tests before "done" | Failures only |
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

Run `/fw-stats` inside pi to see a summary of the current session: model calls, tokens per prompt slot (system, tools, turns), cache hit rate, prompt processing time, generation speed, tool usage, the declared tools with their schema sizes, catalog searches, masking batches and idle unloads.

## Settings

All settings live in one file, `~/.pi/featherweight/settings.json`. Anything you leave out uses the default. A missing or invalid file falls back to defaults with a warning.

```json
{
  "telemetry": {
    "enabled": true,
    "dir": "~/.pi/featherweight/telemetry",
    "retentionDays": 30
  },
  "tools": {
    "enabled": true,
    "allow": ["read", "bash", "edit", "write", "grep", "find", "ls", "tool_search"],
    "maxLoad": 3,
    "maxResults": 6,
    "minRelativeScore": 0.25,
    "idleTurns": 10
  },
  "masking": {
    "enabled": true,
    "keepTurns": 10,
    "batchTurns": 5,
    "minChars": 300,
    "outputsDir": "~/.pi/featherweight/outputs",
    "retentionDays": 30
  },
  "models": {
    "qwen3.5-9b": { "contextWindow": 32768, "keepTurns": 10 }
  }
}
```

`tools.allow` is the only set of tools the model sees at the start of a session. Every other tool, including tools from community packages and MCP servers, stays off until the model finds it with `tool_search`, which loads up to `maxLoad` matches whose score is at least `minRelativeScore` of the best match's. Weaker matches are listed but not loaded. See [docs/mcp.md](docs/mcp.md) for MCP servers.

Observation masking hides tool output older than the last `keepTurns` turns behind a one-line placeholder, `batchTurns` turns at a time so the prompt is rebuilt once per batch. The model's own tool calls stay whole, the full output is saved under `outputsDir` for the model to read again if needed, and pi's session file keeps everything. On the same turn as a batch, tools that `tool_search` loaded and that have not been called for `idleTurns` turns are unloaded. Allowlisted tools never are.

Telemetry is written locally as one JSON line per model call, tool call or session event, in daily files under `~/.pi/featherweight/telemetry/`. Files older than `retentionDays` are deleted at session start. Nothing leaves your machine.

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
