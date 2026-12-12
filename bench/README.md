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

## SWE-bench

`bench/swe.ts` runs [SWE-bench Verified Mini](https://github.com/mariushobbhahn/SWEBench-verified-mini): 50 real GitHub issues from django and sphinx, chosen to track the full 500-task Verified set. Each run starts the task's official Docker image, runs pi inside it (stock or featherweight, with the same flags as above), and saves everything pi changed as a patch. The official SWE-bench grader (swebench 5.0.2) then applies each patch to a fresh copy of the image and runs the task's hidden tests: a run passes when the grader marks it resolved.

It needs Linux with Docker; on Windows, run it in WSL with Docker Desktop's WSL integration on, plus Node 22.19+, git, curl, xz-utils and python3-venv in WSL. The images take about 5 GB for all 50 tasks.

```sh
node bench/swe.ts fetch                        # task files, and pulls the images of the first --limit (20) tasks
node bench/swe.ts setup --agent-dir /mnt/c/Users/<you>/.pi/agent
export LLAMA_API_KEY=...  STUDIO_API_KEY=...   # whatever your models.json reads
node bench/swe.ts check                        # each model answers from inside a task container
node bench/swe.ts run --limit 20               # 3 models x 2 setups x 20 tasks x 3 runs; resumable
node bench/swe.ts grade                        # official grader, then bench/results/swe/summary.md
node bench/swe.ts run --limit 50               # later: adds the other 30 tasks
```

- **setup** builds `bench/swe/data/bundle`, mounted read-only into every container: Linux Node (the version running the script), pi (`--pi-version`, default 1.9.1), this checkout's featherweight, and your pi `models.json`, `models-store.json` and `settings.json` (installed packages left out) and featherweight settings. URLs on 127.0.0.1, localhost or 0.0.0.0 in those files are pointed at `host.docker.internal`, since inside a container they would mean the container. It also bundles ripgrep 14.1.1 and fd 10.2.0, which pi's grep and find tools would otherwise download into every fresh container. Run setup again after pulling changes to featherweight. It also makes a Python venv with the grader. No `auth.json` is copied: API keys are passed into the container from your shell by name (`docker exec -e NAME`), for `LLAMA_API_KEY` and every `$NAME` or `${NAME}` your models.json uses, so they never touch disk or a command line.
- **No internet in the task containers.** They run on an internal Docker network (`fw-swe-net`) with no route out, so the model can't `pip download` a newer release or fetch the upstream fix. A gateway container (`fw-swe-gw`), on that network and the normal one, forwards one port to each model server: the llama.cpp router (`--llama-url` at setup, default `http://host.docker.internal:9931`) and each provider `baseUrl` in models.json, which setup rewrites to the gateway. `check` shows that pypi, GitHub, example.com, raw IPs and `pip download` are unreachable and the gateway is not, and `run` does the same check in a throwaway container before it starts, stopping if anything leaks. An https model server can't go through the gateway (its certificate won't match), so setup warns about one.
- Before pi starts, the repository's git history is replaced with a single commit of the base state (the images hold the later history, fixes included).
- Tasks run in a fixed order where django and sphinx take turns, so the first 20 are 10 of each. `--tasks id,id` picks tasks.
- Options as for `run.ts`: `--models`, `--only-models`, `--setups`, `--runs` (3), `--timeout` (1200 s per run; the patch so far is still graded), `--window`, `--serial`, `--remote-lanes N` (runs of remote models go N at a time, in parallel with local ones; default 1; the summary notes it, since each remote request then shares its server), `--plan`, `--keep` (keeps containers), `--out` (`bench/results/swe`). `grade` takes `--workers` (2) and `--python`.
- Results: `results.jsonl` (one line per run, the same measures as above plus patch size, any test files touched, and how the model's last reply ended), `streams/<model>__<setup>__run<n>/<task>/` (the run's pi events without the repeated streaming updates, pi's stderr, the patch, and for featherweight its telemetry and saved outputs), `preds/` (one predictions file per model, setup and run, in the grader's format), `grader/` (the grader's logs and reports) and `summary.md`.

### Stopping and starting

`bench/swe-bg.sh` runs the benchmark in its own process group and grades it when the runs are done, so it can be stopped at any point and started again: runs already in `results.jsonl` are skipped, and the run that was going when it stopped starts over.

```sh
bench/swe-bg.sh start --only-models qwen4,ornith --limit 20 --runs 1 --remote-lanes 2   # detached
bench/swe-bg.sh status    # running or not, runs done, the log's last lines
bench/swe-bg.sh stop      # ends the run (or grading) and removes its fw-swe-* and grader containers
```

`run` instead of `start` does the same in the foreground. Logs are in `bench/results/swe-bg/` (`run.log`, `grade.log`). Keys come from the environment, as for `swe.ts`.

On Windows, `bench/windows/` has double-click versions: **Start benchmark.cmd** starts Docker Desktop if Docker isn't reachable from WSL, then starts the run hidden and detached (through WMI, so closing the window or the app that started it doesn't stop it); **Stop benchmark.cmd** and **Benchmark status.cmd** do the rest. They read `LLAMA_API_KEY` and `STUDIO_API_KEY` from your Windows user environment variables and hand them to WSL by name (`WSLENV`), never on a command line or in a file. Settings, as user environment variables or parameters of the `.ps1` scripts: `FW_SWE_WSL_REPO` (`-Repo`, the clone inside WSL, default `~/pi-featherweight`), `FW_SWE_DISTRO` (`-Distro`, default WSL distro) and `FW_SWE_RUN_ARGS` (`-RunArgs`, default `--only-models qwen4,ornith --limit 20 --runs 1 --remote-lanes 2`). The launcher's own log is `%TEMP%\fw-swe-launch.log`.
