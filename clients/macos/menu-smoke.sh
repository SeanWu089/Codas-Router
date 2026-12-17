#!/bin/bash
set -euo pipefail
app="$1"
test ! -d "$app/Contents/Resources/CodasRuntime" || { echo "Use a runtime-free test bundle"; exit 2; }
exe=$(/usr/libexec/PlistBuddy -c 'Print CFBundleExecutable' "$app/Contents/Info.plist")
log=$(mktemp)
pid=''
cleanup() { if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; fi; rm -f "$log"; }
trap cleanup EXIT
"$app/Contents/MacOS/$exe" --codas-menu-smoke >"$log" 2>&1 &
pid=$!
for i in {1..45}; do
  if grep -q CODAS_MENU_POPOVER_SHOWN "$log"; then
    grep -q CODAS_MENU_READY "$log"
    grep -q CODAS_MENU_FOUR_DOTS_OK "$log"
    grep -q CODAS_MENU_LOCAL_PRIORITY_OK "$log"
    ! grep -q 'unrecognized selector' "$log"
    echo 'PASS native menu-bar startup and popover opening'
    exit 0
  fi
  kill -0 "$pid" 2>/dev/null || break
  sleep 1
done
cat "$log"
echo 'FAIL native menu-bar launch smoke'
exit 1
