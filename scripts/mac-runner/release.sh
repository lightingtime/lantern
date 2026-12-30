#!/bin/bash
# Job-completed hook (ACTIONS_RUNNER_HOOK_JOB_COMPLETED): gives back the place
# on the Mac that guard.sh took for this job's Runner.Worker.
set +e +o pipefail # the runner starts hooks with -e; nothing here may fail the job
FAKE= # test-guard.sh only
STATE=/tmp/maple-mac-ci.d
LOCK=/tmp/maple-mac-ci.lock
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
p=$PPID
for i in 1 2 3 4 5; do
  # A failed probe is asked again. Still unsure: leave the place, the guards
  # clear it once the worker is confirmed gone.
  for try in 1 2 3; do
    rc=0
    process_is "$p" "$WORKER_NAME" || rc=$?
    [ "$rc" = 2 ] || break
    sleep 1
  done
  [ "$rc" != 2 ] || break
  if [ "$rc" = 0 ]; then
    rm -rf "$STATE/hold.$p" "$STATE/want-excl.$p" "$STATE/want.build.$p" "$STATE/want.window.$p"
    [ "$(cat "$LOCK/pid" 2>/dev/null)" = "$p" ] && rm -rf "$LOCK"
    break
  fi
  p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
  [ -n "$p" ] && [ "$p" -gt 1 ] || break
done
# A job that started under the first guard holds the one old lock instead.
owner=$(cat "$LOCK/owner" 2>/dev/null) || exit 0
case "$owner" in
  "${RUNNER_NAME:-?} "*) rm -rf "$LOCK" ;;
esac
exit 0
