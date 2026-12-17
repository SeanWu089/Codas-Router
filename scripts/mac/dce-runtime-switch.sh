#!/bin/bash
# Only signed, already staged local releases. Never replace the host.
set -Eeuo pipefail
umask 077
here="$(cd "$(dirname "$0")" && pwd)"
app="$HOME/Applications/Codas DCE Preview.app"
rt="$app/Contents/Resources/CodasRuntime"
state="$HOME/Library/Application Support/Codas DCE Preview"
root="$state/runtime-releases"
phase="${1:-}"
target="${2:-}"
handoff="${3:-}"
[[ -z "$handoff" || "$handoff" == --android-handoff || "$handoff" == --keep-core ]] || exit 2
[[ "$phase" == --plan || "$phase" == --apply ]] || exit 2
[[ "$target" =~ ^[0-9a-f]{64}$ || "$target" == rollback ]] || exit 2
control(){ "$rt/bin/node" "$rt/controller.mjs" "$@"; }
instances(){ python3 "$here/dce-instance-check.py" "$1" --app "$app"; }
select_release(){ "$rt/bin/node" "$here/dce-release.mjs" select "$root" "$rt" "$1"; }
drain(){
  for _ in {1..30};do
    if instances stopped >/dev/null;then return 0;fi
    sleep 1
  done
  return 1
}
codesign --verify --deep --strict "$app"
instances preflight
info=$(control release-info)
old=$(printf '%s' "$info" | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])')
if [[ "$target" == rollback ]];then
  target=$(printf '%s' "$info" | python3 -c 'import sys,json;print(json.load(sys.stdin)["previous"])')
fi
[[ "$target" =~ ^[0-9a-f]{64}$ && "$old" != "$target" ]] || exit 2
"$rt/bin/node" --input-type=module - "$rt" "$root" "$target" <<'JS'
import {readFileSync} from 'node:fs';
import {createPublicKey} from 'node:crypto';
import {pathToFileURL} from 'node:url';
const [host,root,id]=process.argv.slice(2);
const {releaseStore}=await import(pathToFileURL(host+'/release-store.mjs'));
releaseStore(root,host,createPublicKey(readFileSync(host+'/release-public.pem'))).check(id);
JS
"$rt/bin/node" --check "$root/$target/controller.mjs"
"$rt/bin/node" "$root/$target/smoke.mjs"
[[ "$phase" == --apply ]] || { echo 'RUNTIME_PLAN_OK';exit 0; }
lock="$state/deployment.lock"
mkdir "$lock"
restore=0
cleanup(){
  local rc=$?
  trap - EXIT
  set +e
  if [[ "$restore" == 1 ]];then
    echo 'Restoring previous signed runtime' >&2
    control stop >/dev/null
    if ! drain || ! select_release "$old" || ! control start >/dev/null;then
      echo 'RESTORE_REQUIRES_INSPECTION' >&2
    fi
  fi
  rmdir "$lock"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
[[ "$(control release-info)" == "$info" ]]
instances preflight
scope=$(python3 - "$state/status.json" "$handoff" <<'PY'
import json,time,sys
deadline=time.monotonic()+60
while True:
    s=json.load(open(sys.argv[1]))
    now=time.time()*1000
    view=s.get('view') or {}
    peer=(sys.argv[2]=='--keep-core' and s.get('role')=='candidate' and not view.get('pending',True)
          and view.get('coreId') and view.get('coreId')!=view.get('localId')
          and any(d['id']==view['coreId'] and d['presence']=='online' for d in view.get('devices',[])))
    if ((s.get('role')=='core' or peer) and s.get('directoryAccess')=='ready' and s.get('connected')
        and s.get('grantDigest') and s.get('effectiveRoots') and s.get('workspaceUntil',0)>now
        and 0<=now-s['seen']<15000):break
    if time.monotonic()>=deadline:
        sys.exit('CURRENT_CORE_OR_SCOPE_NOT_READY: no change made')
    time.sleep(1)
scope={k:s[k] for k in ('grantDigest','effectiveRoots','workspaceUntil')}
if peer:
    scope['peer']=view['coreId']
    scope['epoch']=view['epoch']
    scope['keep']=True
elif sys.argv[2]=='--android-handoff':
    view=s['view']
    peers=[d for d in view['devices'] if d['platform']=='android' and d['eligible'] and d['presence']=='online']
    if len(peers)!=1 or view['pending'] or view['coreId']!=view['localId']:sys.exit('ANDROID_NOT_READY')
    scope['peer']=peers[0]['id']
    scope['epoch']=view['epoch']
print(json.dumps(scope))
PY
)
instances preflight
[[ "$(control release-info)" == "$info" ]]
restore=1
control stop >/dev/null
drain
select_release "$target"
# Leave the previous lease time to expire while the healthy peer contends.
if [[ "$handoff" == --android-handoff ]];then sleep 45;fi
since=$(python3 -c 'import time;print(int(time.time()*1000))')
control start >/dev/null
for _ in {1..120};do
  if python3 - "$state/status.json" "$since" "$scope" <<'PY'
import json,sys
s=json.load(open(sys.argv[1]))
scope=json.loads(sys.argv[3])
peer=scope.pop('peer',None)
epoch=scope.pop('epoch',None)
keep=scope.pop('keep',False)
view=s.get('view') or {}
healthy=s.get('role')=='core'
if peer:
    healthy=(s.get('role')=='candidate' and view.get('coreId')==peer and not view.get('pending',True)
             and (view.get('epoch')==epoch if keep else view.get('epoch',0)>epoch) and any(d['id']==peer and d['presence']=='online' for d in view.get('devices',[])))
ok=s['seen']>=int(sys.argv[2]) and healthy and s.get('connected') and s.get('directoryAccess')=='ready' and all(s.get(k)==v for k,v in scope.items())
sys.exit(0 if ok else 1)
PY
  then
    instances postflight
    control release-info | python3 -c 'import sys,json;sys.exit(json.load(sys.stdin)["id"]!=sys.argv[1])' "$target"
    codesign --verify --deep --strict "$app"
    restore=0
    echo 'RUNTIME_SWITCH_OK'
    exit 0
  fi
  sleep 1
done
exit 1
