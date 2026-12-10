#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
test "$(uname -m)" = arm64
test "$(node --version)" = v22.23.2
candidate="build/macos/Build/Products/Release/Codas DCE Preview.app"
test -d "$candidate"
stage="$(mktemp -d "${TMPDIR:-/tmp}/codas-mac-package.XXXXXX")"
smoke_home="$(mktemp -d "${TMPDIR:-/tmp}/codas-mac-install-test.XXXXXX")"
trap 'rm -rf "$stage" "$smoke_home"' EXIT
app="$stage/Codas DCE Preview.app"
ditto "$candidate" "$app"
payload="$app/Contents/Resources/CodasRuntime"
mkdir -p "$payload/bin" "$payload/devspace" "$payload/router"
node_bin="$(node -p process.execPath)"
cp "$node_bin" "$payload/bin/node"
cp "$(dirname "$(dirname "$node_bin")")/LICENSE" "$payload/bin/NODE-LICENSE"
cp runtime/{backend-preload,controller,managed-backend,session-generations,smoke}.mjs "$payload/"
cp runtime/devspace/{package.json,package-lock.json} "$payload/devspace/"
cp runtime/router/{package.json,package-lock.json} "$payload/router/"
cp -R runtime/router/src "$payload/router/"
npm --prefix "$payload/router" ci --omit=dev --ignore-scripts --no-audit --no-fund
npm --prefix "$payload/devspace" --registry=https://registry.npmjs.org --replace-registry-host=always ci --omit=dev --no-audit --no-fund
cli_hash="$(shasum -a 256 "$payload/devspace/node_modules/@waishnav/devspace/dist/cli.js" | awk '{print $1}')"
test "$cli_hash" = '6028e1940c3fb728b270cb384f4f617b50fbf60e87783cf0c971d97b15c02ff5'
find "$payload" \( -name 'auth.json' -o -name '.npmrc' -o -name 'dce-client.private.json' \
  -o -name 'dce-observation.json' -o -name 'mac-enrollment.private.json' \) -print > "$stage/forbidden-files"
test ! -s "$stage/forbidden-files"
rm "$stage/forbidden-files"
codesign --force --deep --sign - "$app"
codesign --verify --deep --strict "$app"
cp install-preview.command "$stage/Install-Codas-DCE-Preview.command"
chmod +x "$stage/Install-Codas-DCE-Preview.command"
zsh "$stage/Install-Codas-DCE-Preview.command" --plan
HOME="$smoke_home" zsh "$stage/Install-Codas-DCE-Preview.command" --apply
installed="$smoke_home/Applications/Codas DCE Preview.app/Contents/Resources/CodasRuntime"
"$installed/bin/node" "$installed/smoke.mjs"
mkdir -p dist
archive="Codas-Mac-DCE-Standalone-arm64.zip"
ditto -c -k --sequesterRsrc "$stage" "dist/$archive"
(cd dist && shasum -a 256 "$archive" > "$archive.sha256")
