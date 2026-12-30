#!/usr/bin/env bash
# Usage: check-release-app.sh <Lantern.app | Lantern_<version>_x64-setup.exe | binary>…
# Fails if a release was built as a test build (scripts/tauri.mjs): an app or
# installer not called plain Lantern, or a binary whose compiled-in build name
# is not `release`. That name is also what turns the updater off
# (src-tauri/src/platform/update/mod.rs), so it covers both.
# The release workflows call it; release-app-check.yml proves it on real builds.
set -euo pipefail

fail() { echo "::error::$1"; exit 1; }

check_binary() {
  [ -s "$1" ] || fail "no binary at $1"
  LC_ALL=C grep -aqF 'lantern-build-name:release' "$1" ||
    fail "$1 does not say it is a release: a test build (named 测试版, updater off), or its name mark is gone"
}

check_app() {
  local plist="$1/Contents/Info.plist" binaries="$1/Contents/MacOS" key name
  # An iPhone app has no Contents folder, and no display name of its own.
  [ -d "$1/Contents" ] || { plist="$1/Info.plist"; binaries="$1"; }
  [ -f "$plist" ] || fail "no Info.plist in $1"
  for key in CFBundleName CFBundleDisplayName; do
    name=$(/usr/libexec/PlistBuddy -c "Print :$key" "$plist" 2>/dev/null) ||
      { [ "$key" = CFBundleDisplayName ] && [ ! -d "$1/Contents" ] && continue; fail "$1 has no $key"; }
    [ "$name" = Lantern ] || fail "$1 is called $name ($key)"
  done
  name=$(/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" "$plist")
  [ "$name" = com.klaragraff.lantern ] || fail "$1 is packaged as $name, so it would not find the library"
  check_binary "$binaries/$(/usr/libexec/PlistBuddy -c "Print :CFBundleExecutable" "$plist")"
}

[ $# -gt 0 ] || fail "nothing to check"
for target in "$@"; do
  case "$target" in
    *.app) check_app "$target" ;;
    *-setup.exe)
      [ -s "$target" ] || fail "no installer at $target"
      [[ "$(basename "$target")" =~ ^Lantern_[0-9] ]] || fail "$target is not a Lantern release installer" ;;
    *) check_binary "$target" ;;
  esac
  echo "release app ok: $target"
done
