#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
rt="$PWD/controller.mjs"
node_bin="$(command -v node)"
stage=$(mktemp -d "${TMPDIR:-/tmp}/codas-roots-test.XXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir -m 700 "$stage/home" "$stage/home/Desktop" "$stage/home/Projects" "$stage/home/.ssh"
HOME="$stage/home" "$node_bin" "$rt" status | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["configured"] is False and not d["approvedRoots"] and d["requestedRoots"][0].endswith("/Desktop")'
HOME="$stage/home" "$node_bin" "$rt" request-roots '["~/Desktop","~/Projects"]' | python3 -c 'import json,sys;d=json.load(sys.stdin);assert len(d["requestedRoots"])==2 and not d["approvedRoots"]'
if HOME="$stage/home" "$node_bin" "$rt" request-roots '["~/.ssh"]'; then echo 'protected root accepted'; exit 1; fi
HOME="$stage/home" "$node_bin" "$rt" status | python3 -c 'import json,sys;d=json.load(sys.stdin);assert len(d["requestedRoots"])==2'
HOME="$stage/home" "$node_bin" "$rt" request-roots '[]' | python3 -c 'import json,sys;d=json.load(sys.stdin);assert not d["requestedRoots"] and not d["approvedRoots"]'
echo 'PASS isolated directory-request persistence, protection and no implicit grant'
