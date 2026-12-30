#!/bin/bash
# Who goes first in mac-ci-turn's queue: short runs, turns that waited long
# enough, Moments, then first come; and nobody on battery. Runs turn.sh for real
# on a throwaway state directory, against stand-in turns and a stand-in pmset;
# about 80 s, on macOS (bash 3.2) and Linux.
#   bash scripts/mac-runner/test-turn-order.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/turn-order.XXXXXX")
PIDS=
# shellcheck disable=SC2086 # a list of PIDs
trap '[ -z "$PIDS" ] || kill $PIDS 2>/dev/null; rm -rf "$T"' EXIT
unset MAC_CI_MINUTES
S=$T/state
sed -e "s|^STATE=.*|STATE=$S|" -e "s|^LOCK=.*|LOCK=$T/lock|" -e "s|^CAP_FILE=.*|CAP_FILE=$T/slots|" \
  -e "s|^VM_BOOT_LOCK=.*|VM_BOOT_LOCK=$T/boot|" -e "s|^PMSET=.*|PMSET=$T/pmset|" -e "s|/usr/local/libexec/maple-mac-ci/|$T/|" "$HERE/turn.sh" >"$T/turn"
printf '#!/bin/bash\ncat "%s/power" 2>/dev/null\n' "$T" >"$T/pmset"
chmod +x "$T/pmset"
mkdir "$T/bin" # no real VM of this Mac is counted
printf '#!/bin/bash\nexit 1\n' >"$T/bin/pgrep"
chmod +x "$T/bin/pgrep"
PATH="$T/bin:$PATH"
power() { printf "Now drawing from '%s'\n -InternalBattery-0 (id=1)\t80%%; discharging\n" "$1" >"$T/power.new"; mv "$T/power.new" "$T/power"; }
mkdir "$T/other" "$T/moments"
git init -q "$T/moments"
git -C "$T/moments" remote add origin https://github.com/OA-Creation/moments-photo-memory.git
cd "$T/other" || exit 1
fail=0
check() { # description expected got
  if [ "$2" = "$3" ]; then echo "  ok    $1"; else echo "  FAIL  $1 (expected $2, got $3)"; fail=1; fi
}
reset() { # slots
  # shellcheck disable=SC2086
  [ -z "$PIDS" ] || { kill $PIDS; wait $PIDS; } 2>/dev/null
  PIDS=
  rm -rf "$S" "$T/log" "$T/order"
  mkdir "$S"
  echo "$1" >"$T/slots"
  echo 100 >"$S/local.seq"
}
stand_in() { # sets P to a live process named bash
  bash -c 'while :; do read -r -t 60 _ <>"$0"; done' "$T/fifo" &
  P=$!
  PIDS="$PIDS $P"
}
mkfifo "$T/fifo"
waiter() { # kind, minutes already waited, contents of its want file
  stand_in
  echo "$3" >"$S/want.$1.L$P"
  touch -t "$(date -v-"$2"M +%Y%m%d%H%M.%S 2>/dev/null || date -d "$2 minutes ago" +%Y%m%d%H%M.%S)" "$S/want.$1.L$P"
}
holder() { stand_in; mkdir "$S/hold.L$P"; echo "$1" >"$S/hold.L$P/mode"; }
turn() { # a turn that goes now or not at all: prints 0 (went) or 75 (someone is ahead)
  local rc=0
  bash "$T/turn" "$@" --wait 0 true >>"$T/log" 2>&1 || rc=$?
  echo "$rc"
}

echo "1. one place, one turn already waiting"
reset 1; waiter build 5 "50 3 1"
check "a short run passes a long one" 0 "$(turn --minutes 5)"
check "so does a medium one" 0 "$(turn --minutes 30)"
check "MAC_CI_MINUTES says the same" 0 "$(MAC_CI_MINUTES=5 turn)"
check "a run that says 31 minutes does not" 75 "$(turn --minutes 31)"
check "nor one that says nothing" 75 "$(turn)"
check "nor one that says nonsense" 75 "$(turn --minutes soon)"
reset 1; waiter build 5 "50 1 1"
check "a short run waits for a short one that came first" 75 "$(turn --minutes 1)"
check "a medium run waits for a short one" 75 "$(turn --minutes 20)"

echo "2. waiting 30 minutes ends the passing"
reset 1; waiter build 31 "50 3 1"
check "a short run no longer passes" 75 "$(turn --minutes 5)"
echo 3600 >"$S/max-wait"
check "max-wait=3600: it still does" 0 "$(turn --minutes 5)"
echo junk >"$S/max-wait"
check "an unreadable max-wait means 30 minutes" 75 "$(turn --minutes 5)"
reset 1; waiter build 5 "50 3 1"; echo 0 >"$S/max-wait"
check "max-wait=0: first come, first served" 75 "$(turn --minutes 5)"

echo "3. Moments goes first among runs of like length"
reset 1; waiter build 5 "50 3 1"
cd "$T/moments" || exit 1
check "a long Moments run passes a long one" 0 "$(turn)"
reset 1; waiter build 5 "50 1 1"
check "but not a short one" 75 "$(turn)"
reset 1; waiter build 31 "50 3 1"
check "nor one that has waited 30 minutes" 75 "$(turn)"
cd "$T/other" || exit 1
reset 1; waiter build 0 "900 3 0"
check "a long run lets a later long Moments run by" 75 "$(turn)"

echo "4. turns of the version before this one"
reset 1; waiter build 5 50
check "count as long: a short run passes" 0 "$(turn --minutes 5)"
check "and a long one does not" 75 "$(turn)"
reset 1; waiter build 31 50
check "and are not passed after 30 minutes" 75 "$(turn --minutes 5)"

echo "5. dead turns"
reset 1; waiter build 31 "50 1 0"; kill "$P"; wait "$P" 2>/dev/null
check "a turn that died waiting holds nobody up" 0 "$(turn)"
check "and its marker is cleared" "" "$(ls "$S" | grep '^want' || true)"

# One that gives up removes its file, perhaps just as another turn looks at it.
sed -n -e '/^age()/,/^}/p' -e '/^ahead()/,/^}/p' "$T/turn" >"$T/functions"
check "one that leaves while being looked at ends nobody's turn" "not ahead" "$(
  set -u
  . "$T/functions"
  WANT=$S/want.build.L1 MY_SEQ=5 MY_GROUP=3 MY_FIRST=1 MY_AGE=5 MAX_WAIT=1800
  touch "$WANT"
  if ahead "$S/gone"; then echo ahead; else echo "not ahead"; fi 2>&1
)"

echo "6. windows"
reset 2; holder window; waiter window 31 "50 3 1"
check "a window run past its limit, lane taken: a long build still goes" 0 "$(turn)"
check "but another window run does not" 75 "$(turn --window --minutes 5)"
reset 2; holder build; waiter window 31 "50 3 1"
check "lane free: the last place is kept for it" 75 "$(turn --minutes 5)"
reset 2; holder build; waiter window 5 "50 3 1"
check "before its limit a short build passes it" 0 "$(turn --minutes 5)"

echo "7. --alone and --vm"
reset 2; waiter alone 5 "50 3 1"
check "a short build passes a waiting --alone" 0 "$(turn --minutes 5)"
reset 2; waiter alone 31 "50 3 1"
check "not after 30 minutes" 75 "$(turn --minutes 5)"
reset 2; waiter build 31 "50 3 1"
check "--alone waits for a turn past its limit" 75 "$(turn --alone --minutes 5)"

echo "8. real turns: two past their limit, then short, medium, long"
reset 1; holder build
join() { bash "$T/turn" "${@:2}" sh -c "echo $1 >>'$T/order'" >>"$T/log" 2>&1 & JOINED="$JOINED $!"; sleep 0.5; }
JOINED=
join old1; join old2 --minutes 90
for f in "$S"/want.build.*; do touch -t 202001010000 "$f"; done
join long; join cancelled --minutes 1; c=${JOINED##* }; join medium --minutes 20; join short --minutes 5
kill -TERM "$c"
sleep 1.5
kill "$P"
# shellcheck disable=SC2086
wait $JOINED 2>/dev/null
check "order" "old1 old2 short medium long" "$(tr '\n' ' ' <"$T/order" | sed 's/ $//')"
check "nothing is left behind" "local.seq" "$(ls "$S")"

echo "9. on battery"
began() { [ -e "$T/ran" ] && echo ran || echo waiting; }
wants() { ls "$S" | grep -c '^want' || true; }
bg() { rm -f "$T/ran"; bash "$T/turn" "$@" touch "$T/ran" >"$T/bg.log" 2>&1 & BG=$!; }
age_of() { echo $(($(date +%s) - $(stat -c %Y "$1" 2>/dev/null || stat -f %m "$1"))); }
for kind in --build --window --alone --vm; do
  reset 2; power "Battery Power"; bg "$kind" --wait 0; sleep 2.5
  check "$kind --wait 0 waits past its limit" "waiting" "$(began)"
  check "it says so once" 1 "$(grep -c 在用电池，等插电 "$T/bg.log")"
  check "it holds no place, queue spot or boot lock" "local.seq" "$(ls "$S"; ls -d "$T/boot" 2>/dev/null)"
  power "AC Power"; wait "$BG"
  check "it runs once plugged in" "0 ran" "$? $(began)"
done
reset 1; power "Battery Power"; bg --wait 0; sleep 1.5; holder build; power "AC Power"; wait "$BG"
check "plugged in but busy: --wait counts again" "75 waiting" "$? $(began)"
reset 2; echo 1 >"$S/vm-max"; power "AC Power"; stand_in; mkdir "$S/hold-vm.L$P"
bg --vm --wait 20; sleep 2; power "Battery Power"; sleep 2; kill "$P"; sleep 1; power "AC Power"; wait "$BG"
check "a VM that stopped on battery starts no new cooldown" "0 ran" "$? $(began)"
reset 2; power "Battery Power"; bg; sleep 1.5
echo no >"$S/on-battery"; sleep 1.5
check "on-battery=no changes nothing" waiting "$(began)"
echo run >"$S/on-battery"; wait "$BG"
check "on-battery=run lets a waiting turn go" "0 ran" "$? $(began)"
check "and a new one at once" 0 "$(turn)"
for p in "UPS Power" "AC Power" "nonsense"; do
  reset 2; power "$p"; check "$p is mains power" 0 "$(turn)"
done
rm -f "$T/power"; check "so is no answer" 0 "$(turn)"
reset 2; power "Battery Power"; bg; sleep 1.5; kill -TERM "$BG"; wait "$BG"
check "cancelled while waiting: gone at once" "130 waiting local.seq" "$? $(began) $(ls "$S")"
reset 2; power "AC Power"; rm -f "$T/ran"
bash "$T/turn" sh -c "sleep 3; touch '$T/ran'" >"$T/bg.log" 2>&1 & BG=$!
sleep 1; power "Battery Power"; wait "$BG"
check "what is running goes on" "0 ran" "$? $(began)"

echo "10. unplugged while queueing"
reset 1; power "AC Power"; holder build; h=$P; JOINED=
join long --minutes 90; join medium --minutes 20; join short --minutes 5
power "Battery Power"; sleep 2.5
check "all leave the queue" 0 "$(wants)"
power "AC Power"; sleep 2; power "Battery Power"; sleep 2.5
check "plugged in for a moment: all leave again" "0 hold.L$h" "$(wants) $(ls "$S" | grep hold)"
kill "$h"; sleep 1; power "AC Power"
# shellcheck disable=SC2086
wait $JOINED
check "back on mains, short goes first" "short medium long" "$(tr '\n' ' ' <"$T/order" | sed 's/ $//')"
check "nothing is left behind" "local.seq" "$(ls "$S")"
reset 1; power "AC Power"; holder build; bg; sleep 3
power "Battery Power"; sleep 6; power "AC Power"; sleep 2.5
a=$(age_of "$S/want.build.L$BG")
check "battery time is not waiting time, time before it is (3-8 s of 11)" yes "$([ "$a" -ge 3 ] && [ "$a" -le 8 ] && echo yes || echo "$a")"
kill "$BG"; wait "$BG" 2>/dev/null

[ "$fail" = 0 ] && echo "ALL PASSED" || { cat "$T/log"; echo "SOME FAILED"; }
exit "$fail"
