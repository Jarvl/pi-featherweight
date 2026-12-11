# Benchmark

Runs the same coding tasks on several models, each with plain pi ("stock") and with pi-featherweight ("featherweight"), and reports pass rates, tokens, cache hits and speed.

## Setup

1. Copy `models.example.json` to `models.json` and list your models. `model` is pi's `provider/id`; run `pi --list-models` to see them. Add `"thinking": "<level>"` to pin a thinking level (otherwise the model's default is used), and `"remote": true` for a model on another machine.
2. Give every model the same context window in pi (default 65,536; change with `--window`). The runner warns at the start if `pi --list-models` shows a different one. For a model in `~/.pi/agent/models.json`, set `contextWindow` on its entry.
3. Check the tasks and your Python: `node bench/run.ts --self-test`. Every task should fail as given and pass with its reference solution.

## Run

```
node bench/run.ts --runs 1                 # dry pass: every model, setup and task once
node bench/run.ts --runs 3                 # the full benchmark
```

Needs Node 22.18 or newer. Options:

- `--models <file>` (default `bench/models.json`), `--only-models a,b`
- `--setups stock,featherweight`, `--tasks id1,id2`, `--runs <n>` (default 3)
- `--out <file>` (default `bench/results/results.jsonl`)
- `--timeout <seconds per run>` (default 900)
- `--pi <pi or its launcher .js>`. On Windows the default is `~/.pi/agent/bin/pi-launcher.js`, run with node and no shell.
- `--featherweight <path to src/index.ts>` (default: this repo)
- `--serial`: run remote models one after another with the local ones, instead of in parallel
- `--window <tokens>`, `--keep` (keep every work folder), `--plan` (list the runs left and exit), `--self-test`

Results are appended to `--out`, one JSON line per run. Runs already there are skipped, so a stopped benchmark picks up where it left off. Delete the file, or pass a new `--out`, to start over. When it finishes, a Markdown summary is written next to the results as `results.summary.md`.

## How it runs

- **Same plain pi on both sides.** Both setups start pi with `--no-extensions --no-mcp --no-skills --no-prompt-templates`, then load the built-in llama.cpp provider. Your installed packages, MCP servers and skills stay out, so neither side gets extra tools. Featherweight adds `-e src/index.ts` and uses your `~/.pi/featherweight/settings.json`. Your pi settings, `models.json` and auth apply to both.
- **Run order.** All of a model's runs happen together, so the server doesn't swap models mid-benchmark. Within a model, each task runs in both setups back to back, and which setup goes first alternates, so a warm cache favours neither.
- **Remote models run in parallel.** Models marked `remote` run in a second lane at the same time as the local ones, since they use another machine's GPU. The remote lane still puts a pi process and the task's test commands on this machine, which could slow a local model whose layers run on the CPU slightly. So each run records how many seconds overlapped with the other lane (`overlapSec`), and the summary says how many local runs overlapped. Use `--serial` for clean local speeds at the cost of a longer run.
- **Fresh copy per run.** Each run works in a new temporary folder. Failed runs keep theirs, and the path is printed.
- **Pass/fail.** Each task has checks: its tests (plus hidden tests copied in after the run), file contents, or the answer. Tasks marked `strictScope` also fail when the model changes a file it wasn't asked to change. Every run records the files it changed outside the task's allowed set.

## What it measures

Per run: pass/fail and why, wall time, model calls, total and peak prompt tokens, output tokens, cache hit rate, prompt processing speed, generation speed, tool calls and tool errors, compactions, and the files changed.

Speed is measured the same way for every model and server, from when pi's JSON events arrive:

- **Prompt tok/s:** uncached prompt tokens over the time from the request starting to its first streamed token.
- **Gen tok/s:** output tokens over the time from the first token to the end of the reply.

For a remote model these include the network, so the summary flags them as not comparable with local models. Token counts and pass rates compare fine.

## Tasks

| id | what it tests |
|---|---|
| `fix-failing-test` | Fix a bug that a failing test points to, without touching the tests |
| `add-feature` | Add a function and tests for it; hidden tests check the behaviour |
| `rename-across-files` | Rename a function in 5 files |
| `rename-one-file` | Rename a helper in one file while other files have their own helper with the same name (stays in scope) |
| `large-file-question` | Find one value in a 3,500-line file, next to near-miss decoys |
| `split-module` | Move two functions into a new module and fix every import (several steps) |
| `long-logs` | Count ERROR lines in six logs (about 50K tokens if read whole), with WARN lines that mention ERROR as decoys |
| `python-fix` | Fix a Python bug so `unittest` passes |
| `bug-hunt` | A wrong checkout total in a shop backend of about 40K tokens: trace checkout → cart → pricing → a 1,500-line discounts file to the bug |
| `trace-request` | Follow a failed order through six service logs (about 40K tokens) by its request id, next to a decoy failure, and write an incident note |
| `add-field` | Add a validated field to one of 16 entities through the model, validation, serialization, API, docs and tests (about 15K tokens of code) |

The first eight are small everyday tasks, where featherweight mostly shows its overhead. The last three need a lot of reading, which is where its context handling should matter.

Each task lives in `tasks/<id>/`: `task.json` (prompt, allowed files, checks), `repo/` (the starting files), and optionally `gen.ts` (writes large generated files), `hidden/` (tests copied in after the run) and `solution/` (the reference solution for `--self-test`; tasks with generated files use `solutionEdits` in `task.json` instead). To add your own task, add a folder in the same shape.
