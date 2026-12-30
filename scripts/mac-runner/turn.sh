#!/bin/bash
# mac-ci-turn: run something heavy by hand on maple's Mac, in the same queue
# as the CI jobs.
#
#   mac-ci-turn [--build|--window|--alone|--vm [--vm-name NAME]] [--minutes N] [--wait SECONDS] <command> [args...]
#   mac-ci-turn --help | -h    print this text and exit; takes no place
#
# The self-hosted runners (scripts/mac-runner) share the Mac through places in
# /tmp/maple-mac-ci.d; guard.sh gives them to jobs: at most CAP at a time
# (file `slots`, default 2), at most one of them with a window. By default
# (--build) this takes one build place for a headless build, unit test or
# script, so up to CAP builds (or 1 window + CAP-1 builds) may run side by
# side. With --window it takes the single window place (at most one globally),
# for a real window, GUI test or simulator run. With --alone it takes the whole
# Mac, for a timing that nothing may disturb. With --vm it takes one Tart VM
# place (at most VM_CAP at a time, 1–9, priority: env MAC_CI_VM_MAX >
# /tmp/maple-mac-ci.d/vm-max > /usr/local/libexec/maple-mac-ci/vms > default 2):
# it acquires the machine-wide VM boot lock (/tmp/mac-ci-vm-boot.lock) before
# counting live `tart run` processes (via pgrep -f, never invoking `tart list`
# or `tart get` so DiskImages2 shared locks on ASIF disks are never taken),
# lingering Virtualization.framework VirtualMachine XPC processes (all but
# those known to run Linux, see vm_is_linux), and concurrent --vm holds, and enforces a VM_COOLDOWN pause (0–3600 s,
# priority: env MAC_CI_VM_COOLDOWN > /tmp/maple-mac-ci.d/vm-cooldown >
# /usr/local/libexec/maple-mac-ci/vm-cooldown > default 120) triggered only
# by VM stops (recorded in /tmp/maple-mac-ci.d/vm-last-stop when a --vm hold
# ends, a VZ launch fails, or the in-use count drops while waiting; ~/.tart/vms
# file mtimes are ignored). Always pass --vm-name NAME with --vm so the boot lock
# is released as soon as `tart ip NAME` answers on SSH port 22 (otherwise the
# lock stays held until the command exits or VM_BOOT_TIMEOUT=180 s). If the
# command exits non-zero with VZErrorDomain Code=1 / Internal Virtualization
# error, --vm checks DiskImages2 logs for an exclusive lock (retrying once
# after VM_LOCK_RETRY_DELAY=30 s while keeping the boot lock), and otherwise
# records a stop timestamp and exits 75 so callers can re-queue.
# --vm does not consume build/window slots, but waits when an --alone run is
# active or queued ahead. In every mode it goes ahead of
# waiting CI jobs, waits for runs in its way to finish (by default as long as
# it takes; with --wait, it gives up after that many seconds and exits 75),
# runs the command, and gives the place back when the command ends or this
# script is interrupted. If it is killed outright, the guards and later turns
# notice that its process is gone.
#
# Say how long the command should take with --minutes N (or MAC_CI_MINUTES=N,
# which an older mac-ci-turn ignores): of the turns waiting, short ones (up to
# 10 minutes) go first, then medium ones (up to 30), then long ones and those
# that do not say. Within one of these groups the Moments repository goes
# first, then whoever came first. A turn that has waited 30 minutes goes ahead
# of all that have not, so none is passed over for ever; the file
# /tmp/maple-mac-ci.d/max-wait changes that limit (seconds; 0 is plain first
# come, first served). Nothing running is ever stopped.
#
# On battery no turn starts: each leaves the queue, so it holds up nobody, and
# takes its old place again once the Mac is on mains power. That time counts
# neither for --wait (so even --wait 0 waits for power) nor for the 30 minutes.
# What is already running goes on. `echo run >/tmp/maple-mac-ci.d/on-battery`
# lets turns start on battery, waiting ones included; removing it ends that.
#
# setup.sh installs it as /usr/local/bin/mac-ci-turn. Its process name is bash.
set -u
FAKE= # test-guard.sh only
STATE=/tmp/maple-mac-ci.d
LOCK=/tmp/maple-mac-ci.lock
CAP_FILE=/usr/local/libexec/maple-mac-ci/slots
VM_CAP_FILE=/usr/local/libexec/maple-mac-ci/vms
VM_MAX_FILE=$STATE/vm-max
VM_COOLDOWN_FILE=/usr/local/libexec/maple-mac-ci/vm-cooldown
VM_COOLDOWN_STATE_FILE=$STATE/vm-cooldown
VM_BOOT_LOCK=/tmp/mac-ci-vm-boot.lock
VM_CAP=2
VM_CAP_SRC=default
VM_COOLDOWN=120
VM_COOLDOWN_DEFAULT=$VM_COOLDOWN
VM_COOLDOWN_SRC=default
VM_BOOT_TIMEOUT=180
VM_LOCK_RETRY_DELAY=30
VM_LAST_STOP=$STATE/vm-last-stop
STALE_AFTER=1800
MAX_WAIT_FILE=$STATE/max-wait
MAX_WAIT_DEFAULT=1800
ON_BATTERY_FILE=$STATE/on-battery
PMSET=pmset
POWER_SETTLE=3 # seconds for every waiting turn to be back in the queue
WAIT=
MINUTES=${MAC_CI_MINUTES:-}
VM_NAME=
KIND=build
while :; do
  case "${1:-}" in
    --build) KIND=build; shift ;;
    --window) KIND=window; shift ;;
    --alone) KIND=alone; shift ;;
    --vm) KIND=vm; shift ;;
    --vm-name) VM_NAME=${2:?--vm-name needs a VM name}; shift 2 ;;
    --minutes) MINUTES=${2:?--minutes needs a number of minutes}; shift 2 ;;
    --wait) WAIT=${2:?--wait needs a number of seconds}; shift 2 ;;
    --help | -h) sed -n '2,/^set -u$/{/^#/p;}' "$0"; exit 0 ;;
    *) break ;;
  esac
done
[ $# -gt 0 ] || { sed -n '2,6p' "$0"; exit 64; }
# This turn's place in the order: its length group, then 0 for Moments.
MY_GROUP=3
MY_FIRST=1
case "$MINUTES" in
  '') ;;
  [0-9] | [0-9][0-9] | [0-9][0-9][0-9] | [0-9][0-9][0-9][0-9])
    if [ "$MINUTES" -le 10 ]; then MY_GROUP=1; elif [ "$MINUTES" -le 30 ]; then MY_GROUP=2; fi
    ;;
  *) echo "mac-ci-turn: '$MINUTES' is not a whole number of minutes; queueing as a long run" >&2 ;;
esac
repo=$(git config --get remote.origin.url 2>/dev/null)
case "${repo##*[/:]}" in moments-photo-memory | moments-photo-memory.git) MY_FIRST=0 ;; esac
resolve_cap() { # read again on every look at the queue, so a change reaches waiting turns
  CAP=$(cat "$CAP_FILE" 2>/dev/null)
  case "$CAP" in [1-9] | [1-9][0-9]) ;; *) CAP=2 ;; esac
}
resolve_vm_cap() {
  local v
  VM_CAP=2
  VM_CAP_SRC=default
  v=$(printf %s "${MAC_CI_VM_MAX:-}" | tr -d '[:space:]')
  case "$v" in
    [1-9]) VM_CAP=$v; VM_CAP_SRC="env MAC_CI_VM_MAX"; return 0 ;;
  esac
  v=$(cat "$VM_MAX_FILE" 2>/dev/null | tr -d '[:space:]')
  case "$v" in
    [1-9]) VM_CAP=$v; VM_CAP_SRC="$VM_MAX_FILE"; return 0 ;;
  esac
  v=$(cat "$VM_CAP_FILE" 2>/dev/null | tr -d '[:space:]')
  case "$v" in
    [1-9]) VM_CAP=$v; VM_CAP_SRC="$VM_CAP_FILE"; return 0 ;;
  esac
}
resolve_vm_cap
valid_vm_cooldown() {
  case "$1" in
    0 | [1-9] | [1-9][0-9] | [1-9][0-9][0-9] | [1-9][0-9][0-9][0-9])
      [ "$1" -le 3600 ]
      ;;
    *) return 1 ;;
  esac
}
resolve_vm_cooldown() {
  local v
  VM_COOLDOWN=$VM_COOLDOWN_DEFAULT
  VM_COOLDOWN_SRC=default
  v=$(printf %s "${MAC_CI_VM_COOLDOWN:-}" | tr -d '[:space:]')
  if valid_vm_cooldown "$v"; then
    VM_COOLDOWN=$v
    VM_COOLDOWN_SRC="env MAC_CI_VM_COOLDOWN"
    return 0
  fi
  v=$(cat "$VM_COOLDOWN_STATE_FILE" 2>/dev/null | tr -d '[:space:]')
  if valid_vm_cooldown "$v"; then
    VM_COOLDOWN=$v
    VM_COOLDOWN_SRC="$VM_COOLDOWN_STATE_FILE"
    return 0
  fi
  v=$(cat "$VM_COOLDOWN_FILE" 2>/dev/null | tr -d '[:space:]')
  if valid_vm_cooldown "$v"; then
    VM_COOLDOWN=$v
    VM_COOLDOWN_SRC="$VM_COOLDOWN_FILE"
    return 0
  fi
}
resolve_vm_cooldown

ME=L$$
WANT=$STATE/want.$KIND.$ME
HOLD=$STATE/hold.$ME
[ "$KIND" = vm ] && HOLD=$STATE/hold-vm.$ME
MY_SEQ=
IN_MUTEX=0
HELD_VM=0
HELD_BOOT_LOCK=0
PREV_VM_USED=
VM_TART_RUNNING=0
VM_BOOT_WATCHER_PID=
VM_RETRY_SLEEP_PID=
VM_OUT_DIR=
VM_TEE_PIDS=
VM_LAST_VZ_ERR=0
WHO=
age() {
  local m
  m=$(stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null) # GNU first: its -f prints something else
  case "$m" in '' | *[!0-9]*) echo 0 ;; *) echo $(($(date +%s) - m)) ;; esac
}
# Installed as a standalone script. ucomm is the kernel's own name for the
# process; macOS comm follows argv[0], which a launcher can set to anything.
# Only a Linux ps may lack ucomm, and its comm is the kernel's name too.
PS_NAME=ucomm
if [ "$(uname -s)" = Linux ] && ! ps -p $$ -o ucomm= >/dev/null 2>&1; then PS_NAME=comm; fi
# 0: the PID has that name. 1: confirmed ended, or another name. 2: the probe
# failed; nothing may be reclaimed on that. (`trap - ERR` keeps setup.sh from
# reporting a probe that may fail as the script stopping.)
process_is() {
  local out stat name err rc=0
  case "$1" in '' | 0* | *[!0-9]*) return 1 ;; esac
  if out=$(trap - ERR; ps -p "$1" -o stat= -o "$PS_NAME=" 2>/dev/null); then
    out=${out#"${out%%[! ]*}"}
    stat=${out%% *}
    name=${out#"$stat"}
    name=${name#"${name%%[! ]*}"}
    name=${name%"${name##*[! ]}"}
    # A zombie keeps its name: it ended, its parent has not collected it yet.
    case "$stat" in Z*) return 1 ;; esac
    case "$name" in
      '') return 2 ;;
      "$2") return 0 ;;
      mac-ci-turn) [ "$2" = bash ] && return 0; return 1 ;; # Linux shebang launch
      *) return 1 ;;
    esac
  else
    rc=$?
  fi
  # ps says "no such process" with status 1 and no output; macOS says of a PID
  # over its limit that it is too large (Linux PIDs go further and are just
  # looked up). Believe either only if asking again agrees and ps can still see
  # this script.
  [ "$rc" = 1 ] && [ -z "$out" ] || return 2
  rc=0
  err=$(trap - ERR; ps -p "$1" -o stat= -o "$PS_NAME=" 2>&1) || rc=$?
  [ "$rc" = 1 ] || return 2
  case "$err" in '' | *"process id too large"*) ;; *) return 2 ;; esac
  ps -p $$ -o "$PS_NAME=" >/dev/null 2>&1 || return 2
  return 1
}
WORKER_NAME=Runner.Worker
[ -z "$FAKE" ] || WORKER_NAME=bash # test-guard.sh runs its stand-in with bash
not_gone() { # a failed probe counts as still there
  local rc=0
  process_is "$1" "$2" || rc=$?
  [ "$rc" != 1 ]
}
live() {
  local id=${1##*.}
  [ -e "$1" ] || return 1
  case "$id" in
    u*) [ "$(age "$1")" -le "$STALE_AFTER" ] ;;
    L*) not_gone "${id#L}" bash ;;
    *) not_gone "$id" "$WORKER_NAME" ;;
  esac
}
mkdir -p "$STATE" 2>/dev/null && chmod 1777 "$STATE" 2>/dev/null
MUTEX=$STATE/mutex
enter() {
  local n=0
  until mkdir "$MUTEX" 2>/dev/null; do
    n=$((n + 1))
    # A guard that died inside its critical section: the guards clear it after
    # 20 s; this script may not be allowed to, so it only stops waiting for it.
    if [ "$n" -gt 150 ]; then rmdir "$MUTEX" 2>/dev/null; return 0; fi
    sleep 0.2
  done
  IN_MUTEX=1
}
leave() {
  if [ "$IN_MUTEX" = 1 ]; then
    rmdir "$MUTEX" 2>/dev/null
    IN_MUTEX=0
  fi
}
reap_local() {
  local d
  for d in "$STATE"/hold.L* "$STATE"/hold-vm.L* "$STATE"/want.*.L* "$STATE"/want-excl.L*; do
    [ -e "$d" ] || continue
    live "$d" || rm -rf "$d" 2>/dev/null
  done
}
record_vm_stop() {
  local ts=${1:-$(date +%s)} cur
  cur=$(cat "$VM_LAST_STOP" 2>/dev/null)
  case "$cur" in '' | *[!0-9]*) cur=0 ;; esac
  [ "$ts" -gt "$cur" ] || return 0
  if printf '%s\n' "$ts" 2>/dev/null >"$VM_LAST_STOP"; then
    chmod 666 "$VM_LAST_STOP" 2>/dev/null
  fi
}
reap_vm_boot_lock() {
  [ -d "$VM_BOOT_LOCK" ] || return 0
  local pid started now lock_age owner reason=
  pid=$(cat "$VM_BOOT_LOCK/pid" 2>/dev/null)
  started=$(cat "$VM_BOOT_LOCK/started" 2>/dev/null)
  owner=$(cat "$VM_BOOT_LOCK/owner" 2>/dev/null)
  now=$(date +%s)
  case "$started" in
    '' | *[!0-9]*) lock_age=$(age "$VM_BOOT_LOCK") ;;
    *) lock_age=$((now - started)) ;;
  esac
  case "$pid" in
    '' | *[!0-9]*)
      [ "$lock_age" -ge 5 ] && reason="no pid, age ${lock_age}s"
      ;;
    *)
      if ! not_gone "$pid" bash; then
        reason="pid $pid gone or reused"
      elif [ "$lock_age" -gt $((VM_BOOT_TIMEOUT + 60)) ]; then
        reason="expired after ${lock_age}s"
      fi
      ;;
  esac
  if [ -n "$reason" ]; then
    echo "mac-ci-turn: taking over stale VM boot lock (${owner:-unknown}, $reason)" >&2
    rm -rf "$VM_BOOT_LOCK" 2>/dev/null
  fi
}
acquire_vm_boot_lock() { # $1: command name
  reap_vm_boot_lock
  if mkdir "$VM_BOOT_LOCK" 2>/dev/null; then
    HELD_BOOT_LOCK=1
    printf '%s\n' "$$" >"$VM_BOOT_LOCK/pid" 2>/dev/null
    printf '%s\n' "$(date +%s)" >"$VM_BOOT_LOCK/started" 2>/dev/null
    printf '%s\n' "local $(id -un) mac-ci-turn: ${VM_NAME:-$1}" >"$VM_BOOT_LOCK/owner" 2>/dev/null
    chmod 777 "$VM_BOOT_LOCK" 2>/dev/null
    chmod 666 "$VM_BOOT_LOCK/pid" "$VM_BOOT_LOCK/started" "$VM_BOOT_LOCK/owner" 2>/dev/null
    return 0
  fi
  return 1
}
release_vm_boot_lock() {
  [ "$HELD_BOOT_LOCK" = 1 ] || return 0
  HELD_BOOT_LOCK=0
  local pid
  pid=$(cat "$VM_BOOT_LOCK/pid" 2>/dev/null)
  if [ "$pid" = "$$" ]; then
    rm -rf "$VM_BOOT_LOCK" 2>/dev/null
  fi
}
stop_vm_boot_watcher() {
  if [ -n "$VM_BOOT_WATCHER_PID" ]; then
    kill "$VM_BOOT_WATCHER_PID" 2>/dev/null
    wait "$VM_BOOT_WATCHER_PID" 2>/dev/null
    VM_BOOT_WATCHER_PID=
  fi
}
vm_boot_watcher() { # $1: owner pid
  local owner_pid=$1 boot_start now ip spid=
  trap '[ -n "$spid" ] && kill "$spid" 2>/dev/null; exit 0' INT TERM HUP
  boot_start=$(date +%s)
  while :; do
    sleep 2 &
    spid=$!
    wait "$spid" 2>/dev/null
    spid=
    [ "$(cat "$VM_BOOT_LOCK/pid" 2>/dev/null)" = "$owner_pid" ] || return 0
    if [ -n "$VM_NAME" ] && command -v tart >/dev/null 2>&1; then
      ip=$(tart ip "$VM_NAME" 2>/dev/null | head -1 | tr -d '[:space:]')
      if [ -n "$ip" ] && nc -z -G 2 "$ip" 22 >/dev/null 2>&1; then
        echo "mac-ci-turn: VM $VM_NAME SSH ready ($ip:22); releasing boot lock" >&2
        if [ "$(cat "$VM_BOOT_LOCK/pid" 2>/dev/null)" = "$owner_pid" ]; then
          rm -rf "$VM_BOOT_LOCK" 2>/dev/null
        fi
        return 0
      fi
    fi
    now=$(date +%s)
    if [ $((now - boot_start)) -ge "$VM_BOOT_TIMEOUT" ]; then
      echo "mac-ci-turn: VM boot lock timed out after ${VM_BOOT_TIMEOUT}s; releasing boot lock (command keeps running)" >&2
      if [ "$(cat "$VM_BOOT_LOCK/pid" 2>/dev/null)" = "$owner_pid" ]; then
        rm -rf "$VM_BOOT_LOCK" 2>/dev/null
      fi
      return 0
    fi
  done
}
vm_tart_probe() { # sets VM_TART_RUNNING
  VM_TART_RUNNING=0
  command -v tart >/dev/null 2>&1 || return 0
  command -v pgrep >/dev/null 2>&1 || return 0
  # Count only processes whose argv[0] is bare `tart` or `<path>/tart` followed
  # by the `run` subcommand; never call `tart list`/`tart get`, which invoke
  # `diskutil image info` on ASIF disks and take DiskImages2 shared locks.
  VM_TART_RUNNING=$(pgrep -f '^([^[:space:]]*/)?tart[[:space:]]+run([[:space:]]|$)' 2>/dev/null | awk 'NF { n++ } END { print n + 0 }')
  case "$VM_TART_RUNNING" in '' | *[!0-9]*) VM_TART_RUNNING=0 ;; esac
}
vm_has_disk_lock_error() {
  command -v log >/dev/null 2>&1 || return 1
  log show --last 2m --style compact --predicate 'subsystem == "com.apple.DiskImages2"' 2>/dev/null | grep -qi "exclusive lock"
}
run_vm_once() { # runs "$@" with FIFO tee; sets status and VM_LAST_VZ_ERR
  local t1 t2
  VM_LAST_VZ_ERR=0
  VM_OUT_DIR=$(mktemp -d "${TMPDIR:-/tmp}/mac-ci-turn-vm.XXXXXX" 2>/dev/null || true)
  if [ -n "$VM_OUT_DIR" ] && mkfifo "$VM_OUT_DIR/out.fifo" "$VM_OUT_DIR/err.fifo" 2>/dev/null; then
    tee "$VM_OUT_DIR/out.log" <"$VM_OUT_DIR/out.fifo" &
    t1=$!
    tee "$VM_OUT_DIR/err.log" <"$VM_OUT_DIR/err.fifo" >&2 &
    t2=$!
    VM_TEE_PIDS="$t1 $t2"
    "$@" >"$VM_OUT_DIR/out.fifo" 2>"$VM_OUT_DIR/err.fifo"
    status=$?
    wait "$t1" "$t2" 2>/dev/null
    VM_TEE_PIDS=
    if [ "$status" -ne 0 ] && grep -qE 'VZErrorDomain Code=1|Internal Virtualization error' "$VM_OUT_DIR/out.log" "$VM_OUT_DIR/err.log" 2>/dev/null; then
      VM_LAST_VZ_ERR=1
    fi
    rm -rf "$VM_OUT_DIR" 2>/dev/null
    VM_OUT_DIR=
  else
    "$@"
    status=$?
  fi
}
# 0 only when VirtualMachine XPC helper $1 certainly runs Linux: it holds a Linux
# kernel (vmlinuz) open and nothing a macOS guest has (its AVPLock, or Tart's
# nvram.bin; a macOS guest may have a vmlinuz open in a shared folder).
# Anything else, a missing or failing lsof included, is not known to be Linux.
vm_is_linux() {
  local files
  files=$(lsof -nPw -a -p "$1" -Fn 2>/dev/null) || return 1
  printf '%s\n' "$files" | awk '
    /^n.*\/vmlinuz(-[^\/]*)?$/ { linux = 1 }
    /^n.*(\.AVPLock|\/nvram\.bin)$/ { mac = 1 }
    END { exit !(linux && !mac) }'
}
vm_xpc_count() {
  # Only count VirtualMachine XPC helpers, not AppleVirtualPlatformIdentity vzplugins.
  # The limit is for macOS guests: a Linux VM of another app (the Claude desktop
  # app keeps one running) takes no place.
  command -v pgrep >/dev/null 2>&1 || { echo 0; return; }
  local n=0 pid
  for pid in $(pgrep -f 'com.apple.Virtualization.VirtualMachine.xpc/Contents/MacOS/com.apple.Virtualization.VirtualMachine' 2>/dev/null); do
    vm_is_linux "$pid" || n=$((n + 1))
  done
  echo "$n"
}
resolve_max_wait() { # one value for every turn, so read from a file, not the environment
  MAX_WAIT=$(cat "$MAX_WAIT_FILE" 2>/dev/null)
  case "$MAX_WAIT" in '' | *[!0-9]* | ??????*) MAX_WAIT=$MAX_WAIT_DEFAULT ;; esac
  MY_AGE=$(age "$WANT")
}
# Does the live turn behind want file $1 go before this one? Its file holds
# "sequence group first"; an older mac-ci-turn writes the sequence alone, which
# counts as a long run. (An older one reading ours goes by the files' times.)
ahead() {
  # A turn that gives up may remove its file at any moment.
  local seq='' group='' first='' mine=1 theirs=1
  read -r seq group first 2>/dev/null <"$1"
  [ -e "$1" ] || return 1 # -ot would call a missing file older
  [ "$MY_AGE" -lt "$MAX_WAIT" ] || mine=0
  [ "$(age "$1")" -lt "$MAX_WAIT" ] || theirs=0
  [ "$theirs" = "$mine" ] || { [ "$theirs" = 0 ]; return; }
  if [ "$mine" = 1 ]; then
    case "$group" in 1 | 2) ;; *) group=3 ;; esac
    [ "$group" = "$MY_GROUP" ] || { [ "$group" -lt "$MY_GROUP" ]; return; }
    [ "$first" = 0 ] || first=1
    [ "$first" = "$MY_FIRST" ] || { [ "$first" = 0 ]; return; }
  fi
  case "$MY_SEQ:$seq" in
    :* | *: | *:*[!0-9]*) [ "$1" -ot "$WANT" ] ;;
    *) [ "$seq" -lt "$MY_SEQ" ] ;;
  esac
}
busy() { # $1: tart running count, $2: Virtualization XPC count; sets WHO
  local vm_tart=${1:-0} vm_xpc=${2:-0}
  local d out= n_build=0 n_window=0 n_alone=0 n_vm=0 running=0 free mode
  local e_alone=0 e_window=0 e_build=0 e_vm=0 need_win=0 vm_used=0 vm_free=0
  local now=0 last_stop=0 elapsed=0 cool_left=0
  for d in "$STATE"/hold.*; do
    [ "$d" = "$STATE/hold.$ME" ] && continue
    live "$d" || continue
    mode=$(cat "$d/mode" 2>/dev/null)
    case "$mode" in
      build | shared)
        n_build=$((n_build + 1))
        [ "$KIND" = alone ] && out="$out$(cat "$d/owner" 2>/dev/null || echo "${d##*.}"); "
        ;;
      window)
        n_window=$((n_window + 1))
        case "$KIND" in
          window | alone) out="$out$(cat "$d/owner" 2>/dev/null || echo "${d##*.}"); " ;;
        esac
        ;;
      *)
        n_alone=$((n_alone + 1))
        out="$out$(cat "$d/owner" 2>/dev/null || echo "${d##*.}"); "
        ;;
    esac
  done
  for d in "$STATE"/hold-vm.*; do
    [ "$d" = "$STATE/hold-vm.$ME" ] && continue
    live "$d" || continue
    n_vm=$((n_vm + 1))
    [ "$KIND" = alone ] && out="$out$(cat "$d/owner" 2>/dev/null || echo "${d##*.}"); "
  done
  if [ -d "$LOCK" ]; then
    n_alone=$((n_alone + 1))
    out="$out$(cat "$LOCK/owner" 2>/dev/null || echo 'an old lock'); "
  fi
  running=$((n_build + n_window + n_alone))
  resolve_cap
  free=$((CAP - running))
  [ -z "$out" ] && [ "$KIND" != alone ] && [ "$KIND" != vm ] && [ "$free" -le 0 ] && out="$running jobs running, $CAP at most; "
  if [ "$KIND" = vm ]; then
    resolve_vm_cap
    resolve_vm_cooldown
    now=$(date +%s)
    vm_used=$vm_tart
    [ "$vm_xpc" -gt "$vm_used" ] && vm_used=$vm_xpc
    [ "$n_vm" -gt "$vm_used" ] && vm_used=$n_vm
    if [ -n "$PREV_VM_USED" ] && [ "$vm_used" -lt "$PREV_VM_USED" ]; then
      record_vm_stop "$now"
    fi
    PREV_VM_USED=$vm_used
    vm_free=$((VM_CAP - vm_used))
    [ -z "$out" ] && [ "$vm_free" -le 0 ] && out="$vm_used VMs in use (tart=$vm_tart, xpc=$vm_xpc, holds=$n_vm), limit $VM_CAP (from $VM_CAP_SRC); "
    last_stop=$(cat "$VM_LAST_STOP" 2>/dev/null)
    case "$last_stop" in '' | *[!0-9]*) last_stop=0 ;; esac
    if [ "$VM_COOLDOWN" -gt 0 ] && [ "$last_stop" -gt 0 ]; then
      elapsed=$((now - last_stop))
      if [ "$elapsed" -lt "$VM_COOLDOWN" ]; then
        cool_left=$((VM_COOLDOWN - elapsed))
        [ "$cool_left" -gt "$VM_COOLDOWN" ] && cool_left=$VM_COOLDOWN
        out="${out}虚拟机刚停，冷却还剩 ${cool_left} 秒（共 ${VM_COOLDOWN} 秒，来自 ${VM_COOLDOWN_SRC}）; "
      fi
    fi
  fi

  # Local turns ahead of this one (see ahead) go first. A waiting --alone holds
  # off all those behind it so it cannot be starved; a waiting --window reserves
  # one place only when the window lane is actually free, so builds can keep
  # using free build places while a window run is already in progress.
  resolve_max_wait
  for d in "$STATE"/want.alone.L* "$STATE"/want-excl.L*; do
    [ "$d" = "$WANT" ] && continue
    live "$d" && ahead "$d" && e_alone=$((e_alone + 1))
  done
  for d in "$STATE"/want.window.L*; do
    [ "$d" = "$WANT" ] && continue
    live "$d" && ahead "$d" && e_window=$((e_window + 1))
  done
  for d in "$STATE"/want.build.L*; do
    [ "$d" = "$WANT" ] && continue
    live "$d" && ahead "$d" && e_build=$((e_build + 1))
  done
  for d in "$STATE"/want.vm.L*; do
    [ "$d" = "$WANT" ] && continue
    live "$d" && ahead "$d" && e_vm=$((e_vm + 1))
  done

  if [ "$e_alone" -gt 0 ]; then
    out="${out}a local --alone run ahead in the queue; "
  elif [ "$KIND" = alone ]; then
    [ $((e_window + e_build + e_vm)) -gt 0 ] && out="${out}a local run ahead in the queue; "
  elif [ "$KIND" = vm ]; then
    if [ "$vm_free" -gt 0 ] && [ "$cool_left" -le 0 ] && [ "$e_vm" -ge "$vm_free" ]; then
      out="${out}a local --vm run ahead in the queue; "
    fi
  elif [ "$KIND" = window ]; then
    if [ "$e_window" -gt 0 ]; then
      out="${out}a local --window run ahead in the queue; "
    elif [ "$free" -gt 0 ] && [ "$e_build" -ge "$free" ]; then
      out="${out}a local run ahead in the queue; "
    fi
  else
    [ "$n_window" = 0 ] && [ "$e_window" -gt 0 ] && need_win=1
    if [ "$free" -gt 0 ] && [ $((e_build + need_win)) -ge "$free" ]; then
      out="${out}a local run ahead in the queue; "
    fi
  fi

  WHO=$out
}
# Only a clear "Battery Power" counts: no battery, no pmset (Linux), a UPS or
# an unreadable answer is mains power.
on_battery() {
  [ "$(cat "$ON_BATTERY_FILE" 2>/dev/null)" != run ] || return 1
  case "$("$PMSET" -g batt 2>/dev/null)" in *"'Battery Power'"*) return 0 ;; esac
  return 1
}
join_queue() { # inside the mutex
  if ! printf '%s\n' "${MY_SEQ:--} $MY_GROUP $MY_FIRST" 2>/dev/null >"$WANT"; then
    leave
    echo "mac-ci-turn: cannot write to $STATE; run scripts/mac-runner/setup.sh start once. Not running." >&2
    exit 73
  fi
  chmod 644 "$WANT" 2>/dev/null
}
rejoin_queue() { # after battery: the same place, its file dated $started so its age leaves the battery time out
  enter
  join_queue
  # macOS date first: GNU's -r wants a file and fails.
  TZ=UTC0 touch -t "$(TZ=UTC0 date -r "$started" +%Y%m%d%H%M.%S 2>/dev/null || TZ=UTC0 date -d "@$started" +%Y%m%d%H%M.%S)" "$WANT"
  leave
}
give_back() {
  if [ -n "$VM_RETRY_SLEEP_PID" ]; then
    kill "$VM_RETRY_SLEEP_PID" 2>/dev/null
    VM_RETRY_SLEEP_PID=
  fi
  release_vm_boot_lock
  stop_vm_boot_watcher
  if [ "$HELD_VM" = 1 ]; then
    HELD_VM=0
    record_vm_stop
  fi
  if [ -n "$VM_TEE_PIDS" ]; then
    # shellcheck disable=SC2086 # two PIDs separated by space
    kill $VM_TEE_PIDS 2>/dev/null
    VM_TEE_PIDS=
  fi
  if [ -n "$VM_OUT_DIR" ]; then
    rm -rf "$VM_OUT_DIR" 2>/dev/null
    VM_OUT_DIR=
  fi
  rm -rf "$HOLD" "$WANT" 2>/dev/null
  leave
}
trap 'give_back; exit 130' INT TERM HUP
trap give_back EXIT

if [ ! -d "$STATE" ] || [ ! -w "$STATE" ]; then
  echo "mac-ci-turn: cannot write to $STATE; run scripts/mac-runner/setup.sh start once. Not running." >&2
  exit 73
fi
enter
seq=$(cat "$STATE/local.seq" 2>/dev/null)
case "$seq" in '' | *[!0-9]*) seq=0 ;; esac
seq=$((seq + 1))
if echo "$seq" 2>/dev/null >"$STATE/local.seq"; then
  chmod 666 "$STATE/local.seq" 2>/dev/null
  MY_SEQ=$seq
fi
join_queue
leave

started=$(date +%s)
said=
# Battery time runs from the last look on mains power, so that a Mac unplugged
# and put to sleep at once does not count its sleep as waiting.
last_mains=$started
battery=0
while :; do
  if on_battery; then
    if [ "$battery" = 0 ]; then
      battery=1
      rm -f "$WANT"
      echo "mac-ci-turn: 在用电池，等插电（插电后自动继续，这段时间不算进 --wait）" >&2
    fi
    sleep 1 &
    wait $!
    continue
  fi
  now=$(date +%s)
  if [ "$battery" = 1 ]; then
    battery=0
    started=$((started + now - last_mains))
    last_mains=$now
    said=
    PREV_VM_USED= # a VM that stopped meanwhile did not stop just now
    rejoin_queue
    echo "mac-ci-turn: 不用再等插电，继续排队" >&2
    # Let the others come back too, or the first to notice would go first.
    sleep "$POWER_SETTLE" &
    wait $!
    continue
  fi
  last_mains=$now
  vm_xpc=0
  VM_TART_RUNNING=0
  if [ "$KIND" = vm ]; then
    if ! acquire_vm_boot_lock "$1"; then
      boot_owner=$(cat "$VM_BOOT_LOCK/owner" 2>/dev/null)
      who="另一台虚拟机正在启动：${boot_owner:-unknown}; "
    else
      vm_tart_probe
      vm_xpc=$(vm_xpc_count)
      enter
      reap_local
      busy "$VM_TART_RUNNING" "$vm_xpc"
      who=$WHO
      if [ -z "$who" ]; then
        mkdir "$HOLD" || { leave; release_vm_boot_lock; echo "mac-ci-turn: cannot take a place in $STATE. Not running." >&2; exit 73; }
        HELD_VM=1
        echo "$KIND" >"$HOLD/mode"
        echo "local $(id -un) mac-ci-turn: ${VM_NAME:-$1}" >"$HOLD/owner"
        chmod -R a+rX "$HOLD" 2>/dev/null
        rm -f "$WANT"
        leave
        break
      fi
      leave
      release_vm_boot_lock
    fi
  else
    enter
    reap_local
    busy 0 0
    who=$WHO
    if [ -z "$who" ]; then
      mkdir "$HOLD" || { leave; echo "mac-ci-turn: cannot take a place in $STATE. Not running." >&2; exit 73; }
      echo "$KIND" >"$HOLD/mode"
      echo "local $(id -un) mac-ci-turn: $1" >"$HOLD/owner"
      chmod -R a+rX "$HOLD" 2>/dev/null
      rm -f "$WANT"
      leave
      break
    fi
    leave
  fi
  now=$(date +%s)
  if [ -n "$WAIT" ] && [ $((now - started)) -ge "$WAIT" ]; then
    echo "mac-ci-turn: still busy after ${WAIT}s ($who); not running" >&2
    exit 75
  fi
  if [ -z "$said" ] || [ $((now - said)) -ge 60 ]; then
    echo "mac-ci-turn: waiting $(((now - started) / 60)) min for: $who" >&2
    said=$now
  fi
  sleep 1 &
  wait $!
done
case "$KIND" in
  alone) echo "mac-ci-turn: the Mac is yours alone; other runs wait until this ends" >&2 ;;
  window) echo "mac-ci-turn: you have the window place (at most $CAP runs at a time, 1 window)" >&2 ;;
  vm) echo "mac-ci-turn: you have a VM place (at most $VM_CAP VMs at a time, from $VM_CAP_SRC)" >&2 ;;
  *) echo "mac-ci-turn: you have a build place (at most $CAP runs at a time)" >&2 ;;
esac
if [ "$KIND" = vm ]; then
  vm_boot_watcher "$$" >/dev/null &
  VM_BOOT_WATCHER_PID=$!
  run_vm_once "$@"
  if [ "$VM_LAST_VZ_ERR" = 1 ]; then
    if vm_has_disk_lock_error; then
      echo "mac-ci-turn: DiskImages2 exclusive lock detected; waiting ${VM_LOCK_RETRY_DELAY}s before retrying once" >&2
      sleep "$VM_LOCK_RETRY_DELAY" &
      VM_RETRY_SLEEP_PID=$!
      wait "$VM_RETRY_SLEEP_PID"
      VM_RETRY_SLEEP_PID=
      run_vm_once "$@"
      if [ "$VM_LAST_VZ_ERR" = 1 ]; then
        status=75
        record_vm_stop
      fi
    else
      status=75
      record_vm_stop
    fi
  fi
  release_vm_boot_lock
  stop_vm_boot_watcher
else
  "$@"
  status=$?
fi
give_back
exit "$status"
