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
xcrun swiftc -O runtime/ConfirmOwner.swift -o "$payload/bin/ConfirmOwner"
cp runtime/{owner-session,backend-preload,controller,managed-backend,session-generations,smoke}.mjs "$payload/"
cp runtime/devspace/{package.json,package-lock.json} "$payload/devspace/"
cp runtime/router/{package.json,package-lock.json} "$payload/router/"
cp -R runtime/router/src "$payload/router/"
npm --prefix "$payload/router" ci --omit=dev --ignore-scripts --no-audit --no-fund
npm --prefix "$payload/devspace" --registry=https://registry.npmjs.org --replace-registry-host=always ci --omit=dev --no-audit --no-fund
cli_hash="$(shasum -a 256 "$payload/devspace/node_modules/@waishnav/devspace/dist/cli.js" | awk '{print $1}')"
test "$cli_hash" = '6028e1940c3fb728b270cb384f4f617b50fbf60e87783cf0c971d97b15c02ff5'
# Workspace Lite: remove only unused provider CLI and non-runtime source maps.
# Keep the pinned SDK wrappers, licenses, SQLite, native PTY and auth implementation.
python3 - "$payload/devspace" <<'PY'
import hashlib, json, pathlib, sys
root = pathlib.Path(sys.argv[1]).resolve()
assert json.loads((root / 'node_modules/@waishnav/devspace/package.json').read_text())['version'] == '1.1.0-beta.4'
cli = root / 'node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude'
assert cli.is_file() and not cli.is_symlink(), 'Expected pinned optional Claude executable missing'
removed = []
before = 0
count = 0
for p in sorted(root.rglob('*')):
    if p.is_symlink() or not p.is_file():
        continue
    size = p.stat().st_size
    before += size
    count += 1
    name = p.name.lower()
    if any(s in name for s in ('license','licence','copying','notice','copyright')):
        continue
    reason = ('unused_embedded_claude_cli' if p == cli else
              'source_map' if name.endswith(('.js.map','.mjs.map','.cjs.map','.ts.map','.mts.map','.cts.map','.css.map')) else None)
    if reason:
        with p.open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
        removed.append({'path':p.relative_to(root).as_posix(),'reason':reason,'bytes':size,'sha256':digest})
        p.unlink()
assert not cli.exists()
for rel in (
    'node_modules/@waishnav/devspace/dist/cli.js',
    'node_modules/@anthropic-ai/claude-agent-sdk/package.json',
    'node_modules/better-sqlite3/build/Release/better_sqlite3.node',
    'node_modules/node-pty/package.json',
    'node_modules/@modelcontextprotocol/sdk/package.json',
):
    assert (root / rel).is_file(), rel
saved = sum(row['bytes'] for row in removed)
assert saved > 0
report = {'name':'Codas Workspace Lite','upstream':'@waishnav/devspace@1.1.0-beta.4',
          'target':'darwin-arm64','before_files':count,'after_files':count-len(removed),
          'before_bytes':before,'after_bytes':before-saved,'removed_bytes':saved,
          'removed':removed,'notes':['Embedded Claude CLI omitted; subagents disabled. Retained files unchanged.']}
(root / 'codas-prune-manifest.json').write_text(json.dumps(report,indent=2)+'\n')
print('Workspace Lite removed %.1f MiB' % (saved / 1048576))
PY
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
test -f "$installed/devspace/codas-prune-manifest.json"
"$installed/bin/node" "$installed/smoke.mjs"
mkdir -p dist
archive="Codas-Mac-DCE-Standalone-arm64.zip"
ditto -c -k --sequesterRsrc "$stage" "dist/$archive"
(cd dist && shasum -a 256 "$archive" > "$archive.sha256")
