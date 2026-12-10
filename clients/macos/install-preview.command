#!/bin/zsh
set -euo pipefail
cd "$(dirname "$0")"
app="$PWD/Codas DCE Preview.app"
bundle_id="$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$app/Contents/Info.plist")"
test "$bundle_id" = 'com.codassol.codasDcePreview'
codesign --verify --deep --strict "$app"
runtime="$app/Contents/Resources/CodasRuntime"
test -x "$runtime/bin/node"
test -f "$runtime/devspace/node_modules/@waishnav/devspace/dist/cli.js"
test -f "$runtime/controller.mjs"
dest="$HOME/Applications/Codas DCE Preview.app"
case "${1:---plan}" in
  --plan)
    printf 'Verified Codas DCE Preview bundle with embedded Node and DevSpace.\nTarget: %s\n' "$dest"
    ;;
  --apply)
    mkdir -p "$HOME/Applications"
    test ! -e "$dest"
    test ! -L "$dest"
    txn="$(mktemp -d "$HOME/Applications/.codas-dce-preview.XXXXXX")"
    trap 'rm -rf "$txn"' EXIT
    ditto "$app" "$txn/Codas DCE Preview.app"
    codesign --verify --deep --strict "$txn/Codas DCE Preview.app"
    test ! -e "$dest"
    mv -n "$txn/Codas DCE Preview.app" "$dest"
    test ! -e "$txn/Codas DCE Preview.app"
    printf 'Installed %s\n' "$dest"
    ;;
  *)
    printf 'Use --plan to verify or --apply to install the isolated preview.\n' >&2
    exit 2
    ;;
esac
