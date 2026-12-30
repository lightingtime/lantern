#!/bin/bash
# Run the real queue against fake process names. Never inspect host processes.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d /tmp/mac-ci-owner.XXXXXX)
case "$T" in /tmp/mac-ci-owner.??????) ;; *) exit 1 ;; esac
trap 'rm -rf "$T"' EXIT
export T HOME="$T" TMPDIR="$T" PATH="$T:/usr/bin:/bin"
mkdir "$T/state"
echo 1 >"$T/slots"
cat >"$T/ps" <<'PS'
#!/bin/bash
# Fake ps, answering as macOS does: `stat ucomm` for a process, status 1 and
# silence for none, and a complaint for a PID over 99999 ($T/linux: no such
# limit). Fake PIDs are under 100, which no new process is ever given.
# $T/scan is what enumeration prints; flag files make probes fail.
if [ "$1" = -axo ]; then
  [ ! -e "$T/noscan" ] || { echo "ps: enumeration failed" >&2; exit 1; }
  case "$2" in user=,pid=,stat=,ucomm= | user=,pid=,stat=,comm=) cat "$T/scan" ;; *) echo "unexpected-scan $2" >>"$T/error" ;; esac
  exit 0
fi
if [ "$#" = 4 ] && [ "$1 $2 $3" = "-o ppid= -p" ]; then
  cat "$T/worker"
  exit
fi
pid=${2-}
case "$#:$1:${3-}:${4-}" in
  6:-p:-o:stat=) [ "$5" = -o ] || { echo unexpected-probe >>"$T/error"; exit 1; }; field=$6 state=1 ;;
  4:-p:-o:*) field=$4 state= ;;
  *) echo "unexpected-probe $*" >>"$T/error"; exit 1 ;;
esac
case "$field" in
  ucomm=) [ ! -e "$T/no-ucomm" ] || { echo "ps: ucomm: keyword not found" >&2; exit 1; } ;;
  comm=) ;;
  *) echo unexpected-field >>"$T/error"; exit 1 ;;
esac
say() { if [ -n "$state" ]; then printf '%-4s %s\n' "${2:-S}" "$1"; else printf '%s\n' "$1"; fi; }
case "$pid" in '' | *[!0-9]*) echo unexpected-pid >>"$T/error"; exit 1 ;; esac
if [ "$pid" -gt 99999 ]; then
  [ -e "$T/linux" ] || { echo "ps: process id too large: $pid" >&2; exit 1; }
  [ "$pid" != 400000 ] || { say bash; exit 0; }
  exit 1
fi
if [ "$pid" = "$(cat "$T/worker" 2>/dev/null)" ]; then
  [ ! -e "$T/worker-fails" ] || { echo "ps: cannot get process list" >&2; exit 1; }
  if [ "$field" = comm= ]; then say worker-alias; else say Runner.Worker; fi
  exit 0
fi
case "$pid" in
  11) say bash ;;
  12) say 'bash   ' ;; # macOS may pad the name
  13) exit 1 ;;        # no such process
  14) say bashful ;;
  15) say 'Runner.Worker   ' ;;
  16) say Runner.Worker.old ;;
  17) say mac-ci-turn ;; # a shebang launch on some systems
  18) if [ "$field" = comm= ]; then say turn-wrapper; else say bash; fi ;; # aliased argv[0]
  19) say bash Z ;;      # a zombie keeps its name
  20) say Runner.Worker Z+ ;;
  30) echo "ps: cannot get process list" >&2; exit 1 ;;
  31) exit 137 ;;
  32) ;;                 # success without a word
  *) # a script asking about itself
    [ ! -e "$T/noself" ] || exit 1
    say bash ;;
esac
PS
# Keep VM capacity full, so no boot watcher or real process scan can start.
printf '#!/bin/bash\necho 900010\n' >"$T/pgrep"
chmod +x "$T/ps" "$T/pgrep"
export MAC_CI_VM_MAX=1
sed -e "s|^PMSET=.*|PMSET=false|" -e "s|/tmp/maple-mac-ci.d|$T/state|g" -e "s|/tmp/maple-mac-ci.lock|$T/lock|g" \
    -e "s|/usr/local/libexec/maple-mac-ci/|$T/|g" -e "s|/tmp/mac-ci-vm-boot.lock|$T/boot|g" \
    "$here/turn.sh" >"$T/turn"
if grep -Eq '/tmp/(maple-mac-ci|mac-ci-vm-boot)|/usr/local/libexec/' "$T/turn"; then
  echo "Unredirected queue path" >&2
  exit 1
fi
# Intercept even a shell builtin before running the copied script.
echo 'kill() { echo unexpected-signal >>"$T/error"; return 1; }' >"$T/env"
export BASH_ENV="$T/env"
expect() {
  local rc=0
  bash "$T/turn" "${@:2}" --wait 0 true >"$T/log" 2>&1 || rc=$?
  if [ "$rc" != "$1" ] || [ -e "$T/error" ]; then
    cat "$T/log" >&2
    [ ! -e "$T/error" ] || cat "$T/error" >&2
    echo "Expected $1, got $rc" >&2
    exit 1
  fi
}
for id in L18 L11 L12 L17 15; do
  mkdir "$T/state/hold.$id"
  expect 75
  rmdir "$T/state/hold.$id"
done
mkdir "$T/state/hold.L13" "$T/state/hold-vm.L14" "$T/state/hold.16"
touch "$T/state/want.alone.L14" "$T/state/want.build.Linvalid"
expect 0
# Only the CI guard reaps CI markers, even ones whose owner is gone.
[ -d "$T/state/hold.16" ] || { echo "CI marker removed by a local turn" >&2; exit 1; }
# A probe that failed says nothing about the owner: the place stays taken.
rmdir "$T/state/hold.16"
for id in L30 L31 L32 30; do
  mkdir "$T/state/hold.$id"
  expect 75
  [ -d "$T/state/hold.$id" ] || { echo "hold.$id reclaimed after a failed probe" >&2; exit 1; }
  rmdir "$T/state/hold.$id"
done
# An ended holder gives its place up: a zombie, or a PID macOS cannot have.
for id in L19 20 L999999 999999; do
  mkdir "$T/state/hold.$id"
  expect 0
  rm -rf "$T/state/hold.$id" # CI markers are the guard's to remove
done
# "No such process" is not believed while ps cannot even see the caller.
mkdir "$T/state/hold.L13"
touch "$T/noself"
expect 75
rm "$T/noself"
[ -d "$T/state/hold.L13" ]
rmdir "$T/state/hold.L13"
# Local turns remove local stale markers. Only the CI guard reaps CI markers.
for marker in "$T/state"/hold*.L* "$T/state"/want.*; do
  [ ! -e "$marker" ] || { echo "Stale marker left: $marker" >&2; exit 1; }
done
mkdir "$T/boot"
date +%s >"$T/boot/started"
for pid in 11 18 30; do
  echo "$pid" >"$T/boot/pid"
  expect 75 --vm
  [ -d "$T/boot" ] || { echo "VM boot lock of $pid reclaimed" >&2; exit 1; }
done
for pid in 14 19 999999; do
  mkdir -p "$T/boot"
  date +%s >"$T/boot/started"
  echo "$pid" >"$T/boot/pid"
  expect 75 --vm
  [ ! -d "$T/boot" ] || { echo "VM boot lock of $pid not taken over" >&2; exit 1; }
done
unset BASH_ENV

# The four installed scripts each carry their own copy of the check.
cat >"$T/probe" <<'PROBE'
set -u
. "$T/functions"
check() { # expected status, pid, name
  local rc=0
  process_is "$2" "$3" || rc=$?
  [ "$rc" = "$1" ] || { echo "$SCRIPT: process_is $2 $3 gave $rc, expected $1 (field $PS_NAME)" >&2; exit 1; }
}
[ "$PS_NAME" = "$FIELD" ] || { echo "$SCRIPT: reads $PS_NAME, expected $FIELD" >&2; exit 1; }
check 0 11 bash
check 0 12 bash
check 0 15 Runner.Worker
check 1 13 bash
check 1 14 bash
check 1 16 Runner.Worker
check 1 19 bash
check 1 20 Runner.Worker
check 1 0123 bash
check 2 30 bash
check 2 31 bash
check 2 32 bash
if [ "$FIELD" = ucomm ]; then
  check 0 18 bash
  check 1 999999 bash
else
  check 0 400000 bash # Linux PIDs go past the macOS limit
fi
touch "$T/noself"
check 2 13 bash
rm "$T/noself"
PROBE
for SCRIPT in turn.sh guard.sh release.sh setup.sh; do
  export SCRIPT
  sed -n '/^PS_NAME=/,/^}/p' "$here/$SCRIPT" >"$T/functions"
  grep -q '^process_is()' "$T/functions" || { echo "$SCRIPT: no process_is with a PS_NAME" >&2; exit 1; }
  # Everywhere but Linux the field is ucomm; a Linux ps without it falls back.
  printf '#!/bin/bash\necho Darwin\n' >"$T/uname"
  chmod +x "$T/uname"
  FIELD=ucomm bash "$T/probe"
  printf '#!/bin/bash\necho Linux\n' >"$T/uname"
  touch "$T/no-ucomm" "$T/linux"
  FIELD=comm bash "$T/probe"
  rm "$T/uname" "$T/no-ucomm" "$T/linux"
  [ ! -e "$T/error" ] || { cat "$T/error" >&2; exit 1; }
done

# guard.sh and release.sh whole, under a stand-in worker: find it through a
# shell in between, take a place, keep it while probes fail, give it back.
printf '#!/bin/bash\ncase "$2" in hw.ncpu) echo 8 ;; *) echo "{ 0.0 0.0 0.0 }" ;; esac\n' >"$T/sysctl"
printf '#!/bin/bash\nexit 1\n' >"$T/pmset"
printf '#!/bin/bash\n' >"$T/ioreg"
chmod +x "$T/sysctl" "$T/pmset" "$T/ioreg"
for hook in guard release; do
  sed -e "s|^STATE=[^ ]*|STATE=$T/state|" -e "s|^LOCK=[^ ]*|LOCK=$T/lock|" -e "s|^CAP_FILE=.*|CAP_FILE=$T/slots|" \
    -e "s|__REPO__|test/r1|" -e "s|__REPO_ID__||" -e "s|__LANE__|build|" "$here/$hook.sh" >"$T/$hook"
  if grep -Eq '^(STATE|LOCK|CAP_FILE)=/(tmp/maple|usr)' "$T/$hook"; then
    echo "Unredirected $hook path" >&2
    exit 1
  fi
done
cat >"$T/worker-run" <<'WORKER'
set -u
echo $$ >"$T/worker"
export GITHUB_REPOSITORY=test/r1 GITHUB_EVENT_NAME=push RUNNER_NAME=r GITHUB_JOB=job
unset GITHUB_ENV
hook() { /bin/bash -c '/bin/bash "$1"; exit $?' _ "$T/$1" >>"$T/hook.log" 2>&1; }
die() { echo "$1" >&2; cat "$T/hook.log" >&2; exit 1; }
hook guard || die "guard failed"
[ -d "$T/state/hold.$$" ] || die "guard did not take a place for its worker: $(ls "$T/state")"
for id in 30 15 L11; do [ -d "$T/state/hold.$id" ] || die "guard cleared hold.$id"; done
for id in 13 20 999999 L14; do [ ! -d "$T/state/hold.$id" ] || die "guard kept the dead hold.$id"; done
[ ! -d "$T/lock" ] || die "guard kept the old lock of a dead PID"
touch "$T/worker-fails"
hook release
[ -d "$T/state/hold.$$" ] || die "release gave the place back on a failed probe"
rm "$T/worker-fails"
hook release
[ ! -d "$T/state/hold.$$" ] || die "release did not give the place back"
WORKER
rm -rf "$T/state" "$T/lock"
mkdir "$T/state" "$T/lock"
echo 4 >"$T/slots"
echo 999999 >"$T/lock/pid"
for id in 30 15 L11 13 20 999999 L14; do
  mkdir "$T/state/hold.$id"
  echo build >"$T/state/hold.$id/mode"
done
bash "$T/worker-run" &
run=$!
waited=0
while kill -0 "$run" 2>/dev/null; do
  [ "$waited" -lt 30 ] || { cat "$T/hook.log" >&2; echo "guard is still waiting after 30 s" >&2; kill "$run"; exit 1; }
  sleep 1
  waited=$((waited + 1))
done
wait "$run"
rm "$T/worker"
[ ! -e "$T/error" ] || { cat "$T/error" >&2; exit 1; }

# setup.sh: the oldest lock has no PID. Run its functions on temporary paths.
sed -n '/^STATE=\/tmp\/maple-mac-ci.d/,/^show_holders()/p' "$here/setup.sh" | sed '$d' |
  sed -e "s|/tmp/maple-mac-ci.d|$T/state|g" -e "s|/tmp/maple-mac-ci.lock|$T/lock|g" >"$T/setup-functions"
if grep -q '/tmp/maple-mac-ci' "$T/setup-functions"; then
  echo "Unredirected setup path" >&2
  exit 1
fi
# Run them as setup.sh does, with its own shell options and ERR trap.
{ grep -E '^set -Eeuo pipefail$' "$here/setup.sh" && grep -E "^trap .* ERR$" "$here/setup.sh"; } >"$T/strict"
cat >"$T/legacy" <<'LEGACY'
. "$T/strict"
CI_USER=macci
sudo() { [ "$1" != "${SUDO_FAILS:-}" ] || return 1; "$@"; }
slug() { echo "$1" | tr '/' '_'; }
. "$T/setup-functions"
printf '%s %s S bash\n' "$CI_USER" "$$" >"$T/scan"
[ -z "${WORKER_LINE:-}" ] || printf '%s\n' "$WORKER_LINE" >>"$T/scan"
[ -z "${EMPTY_SCAN:-}" ] || : >"$T/scan"
clear_dead_lock >/dev/null
LEGACY
legacy() { # expected: kept | cleared, then why
  mkdir -p "$T/lock"
  echo 'runner OA-Creation/lantern' >"$T/lock/owner"
  bash "$T/legacy"
  local got=cleared
  [ ! -d "$T/lock" ] || got=kept
  [ "$got" = "$1" ] || { echo "Legacy lock $got, expected $1: $2" >&2; exit 1; }
  rm -rf "$T/lock"
}
rm -rf "$T/state"
mkdir "$T/state"
# A want file left by another repository, whose PID the worker now has.
echo OA-Creation_other >"$T/state/want.build.15"
WORKER_LINE='macci 15 S Runner.Worker   ' legacy kept "a worker, with a leftover want file"
rm "$T/state/want.build.15"
WORKER_LINE='macci 15 S Runner.Worker' legacy kept "a worker"
touch "$T/noscan"
legacy kept "enumeration failed"
rm "$T/noscan"
EMPTY_SCAN=1 legacy kept "enumeration printed nothing"
WORKER_LINE='other 15 S Runner.Worker' legacy cleared "no worker of the CI user"
WORKER_LINE='macci 16 S Runner.Worker.old' legacy cleared "no worker"
WORKER_LINE='macci 20 Z Runner.Worker' legacy cleared "the only worker is a zombie"
# A recorded PID, and setup's own sweep of places: a failed probe keeps them.
mkdir "$T/lock"
echo 30 >"$T/lock/pid"
mkdir "$T/state/hold.30" "$T/state/hold.L31" "$T/state/hold.13" "$T/state/hold.L19" "$T/state/hold.999999"
bash "$T/legacy" 2>"$T/stderr"
[ -d "$T/lock" ] && [ -d "$T/state/hold.30" ] && [ -d "$T/state/hold.L31" ] ||
  { echo "setup reclaimed after a failed probe" >&2; exit 1; }
for id in 13 L19 999999; do
  [ ! -d "$T/state/hold.$id" ] || { echo "setup left the dead hold.$id" >&2; exit 1; }
done
# Finding a dead owner is not an error; a command that does fail still is.
[ ! -s "$T/stderr" ] || { cat "$T/stderr" >&2; echo "setup complained while clearing dead places" >&2; exit 1; }
mkdir "$T/state/hold.13"
if SUDO_FAILS=rm bash "$T/legacy" 2>"$T/stderr"; then echo "setup ignored a failed removal" >&2; exit 1; fi
grep -q '意外停下' "$T/stderr" || { echo "setup's ERR trap did not report a failed removal" >&2; exit 1; }
[ ! -e "$T/error" ] || { cat "$T/error" >&2; exit 1; }
echo "Slot owner checks passed"
