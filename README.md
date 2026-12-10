# pi-featherweight

Lightweight, low-context extensions for running the [pi](https://github.com/badlogic/pi-mono) coding agent on small local models.

Most agent harnesses are built for frontier models with huge context windows. They spend thousands of tokens on system prompts and tool schemas before you type anything, then compact constantly. On a 9B model with a 32K window and a 12 GB GPU, that overhead costs both quality and speed.

pi-featherweight keeps pi's core stock and adds a package of extensions that shape every call to the model so it carries only what the current turn needs.

> **Status:** early. Only the telemetry module is built so far. See [docs/architecture.md](docs/architecture.md) for the design and [docs/research.md](docs/research.md) for the evidence behind it.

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
| Allowlist and tool catalog | One search tool over every MCP and community tool; nothing else is visible until used | About 200 tokens |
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

Run `/fw-stats` inside pi to see a summary of the current session: model calls, tokens per prompt slot (system, tools, turns), cache hit rate, prompt processing time, generation speed and tool usage.

## Settings

All settings live in one file, `~/.pi/featherweight/settings.json`. Anything you leave out uses the default. A missing or invalid file falls back to defaults with a warning.

```json
{
  "telemetry": {
    "enabled": true,
    "dir": "~/.pi/featherweight/telemetry",
    "retentionDays": 30
  },
  "models": {
    "qwen3.5-9b": { "contextWindow": 32768 }
  }
}
```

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
