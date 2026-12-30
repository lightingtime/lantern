#!/bin/bash
# Exercises guard.sh, release.sh and turn.sh for real, with stand-in
# Runner.Worker processes, stand-in readings of the Mac's load, heat and
# keyboard, and a throwaway state directory: nothing here touches the Mac's
# live queue. Runs on macOS (bash 3.2) and Linux.
#   bash scripts/mac-runner/test-guard.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/guard-test.XXXXXX")
trap 'pkill -f "$T/" 2>/dev/null; rm -rf "$T"' EXIT
mkdir "$T/fake"
quiet() { echo 8 >"$T/fake/ncpu"; echo 0 >"$T/fake/load"; echo 99999 >"$T/fake/idle"; rm -f "$T/fake/hot"; }
quiet
place() { # the scripts as setup.sh installs them, pointed at the throwaway state
  sed -e "s|^STATE=[^ ]*|STATE=$T/state|" -e "s|^LOCK=[^ ]*|LOCK=$T/lock|" -e "s|^CAP_FILE=.*|CAP_FILE=$T/slots|" \
    -e "s|^VM_CAP_FILE=.*|VM_CAP_FILE=$T/vms|" -e "s|^VM_COOLDOWN_FILE=.*|VM_COOLDOWN_FILE=$T/vm-cooldown|" \
    -e "s|^VM_BOOT_LOCK=.*|VM_BOOT_LOCK=$T/vm-boot.lock|" -e "s|^PMSET=.*|PMSET=false|" \
    -e "s|^FAKE=[^ ]*|FAKE=$T/fake|" -e "s|^BUSY_WAIT=[0-9]*|BUSY_WAIT=6|" "$@"
}
for repo in r1 r2; do
  for lane in build window; do
    place -e "s|__REPO__|test/$repo|" -e "s|__REPO_ID__||" -e "s|__LANE__|$lane|" "$HERE/guard.sh" >"$T/guard-$repo-$lane.sh"
  done
done
place "$HERE/release.sh" >"$T/release.sh"
place "$HERE/turn.sh" >"$T/mac-ci-turn" # the guards know a live turn by this name
echo 2 >"$T/slots"
# A stand-in worker: runs the guard, "works" for $2 seconds, runs release.
cat >"$T/Runner.Worker" <<W
#!/bin/bash
# usage: Runner.Worker name seconds build|window [r1|r2] [job id]
repo=\${4:-r1}
export GITHUB_REPOSITORY=test/\$repo GITHUB_EVENT_NAME=push RUNNER_NAME=\$1 GITHUB_RUN_ID=\$1 GITHUB_JOB=\${5:-job}
export GITHUB_ENV=$T/\$1.env; : >"\$GITHUB_ENV"
# Started exactly as the runner starts a hook.
/bin/bash --noprofile --norc -e -o pipefail "$T/guard-\$repo-\$3.sh" >"$T/\$1.log" 2>&1 || { echo refused >"$T/\$1.end"; exit 1; }
date +%s >"$T/\$1.start"
sleep "\$2"
date +%s >"$T/\$1.end"
/bin/bash --noprofile --norc -e -o pipefail "$T/release.sh"
W
worker() { bash "$T/Runner.Worker" "$@" >/dev/null 2>&1 & } # detached from our output: a killed worker's sleep lives on
fail=0
ok() { echo "  ok    $1"; }
bad() { echo "  FAIL  $1"; fail=1; }
t() { cat "$T/$1" 2>/dev/null || echo 0; }
ran() { [ "$(t "$1.start")" != 0 ]; }
overlap() { ran "$1" && ran "$2" && [ "$(t "$1.start")" -lt "$(t "$2.end")" ] && [ "$(t "$2.start")" -lt "$(t "$1.end")" ]; }
after() { ran "$1" && ran "$2" && [ "$(t "$1.start")" -ge "$(t "$2.end")" ]; } # $1 started once $2 had ended
clean() { wait; rm -rf "$T/state" "$T/lock" "$T/vm-boot.lock" "$T"/*.log "$T"/*.start "$T"/*.end "$T"/*.env; quiet; }

echo "1. build lane: two at once, a third waits for a place"
worker a 6 build r1; worker b 6 build r2; sleep 1; worker c 1 build r1; wait
overlap a b && ok "a and b overlapped" || bad "a and b did not overlap"
first=$(t a.end); [ "$(t b.end)" -lt "$first" ] && first=$(t b.end)
ran c && [ "$(t c.start)" -ge "$first" ] && ok "c started only when a place was free" || bad "c started with both places taken"
grep -q "CARGO_BUILD_JOBS=4" "$T/a.env" && grep -q "MAPLE_MAC_LANE=build" "$T/a.env" && ok "job is told to compile on half the cores (4 of 8)" || bad "no core limit in the job's environment: $(tr '\n' ' ' <"$T/a.env")"
clean

echo "2. window lane: one at a time, beside one build; never three jobs"
worker w1 6 window r1; sleep 1; worker b1 6 build r1; sleep 1; worker w2 2 window r2; worker b2 2 build r2; wait
overlap w1 b1 && ok "a window job and a build of the same repository ran together" || bad "window and build did not overlap"
after w2 w1 && ok "the second window job waited for the first" || bad "two window jobs ran together"
first=$(t w1.end); [ "$(t b1.end)" -lt "$first" ] && first=$(t b1.end)
ran b2 && [ "$(t b2.start)" -ge "$first" ] && ok "a third job waited for a place" || bad "three jobs ran at once"
grep -q "waiting .* for the window lane. Running now: w1 test/r1 run w1 \[window" "$T/w2.log" && ok "log says what w2 waited for and who was running" || bad "log does not explain the wait: $(tr '\n' ' ' <"$T/w2.log")"
clean

echo "3. a waiting window job is not shut out by builds that keep coming"
worker a 5 build r1; worker b 9 build r2; sleep 1; worker x 3 window r1; sleep 1; worker c 1 build r1; wait
after x a && [ "$(t x.start)" -lt "$(t b.end)" ] && ok "window x took the first free place" || bad "x did not start when a place came free"
ran c && [ "$(t c.start)" -ge "$(t x.start)" ] && ok "build c, queued later, did not jump ahead of x" || bad "c took the place x was waiting for"
clean

echo "4. repositories take turns within a lane"
worker w0 4 window r1; sleep 1; worker w1 2 window r1; sleep 1; worker w2 2 window r2; wait
after w2 w0 && after w1 w2 && ok "r2 went before r1's second job: r1 had just been served" || bad "r1 ran twice in a row while r2 waited (w1 $(t w1.start), w2 $(t w2.start))"
clean
# As in section 13: above, a free place with r2 still waiting lasts only until
# w2's next poll. A stand-in marker holds it, once r1 has just been served.
worker w0 1 window r1; wait
echo test_r2 >"$T/state/want.window.u1"
worker w1 1 window r1; sleep 4
[ ! -e "$T/w1.start" ] && grep -q "another repository's turn in the window lane" "$T/w1.log" && ok "log says it is another repository's turn" || bad "w1's log does not say whose turn it was: $(tr '\n' ' ' <"$T/w1.log")"
rm -f "$T/state/want.window.u1"; wait
ran w1 && ok "and runs once that job is no longer waiting" || bad "w1 never ran"
clean

echo "5. a place whose job died is cleared and the next job runs within a minute"
worker dead 300 window r1; sleep 2
dead_pid=$(pgrep -f "$T/Runner.Worker dead" | head -1); left=$(pgrep -P "$dead_pid")
pkill -KILL -f "$T/Runner.Worker dead" # the worker dies; release.sh never runs
[ -n "$left" ] && kill $left # its sleep lives on otherwise
s=$(date +%s); worker next 1 window r2; wait
took=$(($(t next.start) - s))
ran next && [ "$took" -lt 60 ] && ok "next job started after ${took}s" || bad "next job did not start within 60s"
grep -q "gone without giving its place back" "$T/next.log" && ok "log says the leftover was cleared" || bad "no log line about the leftover"
clean

echo "6. a job cancelled while waiting leaves at once and takes nothing"
worker a 8 window r1; sleep 1; worker w 1 window r2; sleep 2
g=$(pgrep -f "$T/guard-r2-window.sh" | tail -1); s=$(date +%s); kill -TERM "$g"
for i in 1 2 3 4 5 6 7 8 9 10; do [ -e "$T/w.end" ] && break; sleep 0.5; done
[ "$(cat "$T/w.end" 2>/dev/null)" = refused ] && [ $(($(date +%s) - s)) -le 5 ] && ok "waiting guard left within 5s" || bad "waiting guard did not leave"
[ "$(ls "$T/state" | grep -c '^want')" = 0 ] && ok "its queue marker is gone" || bad "queue marker left behind: $(ls "$T/state" | tr '\n' ' ')"
clean

echo "7. places left by the guards before this one are honoured"
mkdir "$T/lock"; echo "old run" >"$T/lock/owner"; echo 999999 >"$T/lock/pid"
s=$(date +%s); worker n 1 build r1; wait
ran n && [ $(($(t n.start) - s)) -lt 10 ] && ok "the first guard's lock with a dead pid is cleared" || bad "old lock with a dead pid blocked the job"
clean
mkdir "$T/lock"; echo "older run" >"$T/lock/owner" # no pid file: what the first guard wrote
worker p 1 build r1; sleep 5
[ ! -e "$T/p.end" ] && grep -q "the whole Mac.*older run" "$T/p.log" && ok "a job waits for a lock with no pid instead of failing" || bad "job did not wait: $(cat "$T/p.end" "$T/p.log" 2>/dev/null | tr '\n' ' ')"
rm -rf "$T/lock"; wait
ran p && ok "and runs once that lock is released" || bad "job never ran after the lock was released"
clean
mkdir -p "$T/state/hold.u1"; echo exclusive >"$T/state/hold.u1/mode"; echo "job from before" >"$T/state/hold.u1/owner"
worker q 1 build r1; sleep 4
[ ! -e "$T/q.start" ] && ok "a build waits for an 'exclusive' place of the second guard" || bad "build ran beside an exclusive place"
rm -rf "$T/state/hold.u1"; wait; ran q && ok "and runs when it is given back" || bad "never ran"
clean

echo "8. maple at the keyboard: a quiet Mac still runs two; a third of the cores busy is one at a time, lanes in turn"
echo 10 >"$T/fake/idle"
worker a 4 window r1; sleep 1; worker b 2 build r1; wait
overlap a b && ok "a build ran beside a window job while maple was typing on a quiet Mac" || bad "maple typing alone held the build job back"
clean
echo 10 >"$T/fake/idle"; echo 3 >"$T/fake/load"
worker a 4 build r1; sleep 1; worker b 3 build r2; sleep 1; worker x 3 window r1; wait
after b a || after x a && ok "nothing ran beside a" || bad "a second job ran while maple was using the Mac"
! overlap b x && ok "b and x did not overlap either" || bad "b and x overlapped"
after x a && [ "$(t x.start)" -le "$(t b.start)" ] && ok "after a build, the window job went next" || bad "the build lane went twice in a row (b $(t b.start), x $(t x.start))"
grep -q "load 3 on 8 cores, maple is using the Mac" "$T/b.log" && ok "log gives the reason" || bad "log does not say why: $(tr '\n' ' ' <"$T/b.log")"
clean

echo "9. a busy or hot Mac: nothing is added on top; with nothing of ours running, wait, then go"
touch "$T/fake/hot"
worker a 5 build r1; sleep 8; worker b 1 build r2; sleep 2
ran a && ok "with nothing running, the job started after the wait ($(($(t a.start) - $(stat -c %Y "$T/a.log" 2>/dev/null || stat -f %B "$T/a.log")))s)" || bad "job never started on a hot Mac"
grep -q "throttling for heat.*waiting up to" "$T/a.log" && grep -q "starting anyway" "$T/a.log" && ok "log shows the wait and the decision" || bad "log: $(tr '\n' ' ' <"$T/a.log")"
[ ! -e "$T/b.start" ] && ok "a second job was not added to a hot Mac" || bad "second job started beside the first on a hot Mac"
rm -f "$T/fake/hot"; wait
overlap a b || ran b && ok "and ran once the Mac had cooled" || bad "b never ran"
clean
echo 7 >"$T/fake/load"
worker c 1 build r1; sleep 3
[ ! -e "$T/c.start" ] && grep -q "the Mac is busy (load 7 on 8 cores)" "$T/c.log" && ok "load 7 of 8 counts as busy" || bad "busy Mac not noticed: $(tr '\n' ' ' <"$T/c.log")"
echo 2 >"$T/fake/load"; wait; ran c && ok "and the job runs when the load drops" || bad "c never ran"
clean

echo "10. mac-ci-turn: one place, ahead of waiting jobs; --alone takes the whole Mac"
turn() { bash "$T/mac-ci-turn" "$@" >"$T/turn.log" 2>&1 & }
worker w 5 window r1; worker b 9 build r2; sleep 1
turn sh -c "date +%s >$T/l.start; sleep 3; date +%s >$T/l.end"
sleep 1; worker z 1 window r2; wait
after l w && [ "$(t l.start)" -lt "$(t b.end)" ] && ok "local run waited for the window job and ran beside the build" || bad "local run: start $(t l.start), w end $(t w.end), b end $(t b.end)"
after z l && ok "window job z, queued later, waited for the local run" || bad "z ran beside or before the local run"
grep -q "local run (mac-ci-turn) ahead\|Running now:.*mac-ci-turn" "$T/z.log" && ok "log names the local run" || bad "z's log does not name the local run: $(tr '\n' ' ' <"$T/z.log")"
[ "$(ls "$T/state" | grep -c 'L[0-9]')" = 0 ] && ok "nothing of the local run is left" || bad "local run left a marker: $(ls "$T/state")"
clean
worker b 5 build r1; sleep 1
turn --alone sh -c "date +%s >$T/l.start; sleep 3; date +%s >$T/l.end"
sleep 1; worker c 1 build r2; wait
after l b && ok "--alone waited for the build to finish" || bad "--alone ran beside a build"
after c l && ok "and a build queued later waited for it" || bad "a build ran beside or before the --alone run"
clean
worker a 6 window r1; sleep 1
bash "$T/mac-ci-turn" --window --wait 2 true >"$T/turn.log" 2>&1; rc=$?
[ "$rc" = 75 ] && [ "$(ls "$T/state" | grep -c 'L[0-9]')" = 0 ] && ok "--wait gives up with 75 and leaves nothing" || bad "--wait: exit $rc, state $(ls "$T/state" | tr '\n' ' ')"
wait; clean
turn sleep 300; turn_pid=$!; sleep 2
# Only the sleep this turn started: a name match would hit every one on the Mac.
left=$(pgrep -P "$turn_pid"); kill -KILL "$turn_pid"
[ -n "$left" ] && kill $left
s=$(date +%s); worker next 1 window r1; wait
ran next && [ $(($(t next.start) - s)) -lt 30 ] && ok "a killed local run does not hold up the next job" || bad "killed local run blocked the next job"
clean
bash "$T/mac-ci-turn" sh -c 'exit 7' >/dev/null 2>&1; [ $? = 7 ] && ok "passes the command's exit status on" || bad "exit status lost"
clean
for flag in --help -h; do
  bash "$T/mac-ci-turn" "$flag" >"$T/turn.log" 2>&1; rc=$?
  [ "$rc" = 0 ] && grep -q -- "--vm-name NAME" "$T/turn.log" && ! grep -q "set -u\|you have" "$T/turn.log" &&
    ok "$flag prints the usage and takes no place" || bad "$flag: exit $rc, $(head -3 "$T/turn.log" | tr '\n' ' ')"
done
echo 1 >"$T/slots"
worker a 8 build r1; sleep 2
turn sh -c "date +%s >$T/l.start"
sleep 2; [ ! -e "$T/l.start" ] || bad "slots=1: local run did not queue"
echo 2 >"$T/slots"; wait
[ "$(t l.start)" -lt "$(t a.end)" ] && ok "a queued local run sees slots raised while it waits" || bad "slots raised while queued: start $(t l.start), a end $(t a.end)"
clean

echo "11. odds and ends"
rm -f "$T/slots"; worker q 1 build r1; wait
ran q && ok "ran with no slots file (default 2)" || bad "failed with no slots file"
echo 2 >"$T/slots"; clean

echo "12. maple's limits: cores, busy, busy-typing"
echo all >"$T/cores"; worker a 1 build r1; wait
grep -q "^CARGO_BUILD_JOBS=8$" "$T/a.env" && ok "cores=all: the job gets every core" || bad "cores=all: $(tr '\n' ' ' <"$T/a.env")"
echo 3 >"$T/cores"; worker b 1 build r1; wait
grep -q "^CARGO_BUILD_JOBS=3$" "$T/b.env" && ok "cores=3" || bad "cores=3: $(tr '\n' ' ' <"$T/b.env")"
rm -f "$T/cores"; clean
echo off >"$T/busy"; echo off >"$T/busy-typing"; echo 30 >"$T/fake/load"; echo 10 >"$T/fake/idle"
worker a 4 window r1; sleep 1; worker b 2 build r1; wait
overlap a b && ok "busy=off typing=off: two jobs at load 30 with maple typing" || bad "limits off, yet a job waited: $(tr '\n' ' ' <"$T/b.log")"
clean
echo 3 >"$T/slots"; echo 30 >"$T/fake/load"; echo 10 >"$T/fake/idle"
worker a 4 window r1; sleep 1; worker b 4 build r1; sleep 1; worker c 2 build r2; wait
overlap a b && overlap b c && overlap a c && ok "slots=3 with the load checks off: three at once" || bad "three did not run together"
touch "$T/fake/hot"; worker d 3 build r1; sleep 8; worker e 1 build r2; sleep 1
[ ! -e "$T/e.start" ] && ok "heat still holds a second job back with busy=off" || bad "second job started on a hot Mac"
rm -f "$T/fake/hot"; wait
rm -f "$T/busy" "$T/busy-typing"; echo 2 >"$T/slots"; clean
worker a 5 window r1; sleep 1; worker h 1 window r1 mac-health; sleep 3
ran h && [ "$(t h.end)" != refused ] && [ "$(t h.end)" -lt "$(($(t a.start) + 5))" ] && ok "the health probe takes no place and does not wait" || bad "probe waited or failed: $(cat "$T/h.log" 2>/dev/null | tr '\n' ' ')"
wait; clean
GITHUB_REPOSITORY=someone/else GITHUB_EVENT_NAME=push /bin/bash --noprofile --norc -e -o pipefail "$T/guard-r1-build.sh" >"$T/deny.log" 2>&1
[ $? != 0 ] && grep -q "only runs test/r1's own jobs" "$T/deny.log" && ok "another repository's job is refused" || bad "foreign job was not refused"

# A renamed or transferred repository keeps its number: the guard goes by it.
place -e "s|__REPO__|old/r1|" -e "s|__REPO_ID__|42|" -e "s|__LANE__|build|" "$HERE/guard.sh" >"$T/guard-id.sh"
id_guard() { /bin/bash --noprofile --norc -e -o pipefail "$T/guard-id.sh" >"$T/id.log" 2>&1; }
GITHUB_REPOSITORY=new/r1 GITHUB_REPOSITORY_ID=42 GITHUB_EVENT_NAME=push GITHUB_JOB=mac-health id_guard &&
  ok "a job of the same repository under its new name is allowed" || bad "renamed repository refused: $(tr '\n' ' ' <"$T/id.log")"
GITHUB_REPOSITORY=old/r1 GITHUB_REPOSITORY_ID=43 GITHUB_EVENT_NAME=push GITHUB_JOB=mac-health id_guard
[ $? != 0 ] && ok "another repository under the old name is refused" || bad "a different repository number was allowed"
GITHUB_REPOSITORY=new/r1 GITHUB_REPOSITORY_ID=42 GITHUB_EVENT_NAME=merge_group GITHUB_JOB=mac-health id_guard &&
  ok "the merge queue's runs are allowed" || bad "merge_group refused: $(tr '\n' ' ' <"$T/id.log")"
echo '{"pull_request":{"head":{"repo":{"full_name":"new/r1","id":42}}}}' >"$T/pr-own.json"
echo '{"pull_request":{"head":{"repo":{"full_name":"fork/r1","id":77}}}}' >"$T/pr-fork.json"
GITHUB_REPOSITORY=new/r1 GITHUB_REPOSITORY_ID=42 GITHUB_EVENT_NAME=pull_request GITHUB_EVENT_PATH=$T/pr-own.json GITHUB_JOB=mac-health id_guard &&
  ok "a pull request from a branch of the renamed repository is allowed" || bad "own pull request refused: $(tr '\n' ' ' <"$T/id.log")"
GITHUB_REPOSITORY=new/r1 GITHUB_REPOSITORY_ID=42 GITHUB_EVENT_NAME=pull_request GITHUB_EVENT_PATH=$T/pr-fork.json GITHUB_JOB=mac-health id_guard
[ $? != 0 ] && grep -q "pull request from 'fork/r1'" "$T/id.log" && ok "a pull request from a fork is refused" || bad "fork pull request was not refused"

echo "13. repositories in \`first\` go ahead of the others; nothing running is stopped"
echo r2 >"$T/first"
worker w0 4 window r2; sleep 1; worker w1 2 window r1; sleep 1; worker w2 2 window r2; wait
after w1 w0 && after w2 w0 && after w1 w2 && ok "r2's job went before r1's, though r2 had just been served" || bad "r1 went first (w1 $(t w1.start), w2 $(t w2.start))"
clean
echo 1 >"$T/slots"
worker a 4 build r1; sleep 1; worker x 2 window r1; sleep 1; worker y 2 build r2; wait
after x y && after y a && ok "with one place, r2's build went before r1's window job queued earlier" || bad "r1's window job took the place (x $(t x.start), y $(t y.start))"
clean
# The log line needs a free place with the better job still waiting; above, that
# lasts only until y's next poll. A stand-in marker holds that state still.
mkdir -p "$T/state"; echo test_r2 >"$T/state/want.build.u1"
worker x 1 window r1; sleep 4
[ ! -e "$T/x.start" ] && grep -q "for a build job of a repository that goes first" "$T/x.log" && ok "log says it waits for a repository that goes first" || bad "x's log does not say why: $(tr '\n' ' ' <"$T/x.log")"
rm -f "$T/state/want.build.u1"; wait
ran x && ok "and runs once that job is no longer waiting" || bad "x never ran"
clean
echo none >"$T/first"
worker w0 4 window r2; sleep 1; worker w1 2 window r1; sleep 1; worker w2 2 window r2; wait
after w2 w1 && ok "first=none: plain turns again" || bad "first=none still put r2 first"
rm -f "$T/first"; echo 2 >"$T/slots"; clean

echo "14. mac-ci-turn: default build slots concurrency, --window, --alone FIFO, and two-digit slots"
turn_job() { # name seconds [turn-flags...]
  local name=$1 secs=$2; shift 2
  bash "$T/mac-ci-turn" "$@" sh -c "
    date +%s >'$T/$name.start'
    mkdir -p '$T/active'
    : >'$T/active/$name'
    n=\$(ls '$T/active' 2>/dev/null | wc -l | tr -d ' ')
    echo \"\$n\" >>'$T/peak.log'
    sleep '$secs'
    rm -f '$T/active/$name'
    date +%s >'$T/$name.end'
  " >"$T/$name.log" 2>&1 &
}
max_peak() { awk 'BEGIN{m=0} $1+0>m{m=$1+0} END{print m}' "$T/peak.log" 2>/dev/null || echo 0; }
clean_turn() { clean; rm -rf "$T/active" "$T/peak.log"; }

# 14a. CAP=3: 3 default builds run concurrently; 4th waits and enters when one exits.
echo 3 >"$T/slots"
turn_job tb1 4; turn_job tb2 4; turn_job tb3 4; turn_job tb4 4; wait
first_end=$(t tb1.end)
for j in tb2 tb3 tb4; do [ "$(t "$j.end")" -lt "$first_end" ] && first_end=$(t "$j.end"); done
late=0
for j in tb1 tb2 tb3 tb4; do [ "$(t "$j.start")" -ge "$first_end" ] && late=$((late + 1)); done
peak=$(max_peak)
ran tb1 && ran tb2 && ran tb3 && ran tb4 && [ "$peak" = 3 ] && [ "$late" = 1 ] &&
  ok "CAP=3: 3 default builds ran concurrently and the 4th waited for a free slot" ||
  bad "CAP=3 default builds: peak=$peak late=$late starts=$(t tb1.start),$(t tb2.start),$(t tb3.start),$(t tb4.start) ends=$(t tb1.end),$(t tb2.end),$(t tb3.end),$(t tb4.end)"
clean_turn

# Default build runs immediately beside a running window when slots are free,
# and --wait gives up with 75 when all build slots are full.
worker a 5 window r1; sleep 1
bash "$T/mac-ci-turn" --wait 2 true >"$T/turn-free.log" 2>&1; rc=$?
[ "$rc" = 0 ] && ok "default build ran immediately beside a window worker with free slots" || bad "default build waited beside window: exit $rc"
wait; clean_turn
turn_job fb1 5; turn_job fb2 5; turn_job fb3 5 --build; sleep 1
bash "$T/mac-ci-turn" --wait 2 true >"$T/turn-full.log" 2>&1; rc=$?
wait
[ "$rc" = 75 ] && [ "$(ls "$T/state" | grep -c 'L[0-9]')" = 0 ] &&
  ok "default build --wait gives up with 75 when all 3 slots are full" ||
  bad "full-slots --wait: exit $rc, state $(ls "$T/state" | tr '\n' ' ')"
clean_turn

# 14b. CAP=3: 1 --window + 2 default builds run concurrently; 2nd --window waits
# for the 1st --window without blocking builds from using the free build slots.
turn_job w1 5 --window; sleep 1
turn_job w2 2 --window; sleep 1
turn_job b1 4; turn_job b2 4; wait
peak=$(max_peak)
overlap w1 b1 && overlap w1 b2 && overlap b1 b2 && [ "$peak" = 3 ] &&
  ok "CAP=3: 1 --window and 2 builds ran concurrently (queued 2nd --window did not block builds)" ||
  bad "window+builds overlap: peak=$peak w1=$(t w1.start)-$(t w1.end) b1=$(t b1.start)-$(t b1.end) b2=$(t b2.start)-$(t b2.end)"
after w2 w1 && ok "2nd --window waited for 1st --window to finish" ||
  bad "two --window runs overlapped: w1=$(t w1.start)-$(t w1.end) w2=$(t w2.start)-$(t w2.end)"
clean_turn

# 14c. --alone is mutually exclusive with build & window, and queued --alone is
# not starved by later builds arriving while a slot is still free.
turn_job b1 5; turn_job w1 5 --window; sleep 1
turn_job a1 3 --alone; sleep 1
turn_job b2 2; turn_job b3 2; wait
after a1 b1 && after a1 w1 && ok "--alone waited for running build and window" ||
  bad "--alone overlapped running work: b1=$(t b1.end) w1=$(t w1.end) a1=$(t a1.start)"
after b2 a1 && after b3 a1 && ok "queued --alone was not starved by later builds (even with 1 free slot)" ||
  bad "later builds jumped ahead of --alone: a1=$(t a1.start)-$(t a1.end) b2=$(t b2.start) b3=$(t b3.start)"
overlap b2 b3 && ok "builds queued behind --alone ran concurrently once it finished" ||
  bad "b2 and b3 did not overlap after --alone: b2=$(t b2.start)-$(t b2.end) b3=$(t b3.start)-$(t b3.end)"
clean_turn
turn_job a2 4 --alone; sleep 1; turn_job w3 1 --window; wait
after w3 a2 && ok "--window waited for running --alone" ||
  bad "--window overlapped --alone: a2=$(t a2.end) w3=$(t w3.start)"
clean_turn

# 14d. Two-digit CAP (slots=10) works in both turn.sh and guard.sh; invalid falls back to 2.
echo 10 >"$T/slots"
for i in 1 2 3 4 5 6 7 8 9 10; do turn_job "s$i" 5; done
sleep 2
turn_job s11 1
wait
first_end=$(t s1.end)
for i in 2 3 4 5 6 7 8 9 10; do [ "$(t "s$i.end")" -lt "$first_end" ] && first_end=$(t "s$i.end"); done
peak=$(max_peak)
ran s11 && [ "$peak" = 10 ] && [ "$(t s11.start)" -ge "$first_end" ] &&
  ok "CAP=10: 10 builds ran concurrently and the 11th waited" ||
  bad "CAP=10: peak=$peak s11.start=$(t s11.start) first_end=$first_end"
clean_turn
worker g10 1 build r1; wait
grep -q "at most 10 jobs at a time" "$T/g10.log" &&
  ok "guard.sh honours two-digit CAP=10" ||
  bad "guard.sh did not parse CAP=10: $(tr '\n' ' ' <"$T/g10.log")"
clean_turn
echo 0 >"$T/slots"
turn_job f1 4; turn_job f2 4; turn_job f3 2; wait
peak=$(max_peak)
[ "$peak" = 2 ] && ok "invalid slots=0 falls back to 2" || bad "slots=0 peak=$peak (expected 2)"
echo 2 >"$T/slots"; clean_turn

echo "15. mac-ci-turn --vm: Tart/XPC cap, cooldown, boot lock, exit-75 mapping, DiskImages2 retry, VM_CAP sources, missing tart"
unset MAC_CI_VM_MAX MAC_CI_VM_COOLDOWN
mkdir -p "$T/vm-bin" "$T/vm-bin-notart" "$T/vm-home" "$T/vm-tmp"
sed 's|^VM_COOLDOWN=120|VM_COOLDOWN=2|' "$T/mac-ci-turn" >"$T/mac-ci-turn-shortcool"
sed -e 's|^VM_COOLDOWN=120|VM_COOLDOWN=0|' -e 's|^VM_BOOT_TIMEOUT=180|VM_BOOT_TIMEOUT=3|' "$T/mac-ci-turn" >"$T/mac-ci-turn-shortboot"
sed -e 's|^VM_COOLDOWN=120|VM_COOLDOWN=0|' -e 's|^VM_LOCK_RETRY_DELAY=30|VM_LOCK_RETRY_DELAY=1|' "$T/mac-ci-turn" >"$T/mac-ci-turn-shortretry"
cat >"$T/vm-bin/tart" <<TART
#!/bin/bash
case "\${1:-}" in
  list | get)
    echo "\$1" >>"$T/fake/tart-forbidden.calls"
    echo "forbidden tart subcommand in --vm: \$*" >&2
    exit 99
    ;;
  ip)
    f="$T/fake/vm-ip.\${2:-}"
    [ -f "\$f" ] || exit 1
    cat "\$f"
    ;;
esac
TART
cat >"$T/vm-bin/nc" <<NC
#!/bin/bash
if [ "\${1:-}" = -z ] && [ "\${2:-}" = -G ] && [ "\${3:-}" = 2 ] && [ "\${5:-}" = 22 ]; then
  [ -f "$T/fake/ssh-ready.\${4:-}" ] && exit 0
  exit 1
fi
echo "unexpected nc args: \$*" >&2
exit 2
NC
cat >"$T/vm-bin/pgrep" <<PGREP
#!/bin/bash
if [ "\${1:-}" = -f ] && [ "\${2:-}" = "com.apple.Virtualization.VirtualMachine.xpc/Contents/MacOS/com.apple.Virtualization.VirtualMachine" ]; then
  n=\$(cat "$T/fake/xpc-count" 2>/dev/null || echo 0)
  [ "\$n" -gt 0 ] || exit 1
  i=0
  while [ "\$i" -lt "\$n" ]; do
    i=\$((i + 1))
    echo "\$((90000 + i))"
  done
  exit 0
fi
if [ "\${1:-}" = -f ] && [ "\${2:-}" = '^([^[:space:]]*/)?tart[[:space:]]+run([[:space:]]|$)' ]; then
  echo 1 >>"$T/fake/tart-probe.calls"
  n=\$(cat "$T/fake/tart-running" 2>/dev/null || echo 0)
  [ "\$n" -gt 0 ] || exit 1
  i=0
  while [ "\$i" -lt "\$n" ]; do
    i=\$((i + 1))
    echo "\$((80000 + i))"
  done
  exit 0
fi
echo "unexpected pgrep args: \$*" >&2
exit 2
PGREP
cat >"$T/vm-bin/log" <<LOG
#!/bin/bash
if [ "\${1:-}" = show ] && [ "\${2:-}" = --last ] && [ "\${3:-}" = 2m ] && [ "\${4:-}" = --style ] && [ "\${5:-}" = compact ] && [ "\${6:-}" = --predicate ] && [ "\${7:-}" = 'subsystem == "com.apple.DiskImages2"' ]; then
  [ -f "$T/fake/log-output" ] && cat "$T/fake/log-output"
  exit "\$(cat "$T/fake/log-rc" 2>/dev/null || echo 0)"
fi
echo "unexpected log args: \$*" >&2
exit 2
LOG
cat >"$T/vm-bin/lsof" <<LSOF
#!/bin/bash
if [ "\$#" = 5 ] && [ "\$1 \$2 \$3 \$5" = "-nPw -a -p -Fn" ]; then
  cat "$T/fake/lsof.\$4" 2>/dev/null || exit 1
  exit "\$(cat "$T/fake/lsof.\$4.rc" 2>/dev/null || echo 0)"
fi
echo "unexpected lsof args: \$*" >&2
exit 2
LSOF
chmod +x "$T/vm-bin/tart" "$T/vm-bin/nc" "$T/vm-bin/pgrep" "$T/vm-bin/log" "$T/vm-bin/lsof"
cp "$T/vm-bin/pgrep" "$T/vm-bin-notart/pgrep"
cp "$T/vm-bin/nc" "$T/vm-bin-notart/nc"
cp "$T/vm-bin/log" "$T/vm-bin-notart/log"
set_vm_counts() { echo "$1" >"$T/fake/tart-running"; echo "$2" >"$T/fake/xpc-count"; }
set_vm_ssh_ready() { echo "$2" >"$T/fake/vm-ip.$1"; : >"$T/fake/ssh-ready.$2"; }
clean_vm() {
  clean_turn
  rm -rf "$T/vm-home" "$T/vm-tmp" "$T/fake/tart-probe.calls" "$T/fake"/vm-ip.* "$T/fake"/ssh-ready.* "$T/fake"/lsof.* "$T/fake/log-output" "$T/fake/log-rc" "$T/fake/retry.count"
  mkdir -p "$T/vm-home" "$T/vm-tmp"
}
vm_turn_job() { # script name seconds [extra-turn-flags...]
  local script=$1 name=$2 secs=$3; shift 3
  HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$script" --vm "$@" sh -c "
    date +%s >'$T/$name.start'
    mkdir -p '$T/active'
    : >'$T/active/$name'
    n=\$(ls '$T/active' 2>/dev/null | wc -l | tr -d ' ')
    echo \"\$n\" >>'$T/peak.log'
    sleep '$secs'
    rm -f '$T/active/$name'
    date +%s >'$T/$name.end'
  " >"$T/$name.log" 2>&1 &
}

# 15a. 0 and 1 in use are allowed immediately.
set_vm_counts 0 0
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/vm0.log" 2>&1; rc=$?
[ "$rc" = 0 ] && grep -q "you have a VM place (at most 2 VMs at a time, from default)" "$T/vm0.log" &&
  ok "--vm allows immediately when 0 VMs are in use" ||
  bad "--vm with 0 in use: rc=$rc log=$(tr '\n' ' ' <"$T/vm0.log")"
clean_vm
set_vm_counts 1 1
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/vm1.log" 2>&1; rc=$?
[ "$rc" = 0 ] && ok "--vm allows immediately when 1 VM is in use" ||
  bad "--vm with 1 in use: rc=$rc log=$(tr '\n' ' ' <"$T/vm1.log")"
clean_vm

# 15b. 2 in use queues; --wait times out with 75 and leaves no markers/lock; runs once count drops + cooldown.
set_vm_counts 2 2
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/vm2-wait.log" 2>&1; rc=$?
[ "$rc" = 75 ] && grep -q "2 VMs in use" "$T/vm2-wait.log" && [ "$(ls "$T/state" | grep -c 'L[0-9]')" = 0 ] && [ ! -d "$T/vm-boot.lock" ] &&
  ok "--vm queues at 2 in use and --wait exits 75 cleanly (no leftover lock)" ||
  bad "--vm --wait at 2: rc=$rc state=$(ls "$T/state" | tr '\n' ' ') lock=$([ -d "$T/vm-boot.lock" ] && echo yes || echo no) log=$(tr '\n' ' ' <"$T/vm2-wait.log")"
vm_turn_job "$T/mac-ci-turn-shortcool" vq 1
sleep 2
[ ! -e "$T/vq.start" ] && ok "--vm waits while 2 VMs are running" || bad "--vm started while 2 VMs were running"
set_vm_counts 1 1
wait
ran vq && ok "--vm starts once VM count drops below 2 and cooldown passes" || bad "--vm never started after count dropped"
clean_vm

# 15c. XPC count > tart run count (lingering XPC) and tart run count > XPC count both enforce the cap.
set_vm_counts 0 2
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/vm-xpc.log" 2>&1; rc=$?
[ "$rc" = 75 ] && grep -q "tart=0, xpc=2" "$T/vm-xpc.log" &&
  ok "--vm honours XPC count when XPC (2) > tart running (0)" ||
  bad "--vm XPC>tart: rc=$rc log=$(tr '\n' ' ' <"$T/vm-xpc.log")"
set_vm_counts 2 0
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/vm-tartrun.log" 2>&1; rc=$?
[ "$rc" = 75 ] && grep -q "tart=2, xpc=0" "$T/vm-tartrun.log" &&
  ok "--vm honours tart run pgrep count when tart (2) > XPC (0)" ||
  bad "--vm tart>XPC: rc=$rc log=$(tr '\n' ' ' <"$T/vm-tartrun.log")"
set_vm_counts 1 2
vm_turn_job "$T/mac-ci-turn-shortcool" vx 1
sleep 2
[ ! -e "$T/vx.start" ] && ok "--vm waits when tart=1 but XPC=2" || bad "--vm ignored XPC=2 when tart=1"
set_vm_counts 1 1
wait
ran vx && ok "--vm starts once lingering XPC exits and cooldown passes" || bad "--vm did not start after XPC dropped"
clean_vm

# 15c2. A Linux VM of another app takes no place; macOS guests and VMs that cannot be told do.
vm_files() { local pid=$1; shift; { echo "p$pid"; printf 'n%s\n' "$@"; } >"$T/fake/lsof.$pid"; } # pid file...
vm_linux() { vm_files "$1" /dev/null "/Users/x/Application Support/Claude/vm_bundles/claudevm.bundle/vmlinuz" /x/rootfs.img; }
vm_macos() { vm_files "$1" /x/vms/ci/nvram.bin /private/var/folders/T/AVPLocks/f32e.AVPLock /x/vms/ci/disk.img; }
vm_count_case() { # wanted-rc wanted-log-text description
  HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/vm-os.log" 2>&1; rc=$?
  [ "$rc" = "$1" ] && grep -q "$2" "$T/vm-os.log" && ok "$3" || bad "$3: rc=$rc log=$(tr '\n' ' ' <"$T/vm-os.log")"
  clean_vm
}
set_vm_counts 1 2; vm_linux 90001; vm_macos 90002
vm_count_case 0 "you have a VM place" "--vm starts beside one macOS VM and one Linux VM"
set_vm_counts 2 3; vm_linux 90001; vm_macos 90002; vm_macos 90003
vm_count_case 75 "tart=2, xpc=2" "--vm still waits at two macOS VMs beside a Linux VM"
set_vm_counts 1 2; vm_macos 90001; vm_files 90002 /dev/null /x/rootfs.img
vm_count_case 75 "tart=1, xpc=2" "a VM of unknown system takes a place"
set_vm_counts 1 2; vm_macos 90001
vm_count_case 75 "tart=1, xpc=2" "a VM whose open files cannot be read takes a place"
set_vm_counts 1 2; vm_macos 90001; vm_files 90002 /x/AVPLocks/a.AVPLock /x/shared/boot/vmlinuz
vm_count_case 75 "tart=1, xpc=2" "a macOS VM with a Linux kernel open in a shared folder takes a place"
set_vm_counts 1 2; vm_macos 90001; vm_files 90002 /x/nvram.bin /x/shared/boot/vmlinuz-6.12
vm_count_case 75 "tart=1, xpc=2" "nvram.bin alone marks a macOS VM"
set_vm_counts 1 2; vm_macos 90001; vm_linux 90002; echo 1 >"$T/fake/lsof.90002.rc"
vm_count_case 75 "tart=1, xpc=2" "a file list that lsof could not finish frees no place"
set_vm_counts 0 2; vm_linux 90001; vm_linux 90002
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin-notart:/usr/bin:/bin" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/vm-nolsof.log" 2>&1; rc=$?
[ "$rc" = 75 ] && grep -q "tart=0, xpc=2" "$T/vm-nolsof.log" && ok "without lsof every VM takes a place" ||
  bad "without lsof: rc=$rc log=$(tr '\n' ' ' <"$T/vm-nolsof.log")"
clean_vm
set_vm_counts 1 2; vm_macos 90001; vm_files 90002 /x/vmlinuz.txt /x/vmlinuz/readme
vm_count_case 75 "tart=1, xpc=2" "a file merely named like a Linux kernel does not free a place"

# 15d. Concurrent --vm runs respect VM_CAP (default 2) once boot lock is released via SSH, plus vms override.
set_vm_counts 0 0
set_vm_ssh_ready vc1 10.0.0.1
set_vm_ssh_ready vc2 10.0.0.2
set_vm_ssh_ready vc3 10.0.0.3
vm_turn_job "$T/mac-ci-turn-shortcool" vc1 6 --vm-name vc1
vm_turn_job "$T/mac-ci-turn-shortcool" vc2 6 --vm-name vc2
vm_turn_job "$T/mac-ci-turn-shortcool" vc3 6 --vm-name vc3
wait
first_end=$(t vc1.end)
for j in vc2 vc3; do [ "$(t "$j.end")" -lt "$first_end" ] && first_end=$(t "$j.end"); done
late=0
for j in vc1 vc2 vc3; do [ "$(t "$j.start")" -ge "$first_end" ] && late=$((late + 1)); done
peak=$(max_peak)
ran vc1 && ran vc2 && ran vc3 && [ "$peak" = 2 ] && [ "$late" = 1 ] &&
  ok "concurrent --vm runs cap at 2 and queue the 3rd even with tart=0, xpc=0" ||
  bad "concurrent --vm: peak=$peak late=$late starts=$(t vc1.start),$(t vc2.start),$(t vc3.start) ends=$(t vc1.end),$(t vc2.end),$(t vc3.end)"
clean_vm
echo 1 >"$T/vms"
set_vm_ssh_ready vs1 10.0.0.1
set_vm_ssh_ready vs2 10.0.0.2
vm_turn_job "$T/mac-ci-turn-shortcool" vs1 4 --vm-name vs1; sleep 1
vm_turn_job "$T/mac-ci-turn-shortcool" vs2 1 --vm-name vs2; wait
peak=$(max_peak)
after vs2 vs1 && [ "$peak" = 1 ] &&
  ok "vms=1 overrides VM_CAP to 1 (2nd --vm waits for 1st)" ||
  bad "vms=1 override: peak=$peak vs1=$(t vs1.start)-$(t vs1.end) vs2=$(t vs2.start)-$(t vs2.end)"
clean_vm
echo 0 >"$T/vms"
set_vm_ssh_ready vf1 10.0.0.1
set_vm_ssh_ready vf2 10.0.0.2
set_vm_ssh_ready vf3 10.0.0.3
vm_turn_job "$T/mac-ci-turn-shortcool" vf1 6 --vm-name vf1
vm_turn_job "$T/mac-ci-turn-shortcool" vf2 6 --vm-name vf2
vm_turn_job "$T/mac-ci-turn-shortcool" vf3 6 --vm-name vf3
wait
peak=$(max_peak)
[ "$peak" = 2 ] && ok "invalid vms=0 falls back to VM_CAP=2" || bad "vms=0 peak=$peak (expected 2)"
rm -f "$T/vms"; clean_vm

# 15e. --vm does not consume build/window slots, and --alone is mutually exclusive with --vm.
echo 2 >"$T/slots"
set_vm_counts 0 0
turn_job fb1 4; turn_job fb2 4; sleep 1
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/vm-beside-builds.log" 2>&1; rc=$?
wait
[ "$rc" = 0 ] && ok "--vm runs immediately even when all build slots are full" ||
  bad "--vm blocked by full build slots: rc=$rc log=$(tr '\n' ' ' <"$T/vm-beside-builds.log")"
clean_vm
set_vm_ssh_ready vmh1 10.0.0.1
set_vm_ssh_ready vmh2 10.0.0.2
vm_turn_job "$T/mac-ci-turn-shortcool" vmh1 6 --vm-name vmh1
vm_turn_job "$T/mac-ci-turn-shortcool" vmh2 6 --vm-name vmh2
sleep 3
turn_job bh1 2; worker wh1 2 build r1; wait
overlap vmh1 bh1 && overlap vmh1 wh1 &&
  ok "2 running --vm holds do not consume build/CI slots" ||
  bad "--vm blocked build/CI: vmh1=$(t vmh1.start)-$(t vmh1.end) bh1=$(t bh1.start)-$(t bh1.end) wh1=$(t wh1.start)-$(t wh1.end)"
clean_vm
turn_job al1 4 --alone; sleep 1
vm_turn_job "$T/mac-ci-turn" vmal 1; wait
after vmal al1 && ok "--vm waits for a running --alone" ||
  bad "--vm ran beside --alone: al1=$(t al1.end) vmal=$(t vmal.start)"
clean_vm
vm_turn_job "$T/mac-ci-turn" vmbe 4; sleep 1
turn_job al2 1 --alone; wait
after al2 vmbe && ok "--alone waits for a running --vm" ||
  bad "--alone ran beside --vm: vmbe=$(t vmbe.end) al2=$(t al2.start)"
clean_vm

# 15f. Missing tart in PATH counts as 0 without error; XPC check still works.
set_vm_counts 2 0
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin-notart:/usr/bin:/bin" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/vm-notart0.log" 2>&1; rc=$?
[ "$rc" = 0 ] && ! grep -qi "not found" "$T/vm-notart0.log" &&
  ok "missing tart in PATH counts as 0 without error" ||
  bad "missing tart (xpc=0): rc=$rc log=$(tr '\n' ' ' <"$T/vm-notart0.log")"
clean_vm
set_vm_counts 0 2
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin-notart:/usr/bin:/bin" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/vm-notart2.log" 2>&1; rc=$?
[ "$rc" = 75 ] && grep -q "tart=0, xpc=2" "$T/vm-notart2.log" &&
  ok "missing tart in PATH still enforces XPC count" ||
  bad "missing tart (xpc=2): rc=$rc log=$(tr '\n' ' ' <"$T/vm-notart2.log")"
clean_vm

# 15g. Cooldown (VM_COOLDOWN=120): vm-last-stop and wait-loop drop only (~/.tart/vms mtimes ignored).
set_vm_counts 0 0
mkdir -p "$T/state"
echo $(($(date +%s) - 10)) >"$T/state/vm-last-stop"
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/vm-cool1.log" 2>&1; rc=$?
[ "$rc" = 75 ] && grep -q "虚拟机刚停，冷却还剩" "$T/vm-cool1.log" &&
  ok "cooldown queues within 120s of vm-last-stop and explains remaining seconds" ||
  bad "cooldown active: rc=$rc log=$(tr '\n' ' ' <"$T/vm-cool1.log")"
echo $(($(date +%s) - 125)) >"$T/state/vm-last-stop"
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/vm-cool2.log" 2>&1; rc=$?
[ "$rc" = 0 ] && ok "cooldown allows immediately once 120s have passed" ||
  bad "cooldown expired: rc=$rc log=$(tr '\n' ' ' <"$T/vm-cool2.log")"
[ -s "$T/state/vm-last-stop" ] && ok "--vm hold end updates vm-last-stop" || bad "vm-last-stop not written on hold end"
clean_vm
mkdir -p "$T/state"
echo $(($(date +%s) - 118)) >"$T/state/vm-last-stop"
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 6 true >"$T/vm-cool3.log" 2>&1; rc=$?
[ "$rc" = 0 ] && grep -q "虚拟机刚停，冷却还剩" "$T/vm-cool3.log" &&
  ok "cooldown waits until 120s elapses and then runs" ||
  bad "cooldown wait-then-run: rc=$rc log=$(tr '\n' ' ' <"$T/vm-cool3.log")"
clean_vm
# ~/.tart/vms directory mtime alone does not trigger cooldown.
mkdir -p "$T/vm-home/.tart/vms"
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/vm-cooldir.log" 2>&1; rc=$?
[ "$rc" = 0 ] && ! grep -q "虚拟机刚停，冷却还剩" "$T/vm-cooldir.log" &&
  ok "~/.tart/vms dir mtime does not trigger cooldown" ||
  bad "~/.tart/vms dir mtime: rc=$rc log=$(tr '\n' ' ' <"$T/vm-cooldir.log")"
clean_vm
# Stopped VM disk.img mtime does not trigger cooldown.
mkdir -p "$T/vm-home/.tart/vms/base-vm"
touch "$T/vm-home/.tart/vms/base-vm/disk.img"
touch -t 202001010000 "$T/vm-home/.tart/vms"
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/vm-cooldisk.log" 2>&1; rc=$?
[ "$rc" = 0 ] && ! grep -q "虚拟机刚停，冷却还剩" "$T/vm-cooldisk.log" &&
  ok "stopped VM disk.img mtime does not trigger cooldown" ||
  bad "stopped VM disk.img mtime: rc=$rc log=$(tr '\n' ' ' <"$T/vm-cooldisk.log")"
clean_vm
# Simulated tart clone (fresh ~/.tart/vms/<cloned>/disk.img, fresh dir mtime) allows --vm immediately.
mkdir -p "$T/vm-home/.tart/vms/cloned-vm"
touch "$T/vm-home/.tart/vms/cloned-vm/disk.img" "$T/vm-home/.tart/vms"
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/vm-coolclone.log" 2>&1; rc=$?
[ "$rc" = 0 ] && ! grep -q "虚拟机刚停，冷却还剩" "$T/vm-coolclone.log" &&
  ok "simulated tart clone allows --vm immediately" ||
  bad "simulated tart clone: rc=$rc log=$(tr '\n' ' ' <"$T/vm-coolclone.log")"
clean_vm
# A running VM's fresh disk.img must NOT trigger cooldown (only stopped VMs count).
set_vm_counts 1 1
mkdir -p "$T/vm-home/.tart/vms/base-vm" "$T/vm-home/.tart/vms/run-vm-1"
touch -t 202001010000 "$T/vm-home/.tart/vms/base-vm/disk.img"
touch "$T/vm-home/.tart/vms/run-vm-1/disk.img"
touch -t 202001010000 "$T/vm-home/.tart/vms"
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/vm-coolrun.log" 2>&1; rc=$?
[ "$rc" = 0 ] && ok "running VM disk.img mtime does not falsely trigger cooldown" ||
  bad "running VM disk.img triggered cooldown: rc=$rc log=$(tr '\n' ' ' <"$T/vm-coolrun.log")"
clean_vm
# Wait-loop count drop records a stop and enters cooldown.
set_vm_counts 2 2
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 4 true >"$T/vm-drop.log" 2>&1 &
dpid=$!
sleep 2
set_vm_counts 1 1
wait "$dpid"; rc=$?
[ "$rc" = 75 ] && [ -s "$T/state/vm-last-stop" ] && grep -q "虚拟机刚停，冷却还剩" "$T/vm-drop.log" &&
  ok "VM count drop in wait loop records vm-last-stop and enters cooldown" ||
  bad "wait-loop drop: rc=$rc file=$(cat "$T/state/vm-last-stop" 2>/dev/null) log=$(tr '\n' ' ' <"$T/vm-drop.log")"
clean_vm

# 15h. Launch failure mapping: VZErrorDomain Code=1 / Internal Virtualization error -> exit 75 + vm-last-stop; other failures keep exit code; temp files cleaned.
set_vm_counts 0 0
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm \
  sh -c 'echo "Error Domain=VZErrorDomain Code=1 \"The virtual machine failed to start.\"" >&2; exit 1' >"$T/vz1.out" 2>"$T/vz1.err"; rc=$?
[ "$rc" = 75 ] && grep -q "VZErrorDomain Code=1" "$T/vz1.err" && [ -s "$T/state/vm-last-stop" ] && [ -z "$(ls -A "$T/vm-tmp")" ] &&
  ok "VZErrorDomain Code=1 on stderr maps exit 1 -> 75, writes vm-last-stop, cleans temp" ||
  bad "VZErrorDomain mapping: rc=$rc err=$(tr '\n' ' ' <"$T/vz1.err") tmp=$(ls -A "$T/vm-tmp")"
clean_vm
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm \
  sh -c 'echo "Internal Virtualization error"; exit 2' >"$T/vz2.out" 2>"$T/vz2.err"; rc=$?
[ "$rc" = 75 ] && grep -q "Internal Virtualization error" "$T/vz2.out" && [ -s "$T/state/vm-last-stop" ] && [ -z "$(ls -A "$T/vm-tmp")" ] &&
  ok "Internal Virtualization error on stdout maps exit 2 -> 75 and cleans temp" ||
  bad "Internal Virtualization error mapping: rc=$rc out=$(tr '\n' ' ' <"$T/vz2.out") tmp=$(ls -A "$T/vm-tmp")"
clean_vm
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm \
  sh -c 'echo "ordinary failure" >&2; exit 42' >"$T/vz3.out" 2>"$T/vz3.err"; rc=$?
[ "$rc" = 42 ] && grep -q "ordinary failure" "$T/vz3.err" && [ -z "$(ls -A "$T/vm-tmp")" ] &&
  ok "non-virtualization failure preserves original exit code (42)" ||
  bad "ordinary failure exit code: rc=$rc err=$(tr '\n' ' ' <"$T/vz3.err") tmp=$(ls -A "$T/vm-tmp")"
clean_vm
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm \
  sh -c 'echo "VZErrorDomain Code=1"; exit 0' >"$T/vz4.out" 2>"$T/vz4.err"; rc=$?
[ "$rc" = 0 ] && [ -z "$(ls -A "$T/vm-tmp")" ] &&
  ok "exit 0 stays 0 even if output mentions VZErrorDomain Code=1" ||
  bad "exit 0 with VZErrorDomain text: rc=$rc"
clean_vm

# 15i. Machine-wide VM boot lock: serializes boot until SSH ready or command exit; stale takeover; timeout release.
set_vm_counts 0 0
vm_turn_job "$T/mac-ci-turn" bl1 8 --vm-name vmA
sleep 1
calls_before=$(wc -l <"$T/fake/tart-probe.calls" 2>/dev/null | tr -d ' ')
vm_turn_job "$T/mac-ci-turn" bl2 2 --vm-name vmB
sleep 2
calls_mid=$(wc -l <"$T/fake/tart-probe.calls" 2>/dev/null | tr -d ' ')
[ ! -e "$T/bl2.start" ] && grep -q "另一台虚拟机正在启动：" "$T/bl2.log" && [ "$calls_before" = "$calls_mid" ] &&
  ok "boot lock holds 2nd --vm before counting slots while 1st VM is booting" ||
  bad "boot lock serialization: bl2.start=$(t bl2.start) calls=$calls_before->$calls_mid log=$(tr '\n' ' ' <"$T/bl2.log")"
# Mark vmA SSH ready and update tart/xpc to 1 -> vmA releases boot lock, vmB counts slots (1<2) and starts beside vmA.
set_vm_counts 1 1
set_vm_ssh_ready vmA 10.0.0.10
set_vm_ssh_ready vmB 10.0.0.11
wait
overlap bl1 bl2 && grep -q "SSH ready (10.0.0.10:22); releasing boot lock" "$T/bl1.log" &&
  ok "boot lock releases when SSH is ready, allowing 2nd --vm to count slots and overlap" ||
  bad "boot lock SSH release: bl1=$(t bl1.start)-$(t bl1.end) bl2=$(t bl2.start)-$(t bl2.end) bl1.log=$(tr '\n' ' ' <"$T/bl1.log")"
clean_vm
# Without --vm-name, boot lock is held until command exits.
set_vm_counts 0 0
vm_turn_job "$T/mac-ci-turn-shortcool" bn1 4
sleep 1
vm_turn_job "$T/mac-ci-turn-shortcool" bn2 1
wait
after bn2 bn1 && grep -q "另一台虚拟机正在启动：" "$T/bn2.log" &&
  ok "without --vm-name, 2nd --vm waits until 1st exits" ||
  bad "without --vm-name: bn1=$(t bn1.start)-$(t bn1.end) bn2=$(t bn2.start)-$(t bn2.end)"
clean_vm
# Stale boot lock takeover: dead PID.
mkdir -p "$T/vm-boot.lock"
echo 999999 >"$T/vm-boot.lock/pid"
date +%s >"$T/vm-boot.lock/started"
echo "dead worker" >"$T/vm-boot.lock/owner"
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/vm-stale1.log" 2>&1; rc=$?
[ "$rc" = 0 ] && grep -q "taking over stale VM boot lock" "$T/vm-stale1.log" && [ ! -d "$T/vm-boot.lock" ] &&
  ok "stale boot lock with dead PID is taken over and cleaned up" ||
  bad "stale boot lock dead PID: rc=$rc log=$(tr '\n' ' ' <"$T/vm-stale1.log")"
clean_vm
# Stale boot lock takeover: expired (> VM_BOOT_TIMEOUT + 60).
mkdir -p "$T/vm-boot.lock"
echo "$$" >"$T/vm-boot.lock/pid"
echo $(($(date +%s) - 300)) >"$T/vm-boot.lock/started"
echo "hung worker" >"$T/vm-boot.lock/owner"
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/vm-stale2.log" 2>&1; rc=$?
[ "$rc" = 0 ] && grep -q "taking over stale VM boot lock" "$T/vm-stale2.log" && [ ! -d "$T/vm-boot.lock" ] &&
  ok "stale boot lock past VM_BOOT_TIMEOUT+60 is taken over" ||
  bad "stale boot lock expired: rc=$rc log=$(tr '\n' ' ' <"$T/vm-stale2.log")"
clean_vm
# Boot lock timeout releases lock without killing command, letting 2nd --vm proceed.
set_vm_counts 0 0
vm_turn_job "$T/mac-ci-turn-shortboot" bt1 7 --vm-name vmSlow
sleep 1
vm_turn_job "$T/mac-ci-turn-shortboot" bt2 1 --vm-name vmFast
wait
overlap bt1 bt2 && grep -q "VM boot lock timed out after 3s; releasing boot lock" "$T/bt1.log" &&
  [ "$(($(t bt1.end) - $(t bt1.start)))" -ge 6 ] &&
  ok "boot lock timeout releases lock without killing command" ||
  bad "boot lock timeout: bt1=$(t bt1.start)-$(t bt1.end) bt2=$(t bt2.start)-$(t bt2.end) bt1.log=$(tr '\n' ' ' <"$T/bt1.log")"
clean_vm

# 15j. DiskImages2 exclusive lock retry: retry once after delay while keeping boot lock.
set_vm_counts 0 0
# Case 1: exclusive lock present (case-insensitive) -> retry once -> succeeds -> returns 0; boot lock stays held during retry.
echo '2026-12-17 01:27:05.123 Df diskimagesiod Cannot acquire Exclusive Lock, errno 35' >"$T/fake/log-output"
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn-shortretry" --vm \
  sh -c "
    n=\$(cat '$T/fake/retry.count' 2>/dev/null || echo 0)
    n=\$((n + 1))
    echo \"\$n\" >'$T/fake/retry.count'
    [ -d '$T/vm-boot.lock' ] || { echo 'boot lock missing on attempt '\"\$n\" >&2; exit 99; }
    if [ \"\$n\" = 1 ]; then
      echo 'Error Domain=VZErrorDomain Code=1' >&2
      exit 1
    fi
    echo 'booted on attempt 2'
  " >"$T/retry1.out" 2>"$T/retry1.err"; rc=$?
[ "$rc" = 0 ] && [ "$(cat "$T/fake/retry.count" 2>/dev/null)" = 2 ] &&
  grep -q "DiskImages2 exclusive lock detected" "$T/retry1.err" &&
  grep -q "booted on attempt 2" "$T/retry1.out" && [ ! -d "$T/vm-boot.lock" ] && [ -z "$(ls -A "$T/vm-tmp")" ] &&
  ok "DiskImages2 exclusive lock retries once inside boot lock and returns 0 on success" ||
  bad "DiskImages2 retry success: rc=$rc tries=$(cat "$T/fake/retry.count" 2>/dev/null) err=$(tr '\n' ' ' <"$T/retry1.err")"
clean_vm
# Case 2: exclusive lock present, retry still fails with VZ error -> returns 75 after exactly 2 tries.
echo 'Cannot acquire exclusive lock, errno 35' >"$T/fake/log-output"
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn-shortretry" --vm \
  sh -c "
    n=\$(cat '$T/fake/retry.count' 2>/dev/null || echo 0)
    echo \$((n + 1)) >'$T/fake/retry.count'
    echo 'Internal Virtualization error' >&2
    exit 1
  " >"$T/retry2.out" 2>"$T/retry2.err"; rc=$?
[ "$rc" = 75 ] && [ "$(cat "$T/fake/retry.count" 2>/dev/null)" = 2 ] && [ -s "$T/state/vm-last-stop" ] && [ -z "$(ls -A "$T/vm-tmp")" ] &&
  ok "DiskImages2 exclusive lock retry still failing returns 75 after 2 attempts" ||
  bad "DiskImages2 retry fail: rc=$rc tries=$(cat "$T/fake/retry.count" 2>/dev/null) err=$(tr '\n' ' ' <"$T/retry2.err")"
clean_vm
# Case 3: no exclusive lock in log -> no retry, immediate exit 75 (1 attempt).
echo 'some unrelated DiskImages2 message' >"$T/fake/log-output"
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn-shortretry" --vm \
  sh -c "
    n=\$(cat '$T/fake/retry.count' 2>/dev/null || echo 0)
    echo \$((n + 1)) >'$T/fake/retry.count'
    echo 'VZErrorDomain Code=1' >&2
    exit 1
  " >"$T/retry3.out" 2>"$T/retry3.err"; rc=$?
[ "$rc" = 75 ] && [ "$(cat "$T/fake/retry.count" 2>/dev/null)" = 1 ] && ! grep -q "DiskImages2 exclusive lock detected" "$T/retry3.err" &&
  ok "VZ error without exclusive lock log exits 75 immediately without retrying" ||
  bad "no exclusive lock: rc=$rc tries=$(cat "$T/fake/retry.count" 2>/dev/null) err=$(tr '\n' ' ' <"$T/retry3.err")"
clean_vm
# Case 4: log command fails (non-zero) -> treated as no exclusive lock, immediate exit 75.
echo 1 >"$T/fake/log-rc"
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn-shortretry" --vm \
  sh -c "
    n=\$(cat '$T/fake/retry.count' 2>/dev/null || echo 0)
    echo \$((n + 1)) >'$T/fake/retry.count'
    echo 'VZErrorDomain Code=1' >&2
    exit 1
  " >"$T/retry4.out" 2>"$T/retry4.err"; rc=$?
[ "$rc" = 75 ] && [ "$(cat "$T/fake/retry.count" 2>/dev/null)" = 1 ] &&
  ok "failing log command is treated as no exclusive lock (exits 75 without retry)" ||
  bad "failing log cmd: rc=$rc tries=$(cat "$T/fake/retry.count" 2>/dev/null)"
clean_vm

# 15k. VM_CAP precedence: env MAC_CI_VM_MAX > $STATE/vm-max > vms > default 2; only 1-9 valid; wait reason shows limit & source.
set_vm_counts 1 1
mkdir -p "$T/state"
echo 3 >"$T/vms"
echo 2 >"$T/state/vm-max"
MAC_CI_VM_MAX=1 HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/cap-env.log" 2>&1; rc=$?
[ "$rc" = 75 ] && grep -q "limit 1 (from env MAC_CI_VM_MAX)" "$T/cap-env.log" &&
  ok "MAC_CI_VM_MAX overrides vm-max and vms and prints source in wait reason" ||
  bad "MAC_CI_VM_MAX priority: rc=$rc log=$(tr '\n' ' ' <"$T/cap-env.log")"
# vm-max overrides vms when MAC_CI_VM_MAX is unset.
echo 1 >"$T/state/vm-max"
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/cap-state.log" 2>&1; rc=$?
[ "$rc" = 75 ] && grep -q "limit 1 (from $T/state/vm-max)" "$T/cap-state.log" &&
  ok "\$STATE/vm-max overrides vms and prints source in wait reason" ||
  bad "vm-max priority: rc=$rc log=$(tr '\n' ' ' <"$T/cap-state.log")"
# Invalid higher-priority env (0) is ignored and falls through to $STATE/vm-max (1).
MAC_CI_VM_MAX=0 HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/cap-fallthrough.log" 2>&1; rc=$?
[ "$rc" = 75 ] && grep -q "limit 1 (from $T/state/vm-max)" "$T/cap-fallthrough.log" &&
  ok "invalid MAC_CI_VM_MAX=0 is ignored and falls through to \$STATE/vm-max" ||
  bad "invalid env fallthrough: rc=$rc log=$(tr '\n' ' ' <"$T/cap-fallthrough.log")"
# vms applies when env and vm-max are absent.
rm -f "$T/state/vm-max"
echo 1 >"$T/vms"
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/cap-vms.log" 2>&1; rc=$?
[ "$rc" = 75 ] && grep -q "limit 1 (from $T/vms)" "$T/cap-vms.log" &&
  ok "vms file applies when env and vm-max are absent and prints source" ||
  bad "vms source: rc=$rc log=$(tr '\n' ' ' <"$T/cap-vms.log")"
# All sources invalid (10, 0, abc) -> falls back to default 2.
echo 0 >"$T/state/vm-max"
echo abc >"$T/vms"
MAC_CI_VM_MAX=10 HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/cap-def.log" 2>&1; rc=$?
[ "$rc" = 0 ] && grep -q "at most 2 VMs at a time, from default" "$T/cap-def.log" &&
  ok "invalid values (10, 0, abc) across all sources fall back to default 2" ||
  bad "invalid all fallback: rc=$rc log=$(tr '\n' ' ' <"$T/cap-def.log")"
rm -f "$T/vms"
clean_vm

echo "16. mac-ci-turn --vm cooldown config: precedence, invalid fallback, custom cooldown window"
set_vm_counts 0 0
mkdir -p "$T/state"
echo $(($(date +%s) - 10)) >"$T/state/vm-last-stop"
echo 180 >"$T/vm-cooldown"
echo 240 >"$T/state/vm-cooldown"
# Precedence: env MAC_CI_VM_COOLDOWN > $STATE/vm-cooldown > libexec vm-cooldown > default 120.
MAC_CI_VM_COOLDOWN=300 HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/cool-env.log" 2>&1; rc=$?
[ "$rc" = 75 ] && grep -q "虚拟机刚停，冷却还剩" "$T/cool-env.log" && grep -q "（共 300 秒，来自 env MAC_CI_VM_COOLDOWN）" "$T/cool-env.log" &&
  ok "MAC_CI_VM_COOLDOWN overrides \$STATE/vm-cooldown and libexec vm-cooldown and prints source" ||
  bad "MAC_CI_VM_COOLDOWN priority: rc=$rc log=$(tr '\n' ' ' <"$T/cool-env.log")"
# $STATE/vm-cooldown overrides libexec vm-cooldown when env is unset.
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/cool-state.log" 2>&1; rc=$?
[ "$rc" = 75 ] && grep -q "虚拟机刚停，冷却还剩" "$T/cool-state.log" && grep -q "（共 240 秒，来自 $T/state/vm-cooldown）" "$T/cool-state.log" &&
  ok "\$STATE/vm-cooldown overrides libexec vm-cooldown and prints source" ||
  bad "state vm-cooldown priority: rc=$rc log=$(tr '\n' ' ' <"$T/cool-state.log")"
# Invalid higher-priority env (3601) is ignored and falls through to $STATE/vm-cooldown (240).
MAC_CI_VM_COOLDOWN=3601 HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/cool-fallthrough.log" 2>&1; rc=$?
[ "$rc" = 75 ] && grep -q "（共 240 秒，来自 $T/state/vm-cooldown）" "$T/cool-fallthrough.log" &&
  ok "invalid MAC_CI_VM_COOLDOWN=3601 falls through to \$STATE/vm-cooldown" ||
  bad "invalid env fallthrough: rc=$rc log=$(tr '\n' ' ' <"$T/cool-fallthrough.log")"
# libexec vm-cooldown applies when env and $STATE/vm-cooldown are absent.
rm -f "$T/state/vm-cooldown"
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/cool-libexec.log" 2>&1; rc=$?
[ "$rc" = 75 ] && grep -q "虚拟机刚停，冷却还剩" "$T/cool-libexec.log" && grep -q "（共 180 秒，来自 $T/vm-cooldown）" "$T/cool-libexec.log" &&
  ok "libexec vm-cooldown applies when env and \$STATE/vm-cooldown are absent" ||
  bad "libexec vm-cooldown source: rc=$rc log=$(tr '\n' ' ' <"$T/cool-libexec.log")"
# Boundary values: 0 disables cooldown, 3600 is accepted.
MAC_CI_VM_COOLDOWN=3600 HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/cool-max.log" 2>&1; rc=$?
[ "$rc" = 75 ] && grep -q "（共 3600 秒，来自 env MAC_CI_VM_COOLDOWN）" "$T/cool-max.log" &&
  ok "boundary MAC_CI_VM_COOLDOWN=3600 is accepted" ||
  bad "boundary 3600: rc=$rc log=$(tr '\n' ' ' <"$T/cool-max.log")"
MAC_CI_VM_COOLDOWN=0 HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/cool-zero.log" 2>&1; rc=$?
[ "$rc" = 0 ] && ok "boundary MAC_CI_VM_COOLDOWN=0 disables cooldown" ||
  bad "boundary 0: rc=$rc log=$(tr '\n' ' ' <"$T/cool-zero.log")"
# Invalid values (-1, 3601, abc) across all sources fall back to default 120.
echo $(($(date +%s) - 10)) >"$T/state/vm-last-stop"
echo 3601 >"$T/state/vm-cooldown"
echo abc >"$T/vm-cooldown"
MAC_CI_VM_COOLDOWN=-1 HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/cool-invalid.log" 2>&1; rc=$?
[ "$rc" = 75 ] && grep -q "虚拟机刚停，冷却还剩" "$T/cool-invalid.log" && grep -q "（共 120 秒，来自 default）" "$T/cool-invalid.log" &&
  ok "invalid values (-1, 3601, abc) across all sources fall back to default 120" ||
  bad "invalid fallback: rc=$rc log=$(tr '\n' ' ' <"$T/cool-invalid.log")"
echo $(($(date +%s) - 125)) >"$T/state/vm-last-stop"
MAC_CI_VM_COOLDOWN=-1 HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/cool-invalid-pass.log" 2>&1; rc=$?
[ "$rc" = 0 ] && ok "after invalid fallback to 120s, stop 125s ago is allowed" ||
  bad "invalid fallback 125s: rc=$rc log=$(tr '\n' ' ' <"$T/cool-invalid-pass.log")"
# File value 360: stop 200s ago is still in cooldown; stop 365s ago is allowed.
rm -f "$T/vm-cooldown"
echo 360 >"$T/state/vm-cooldown"
echo $(($(date +%s) - 200)) >"$T/state/vm-last-stop"
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/cool-360-wait.log" 2>&1; rc=$?
[ "$rc" = 75 ] && grep -q "虚拟机刚停，冷却还剩" "$T/cool-360-wait.log" && grep -q "（共 360 秒，来自 $T/state/vm-cooldown）" "$T/cool-360-wait.log" &&
  ok "file value 360 keeps a stop 200s ago in cooldown" ||
  bad "file value 360 at 200s: rc=$rc log=$(tr '\n' ' ' <"$T/cool-360-wait.log")"
echo $(($(date +%s) - 365)) >"$T/state/vm-last-stop"
HOME="$T/vm-home" TMPDIR="$T/vm-tmp" PATH="$T/vm-bin:$PATH" bash "$T/mac-ci-turn" --vm --wait 2 true >"$T/cool-360-pass.log" 2>&1; rc=$?
[ "$rc" = 0 ] && ok "file value 360 allows once 365s have passed" ||
  bad "file value 360 at 365s: rc=$rc log=$(tr '\n' ' ' <"$T/cool-360-pass.log")"
rm -f "$T/vm-cooldown"
clean_vm
[ ! -s "$T/fake/tart-forbidden.calls" ] &&
  ok "--vm never invoked tart list or tart get across all scenarios" ||
  bad "--vm invoked forbidden tart subcommands: $(tr '\n' ' ' <"$T/fake/tart-forbidden.calls")"

[ "$fail" = 0 ] && echo "ALL PASSED" || echo "SOME FAILED"
exit "$fail"
