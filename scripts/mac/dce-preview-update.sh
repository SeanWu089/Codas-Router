#!/bin/bash
# Guarded update of an existing local Mac DCE Preview. No cloud build/upload.
set -Eeuo pipefail
umask 077
here="$(cd "$(dirname "$0")" && pwd)"
app="$HOME/Applications/Codas DCE Preview.app"
rt="$app/Contents/Resources/CodasRuntime"
state="$HOME/Library/Application Support/Codas DCE Preview"
phase="${1:---plan}"
candidate="${2:-}"
migration="${3:-}"
if [[ -n "$migration" ]]; then
  [[ "$migration" =~ ^--first-host=[0-9a-f]{40}$ && ! -e "$rt/release-public.pem" ]] || exit 2
  /usr/bin/codesign --verify --deep --strict "$app" || exit 1
fi
[[ "$phase" == --plan || "$phase" == --apply ]] && [[ -n "$candidate" ]] || { echo 'Usage: dce-preview-update.sh --plan|--apply <candidate.app>' >&2; exit 2; }
[[ -d "$app" && ! -L "$app" && -d "$candidate" && ! -L "$candidate" ]]
check_package(){
  local a="$1" r="$1/Contents/Resources/CodasRuntime"
  [[ "$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$a/Contents/Info.plist")" == com.codassol.codasDcePreview ]] || { echo 'BUNDLE_ID_MISMATCH' >&2; return 1; }
  if [[ -n "$migration" ]]; then
    [[ -f "$r/release-public.pem" && -f "$r/release-store.mjs" ]] || return 1
    /usr/bin/codesign --verify --deep --strict -R="cdhash H\"${migration#*=}\"" "$a" || return 1
  else
    /bin/bash "$here/dce-signing-continuity.sh" "$app" "$a" || return 1
  fi
  [[ -x "$r/bin/node" && -x "$r/devspace/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper" && -f "$r/controller.mjs" ]] || { echo 'BUNDLED_EXECUTABLE_MISSING_OR_NOT_EXECUTABLE' >&2; return 1; }
  "$r/bin/node" --check "$r/controller.mjs" || return 1
  "$r/bin/node" --check "$r/directory-access.mjs" || return 1
}
check_package "$candidate" || exit 1
python3 "$here/dce-instance-check.py" preflight --app "$app" || exit 1
[[ "$phase" == --apply ]] || { echo 'PLAN_OK: signed candidate, executable PTY helper, unique current runtime; no changes.'; exit 0; }
python3 - "$app" "$candidate" <<'PY'
import pathlib,sys
a,b=map(lambda p:pathlib.Path(p).resolve(),sys.argv[1:]);assert a!=b and a not in b.parents and b not in a.parents, 'Candidate must be a separate staged bundle'
PY
# No overlapping installer transactions. Never remove a lock from another run.
lock="$state/deployment.lock"
mkdir "$lock"
txn=''
stopping=0
success=0
drain(){
  for _ in {1..30}; do
    if python3 "$here/dce-instance-check.py" stopped --app "$app" >/dev/null; then return 0; fi
    sleep 1
  done
  echo 'DCE_DRAIN_FAILED: no processes were killed or adopted' >&2
  return 1
}
cleanup(){
  local code=$?
  trap - EXIT
  set +e
  if [[ "$success" == 0 && "$stopping" == 1 ]]; then
    echo 'UPDATE_FAILED: attempting bounded restoration of the previous bundle' >&2
    if [[ -n "$txn" && -d "$txn/original.app" ]]; then
      if [[ -d "$app" ]]; then
        "$rt/bin/node" "$rt/controller.mjs" stop >/dev/null 2>&1
        if ! drain; then echo 'ROLLBACK_BLOCKED: both bundles retained; manual inspection required' >&2; rmdir "$lock"; exit 1; fi
        mv "$app" "$txn/failed.app" || { rmdir "$lock"; exit 1; }
      fi
      mv "$txn/original.app" "$app" || { rmdir "$lock"; exit 1; }
    fi
    if drain; then "$rt/bin/node" "$rt/controller.mjs" start || echo 'ROLLBACK_START_FAILED' >&2; fi
  fi
  rmdir "$lock"
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
txn="$(mktemp -d "$HOME/Applications/.codas-dce-update.XXXXXX")"
ditto "$candidate" "$txn/staged.app"
check_package "$txn/staged.app" || exit 1
python3 "$here/dce-instance-check.py" preflight --app "$app" || exit 1
# Retain authorization and database state. Require current persistent local grant
# for this migration path; an inactive/unconfigured installation is separate.
"$rt/bin/node" "$rt/controller.mjs" status | python3 -c 'import json,sys; x=json.load(sys.stdin); sys.exit(0 if x.get("role")=="core" and x.get("workspaceUntilRevoked") is True else 1)' || exit 1
# Capture only the original verified scope and digest in a private local receipt.
python3 - "$state/status.json" "$txn/scope-before.json" <<'PY'
import json,sys
x=json.load(open(sys.argv[1]))
if not x.get('grantDigest') or not x.get('effectiveRoots'):sys.exit(1)
with open(sys.argv[2],'x') as f:json.dump({k:x[k] for k in ('grantDigest','effectiveRoots')},f)
PY
stopping=1
"$rt/bin/node" "$rt/controller.mjs" stop >/dev/null
drain
mv "$app" "$txn/original.app"
mv "$txn/staged.app" "$app"
check_package "$app" || exit 1
since=$(python3 -c 'import time;print(int(time.time()*1000))')
"$rt/bin/node" "$rt/controller.mjs" start >/dev/null
for _ in {1..150}; do
  if python3 - "$state/status.json" "$since" "$txn/scope-before.json" <<'PY'
import json,sys
try:
    x=json.load(open(sys.argv[1]));before=json.load(open(sys.argv[3]));ok=x.get('seen',0)>=int(sys.argv[2]) and x.get('connected') is True and x.get('directoryAccess')=='ready' and x.get('role')=='core' and x.get('workspaceUntil')==253402300799999 and all(x.get(k)==v for k,v in before.items())
except (OSError,ValueError):ok=False
sys.exit(0 if ok else 1)
PY
  then
    python3 "$here/dce-instance-check.py" postflight --app "$app" || exit 1
    success=1
    echo 'LOCAL_UPDATE_OK: verify fresh public MCP receipt and workspace call before release acceptance.'
    echo "Rollback bundle: $txn/original.app"
    exit 0
  fi
  sleep 1
done
echo 'NEW_INSTANCE_NOT_READY: check macOS Files and Folders permission, Core and signed scope' >&2
exit 1
