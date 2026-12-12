#!/usr/bin/env bash
# Runs the SWE-bench benchmark in the background so it can be stopped and started again.
#
#   bench/swe-bg.sh run [swe.ts run options]   run, then grade; stays in the foreground
#   bench/swe-bg.sh start [options]            the same, detached (logs only)
#   bench/swe-bg.sh stop                       stops the run and the grader, removes their containers
#   bench/swe-bg.sh status                     says whether it is running and how far it got
#
# A stopped run picks up where it left off: swe.ts skips runs already in results.jsonl, and
# the run that was going when it stopped starts over. Logs and state are in bench/results/swe-bg/.
# API keys come from the environment (as for swe.ts) and are never written anywhere.
set -u
cd "$(dirname "$0")/.." || exit 1
STATE=bench/results/swe-bg
PIDFILE=$STATE/pid
mkdir -p "$STATE"
# Started from Windows through `bash -lc`, nvm's node may not be on PATH yet.
if ! command -v node >/dev/null && [ -s "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh" >/dev/null; fi

running() {
	[ -f "$PIDFILE" ] || return 1
	local pid
	pid=$(cat "$PIDFILE")
	[ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}

cleanup_containers() {
	local ids
	ids=$(docker ps -aq --filter name=fw-swe- --filter name=sweb.eval 2>/dev/null)
	if [ -n "$ids" ]; then
		echo "Removing $(echo "$ids" | wc -l) leftover containers."
		echo "$ids" | xargs docker rm -f >/dev/null 2>&1
	fi
}

case "${1:-}" in
run | start)
	mode=$1
	shift
	if running; then
		echo "The benchmark is already running (process group $(cat "$PIDFILE")). Stop it first: bench/swe-bg.sh stop"
		exit 1
	fi
	args=$(printf ' %q' "$@")
	# Grade the same results folder the run writes to.
	out=bench/results/swe grade_args=""
	prev=""
	for a in "$@"; do
		[ "$prev" = --out ] && out=$a && grade_args=" --out $(printf '%q' "$a")"
		prev=$a
	done
	echo "$(date '+%F %T') start:$args" >>"$STATE/run.log"
	# Its own process group, so stop can end swe.ts, pi's docker execs and the grader together.
	setsid bash -c "node bench/swe.ts run$args >>'$STATE/run.log' 2>&1 && echo \"\$(date '+%F %T') run finished, grading\" >>'$STATE/run.log' && node bench/swe.ts grade --workers 2$grade_args >>'$STATE/grade.log' 2>&1 && echo \"\$(date '+%F %T') graded: $out/summary.md\" >>'$STATE/run.log'" </dev/null >/dev/null 2>&1 &
	echo $! >"$PIDFILE"
	echo "Started (process group $!). Log: $STATE/run.log"
	if [ "$mode" = run ]; then
		# Stay in the foreground (so a launcher that waits on us, like wsl.exe, keeps it alive).
		wait $!
		code=$?
		rm -f "$PIDFILE"
		exit $code
	fi
	;;
stop)
	if running; then
		pgid=$(cat "$PIDFILE")
		echo "Stopping process group $pgid..."
		kill -TERM -- "-$pgid" 2>/dev/null
		for _ in $(seq 20); do
			kill -0 -- "-$pgid" 2>/dev/null || break
			sleep 1
		done
		kill -KILL -- "-$pgid" 2>/dev/null
		echo "$(date '+%F %T') stopped" >>"$STATE/run.log"
	else
		echo "The benchmark is not running."
	fi
	rm -f "$PIDFILE"
	cleanup_containers
	;;
status)
	if running; then echo "Running (process group $(cat "$PIDFILE"))."; else echo "Not running."; fi
	if [ -f bench/results/swe/results.jsonl ]; then
		echo "$(grep -c . bench/results/swe/results.jsonl) runs done."
	fi
	[ -f "$STATE/run.log" ] && tail -n 3 "$STATE/run.log"
	running
	;;
*)
	sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'
	exit 2
	;;
esac
