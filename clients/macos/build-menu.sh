#!/bin/bash
# Build only the menu executable. Does not sign, install, or restart services.
set -euo pipefail
out=${1:?Pass an output path for a new executable}
[[ ! -e "$out" && ! -L "$out" ]] || { echo "Choose an unused output path"; exit 2; }
root=$(cd "$(dirname "$0")" && pwd)
engine="${FLUTTER_ROOT:-$HOME/development/flutter}/bin/cache/artifacts/engine/darwin-x64-release"
frameworks="$engine/FlutterMacOS.xcframework/macos-arm64_x86_64"
test -d "$frameworks/FlutterMacOS.framework"
runner="$root/macos/Runner"
swiftc -parse-as-library -target arm64-apple-macosx12.0 -O \
  -module-name Codas_DCE_Preview -F "$frameworks" \
  -framework FlutterMacOS -framework AppKit \
  -Xlinker -rpath -Xlinker @executable_path/../Frameworks \
  "$runner/AppDelegate.swift" "$runner/MainFlutterWindow.swift" \
  "$root/macos/Flutter/GeneratedPluginRegistrant.swift" "$runner/MenuIndicator.swift" -o "$out"
