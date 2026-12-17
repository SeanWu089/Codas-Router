#!/bin/bash
# Read-only. Compare the macOS application identity before running candidate code.
set -euo pipefail
[[ $# == 2 && -d "$1" && -d "$2" && ! -L "$1" && ! -L "$2" ]] || exit 2
requirement(){
  local output rule
  /usr/bin/codesign --verify --deep --strict "$1" || return 1
  output="$(/usr/bin/codesign -d -r- "$1" 2>&1)" || return 1
  rule="$(printf '%s\n' "$output" | /usr/bin/sed -n 's/^# //;s/^designated => //p')"
  [[ -n "$rule" && "$rule" != *$'\n'* ]] || return 1
  printf '%s' "$rule"
}
current="$(requirement "$1")" || { echo 'CURRENT_SIGNATURE_UNVERIFIED' >&2; exit 1; }
next="$(requirement "$2")" || { echo 'CANDIDATE_SIGNATURE_UNVERIFIED' >&2; exit 1; }
# Fail closed even when a candidate would accept a broader set of signers.
if [[ "$current" != "$next" ]] ||
   ! /usr/bin/codesign --verify --strict -R="$current" "$2"; then
  echo 'SIGNING_IDENTITY_CHANGED: macOS Desktop consent may not transfer. Keep current Preview running. A separately supervised signing migration is required.' >&2
  exit 3
fi
echo 'SIGNING_CONTINUITY_OK'
