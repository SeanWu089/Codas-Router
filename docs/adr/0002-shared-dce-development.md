# ADR-0002 — One shared DCE development line, native client adapters

Date: 2026-12-11
Status: Accepted by owner; integration in progress.

## Decision

Promote the already accepted shared-WSS DCE network in place. One network,
one membership and election protocol, one authority and MCP ingress. Do not
create a separate network for each client or silently fall back to SSE.
Preserve the legacy installation as a separate rollback path.

Use the local integration branch `integration/dce-shared` for reviewed common
DCE changes while reconciling the three active client worktrees. Merge the
tested integration into `develop` according to the existing Git workflow;
`main` remains the stable release line. This is not a new production network.

| Ownership | Canonical source / responsibility |
| --- | --- |
| Shared | `src/`: membership, election, fencing, replica/recovery, device presence, WSS protocol, OAuth and MCP routing, task authorization and receipts |
| Shared | `deploy/cloudflare-dce/`: one versioned authority and gateway; one coordinated rollout |
| Shared | `clients/shared/`: reusable UI model and components; shared protocol fixtures and tests |
| macOS | `clients/macos/`: presentation, system lifecycle, Keychain/private storage, packaging |
| Windows | `clients/windows/`: presentation, Windows ACL/private storage, detached host, installer and lifecycle |
| Android | `mobile/`: presentation, Android lifecycle, Keystore/private storage, permissions, platform-specific runtime and packaging |

Platform adapters may differ internally (including implementation language).
They must implement the same versioned protocol and use shared conformance
fixtures, not invent alternative membership, election or authorization rules.
An installed client contains all required runtime components for its supported
capabilities. UI restart is independent of runtime; explicitly stopping access
is not UI restart. Native constraints must fail closed rather than fabricate
online or Core status.

## Integration rules

- Change common behavior first in the shared integration line, review the
  relevant shared fixtures, and consume a pinned source revision in each
  client. Generated bundled modules are build outputs, not independent source.
- For existing duplicated runtime sources, verify equivalence and migrate
  packaging to reproducible generation from canonical modules. Do not delete
  working copies before their replacement passes.
- Each client owns native adapters and UI; do not merge complete dirty
  platform branches merely to import a single common feature.
- Keep per-device identity, credentials, observation floor and authorized
  roots outside source and packages. New members use the same authority and
  explicit owner approval. No credential copies between devices.
- Presence does not grant execution or election authority. Shared tool parity
  requires actual cross-device execution and scope/receipt tests, not just
  local backend packaging.
- One coordinated Worker release for all platforms. Review live domain,
  current version, bindings, compatibility and rollback; run local protocol
  integration tests and client compatibility checks before deploying. A Git
  commit is not a deployment.

## Initial integration and gates

Base: reviewed Windows acceptance commit 32ede10 (which includes shared DCE
and existing-device provisioning). Initial shared change: authenticated
network-view and heartbeat projection, with common regression fixtures.
Other in-flight shared changes must be reconciled individually, especially
Android enrollment and candidate readiness, task routing, transport changes
and membership transitions. Do not assume these are complete.

Required joint acceptance: Mac, Windows and Android recognize each authorized
device; live WSS reconnect; eligible ready nodes compete for Core; takeover
and non-preemption; no split brain, scope expansion or duplicate execution;
native UI hot restart where supported; complete native installation and
remote tool capability checks. Record physical and owner acceptance separately.

## Local branch layout, 2026-12-14

Use `integration/dce-shared` for the common implementation and tests.
Each native client starts from that same commit. Move common fixes here
first, then merge that reviewed revision into each client branch. Build and
test from the resulting client checkout. Historical worktrees may retain
uncommitted work and are not upstreams for shared code.

| Branch | Client-owned paths |
| --- | --- |
| `client/android` | `mobile/` including Android WSS adapters and native interop tests |
| `client/macos` | `clients/macos/`, Mac build scripts and native fixtures |
| `client/windows` | `clients/windows/`, Windows packaging, workflow and platform tests |

The shared Desktop context policy lives in `clients/shared/runtime/`.
Both packagers copy that file into their private runtime. The shared Router
in `src/` is the protocol authority. Windows legacy Agent code remains a
separate rollback path. Its private compatibility copies are not DCE sources.
Client-specific acceptance results do not authorize publication or promotion.

## Independent checkout setup

Use one of the four development branches above. Install Node dependencies
in that checkout with `npm ci --ignore-scripts`. For the isolated Worker
tests, also run `npm ci --ignore-scripts --prefix scripts/transport-comparison`.
Do not link either node_modules directory to another checkout.
Run `node --test test/dce-*.test.js test/workspace-context.test.mjs`
and `node scripts/transport-comparison/runtime-test.mjs` locally.

Windows candidate builds use only the workspace-tools workflow on
`client/windows`. Legacy release workflows stay in their original history.
An archived worktree may contain local experiments. Do not use it as a
build input or as an upstream for a new client.

## Direct workspace routing (2026-12-14)

For Workspace Lite, a live elected Core still fences admission. The shared
gateway sends each of the six workspace calls over the selected target's
authenticated TPN socket. Device discovery and election remain control
operations. No workspace command may be retried through a Core relay.
Reopen old connector workspaces to get a grant-bound TPN handle. A phone
can hold the lease without receiving another device's workspace content.
This change grants no new execution capability to a phone.

The shared desktop candidate registers the target when the verified workspace
profile is active. The native adapter still owns local consent, private
storage, root selection and execution. Both desktop packagers use
`scripts/shared/stage-router-source.mjs` from the same reviewed revision.

Roll out compatible clients before enforcing the gateway change. Keep the
existing OAuth, owner-v2, platform and TPN bindings. For a signed-file
member with no Owner V2 decision, a trusted operator must independently
verify the approved grant. On Windows the installed grant import utility's
`--tpn-pin` mode verifies the existing grant and emits only the per-node
digest and expiry. Compare with the approved grant before merging the entry
into the private `DCE_TPN_SIGNED_GRANT_PINS` JSON object. Never accept a pin
from a socket advertisement. Missing, expired or mismatched pins fail closed.
Any V2 decision, including revocation, precludes using a V1 pin. Do not
commit live bindings, signed packets, authorization data or deployment files.
Verify direct receipts before completing rollout. On failure restore the
previous compatible versions and reconcile any uncertain operation first.
