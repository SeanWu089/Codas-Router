#!/bin/bash
set -euo pipefail
umask 077
base=$(mktemp -d /private/tmp/codas-fixed.XXXXXX)
echo "Private staging directory $base"
cd "$(dirname "$0")/../.."

app="$HOME/Applications/Codas DCE Preview.app"
[[ ! -e "$app/Contents/Resources/CodasRuntime/release-public.pem" ]] || { echo 'Already migrated. Use dce-runtime-switch.sh.' >&2; exit 1; }
codesign --verify --deep --strict "$app"
cp -cR "$app" "$base/Preview.app"
rt="$base/Preview.app/Contents/Resources/CodasRuntime"
cp clients/macos/runtime/fixed-host.mjs "$rt/controller.mjs"
cp clients/macos/runtime/{directory-access,release-store}.mjs "$rt/"
"$rt/bin/node" --input-type=module - "$base" "$rt" <<'JS'
import {generateKeyPairSync} from 'node:crypto';
import {writeFileSync} from 'node:fs';
const {publicKey,privateKey}=generateKeyPairSync('ed25519');
writeFileSync(process.argv[2]+'/release.pem',privateKey.export({format:'pem',type:'pkcs8'}),{flag:'wx',mode:0o600});
writeFileSync(process.argv[3]+'/release-public.pem',publicKey.export({format:'pem',type:'spki'}),{flag:'wx',mode:0o644});
JS
codesign --force --sign - --preserve-metadata=identifier,entitlements,flags,runtime "$base/Preview.app"
codesign --verify --deep --strict "$base/Preview.app"
"$rt/bin/node" scripts/mac/dce-prepare-runtime.mjs "$rt" "$base/a"
