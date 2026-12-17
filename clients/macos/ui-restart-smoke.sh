#!/bin/bash
set -euo pipefail
app="$1"
test ! -d "$app/Contents/Resources/CodasRuntime" || { echo 'UI restart smoke must use a runtime-free test bundle'; exit 2; }
exe=$(/usr/libexec/PlistBuddy -c 'Print CFBundleExecutable' "$app/Contents/Info.plist")
log=$(mktemp)
pid=''
cleanup() { if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; fi; rm -f "$log"; }
trap cleanup EXIT
"$app/Contents/MacOS/$exe" --codas-ui-restart-smoke >"$log" 2>&1 &
pid=$!
for i in {1..75}; do
  if grep -q 'CODAS_UI_RESTART_OK old=' "$log"; then
    grep -q CODAS_MENU_FOUR_DOTS_OK "$log"
    grep -q CODAS_MENU_LOCAL_PRIORITY_OK "$log"
    grep -q 'CODAS_MENU_POPOVER_SHOWN' "$log"
    grep -q 'CODAS_UI_READY' "$log"
    grep -q 'CODAS_UI_PRESENTATION_OK' "$log"
    grep -q 'CODAS_UI_ORDER_PRESERVED' "$log"
    grep -q 'CODAS_UI_PRESENTATION_APPLIED' "$log"
    grep -q 'CODAS_UI_REPLACEMENT_VISIBLE' "$log"
    ! grep -q 'CODAS_UI_RESTART_ROLLBACK\|unrecognized selector\|uncaught exception' "$log"
    wait "$pid"
    pid=''
    echo 'PASS isolated UI process restart, visible replacement, changed dimensions and order persistence'
    exit 0
  fi
  kill -0 "$pid" 2>/dev/null || break
  sleep 1
done
# Do not print authenticated VM-service URLs or environment data.
sed -E 's#http://(127\.0\.0\.1|localhost):[0-9]+/[^ ]+#<loopback VM service>#g' "$log"
echo 'FAIL UI restart smoke'
exit 1
