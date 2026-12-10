# ADR-0001 — Separate Core authority from ingress transport

**Date:** 2026-12-10

**Status:** Accepted evaluation scope; transport replacement not yet selected.

**Scope:** DCE public MCP ingress, not a rewrite of Agent-to-Core task transport.

## Context and decision history

| Date | Evidence | Decision / constraint |
| --- | --- | --- |
| 2026-10-10 | `5cb6a12` | Single stable ngrok ingress, authenticated outbound SSE + POST. WebSocket explicitly considered; unnecessary duplex complexity for the then-current tasks. |
| 2026-10-12 | `33230f1` | Confirmed minimal standby transport candidate, quota-aware reconnect, sticky leader, fencing and no replay. |
| 2026-10-13 | `3ed35fc` | Outbound SSE bootstrap replaces tailnet routing. |
| 2026-10-23 | `c0dfe6b` | ngrok free quota exhausted; migrate existing ingress to Cloudflare Tunnel. |
| 2026-12-08 | `c5b10dc` | Separate test origins enable explicit host discovery and authenticated membership proof. |
| 2026-12-09 | `80f5c3f` | Independent fixed Gateway selects the HTTPS origin of the committed, acknowledged live Core. |
| 2026-12-10 | `1b7699b` and subsequent physical route baseline | Real executable Router lease handoffs and fixed Gateway transport/denial observations; manual connector setup exposes onboarding cost. |

The earlier constraints favored reuse and small incremental changes. With an independent cloud authority and Gateway already present, an outbound shared connection service is now a plausible incremental alternative. Earlier SSE was not a mistake; the requirements changed. Distinct tunnels were a simple means of deterministic origin selection, not a DCE election requirement. Provider replicas sharing one tunnel do not enforce Codas lease ownership.

## Separate responsibilities

- Authority: existing signed membership, eligibility, durable acknowledged revision, live lease and fencing. No transport may mint authority or select a replacement from mere socket presence.
- Public MCP: stable URL and independent OAuth issuer, token status/revocation, local Router scope and workspace binding. Keep these unchanged.
- Agent/Core transport: existing authenticated SSE downstream and POST result/heartbeat, with legacy polling compatibility. Preserve it; a new public-ingress transport does not imply a global SSE rewrite.
- Gateway/Core transport: independently replaceable request/response adapter; candidate connections may exist without execution permission. No retry or replay after ambiguous dispatch.

## Alternatives to compare

| Option | Reuse | Cost/risk to test |
| --- | --- | --- |
| Dedicated Tunnel per eligible Core (baseline) | Existing fixed HTTPS forwarding; physical verification | Provider resource lifecycle, token setup, origin outage, eventual propagation |
| Shared authenticated SSE + POST | Existing downstream event/result protocol patterns | Connection routing and return correlation at independent cloud service, buffering, result POST overhead, connection expiry |
| Shared authenticated WSS | Same DCE authority and execution interfaces; one duplex connection per device | Session identity, backpressure, reconnect, message correlation, provider runtime eviction and proxy behavior |

Do not pick WSS solely because it is newer or duplex. Both shared alternatives avoid creating one Tunnel per candidate; neither requires replacing existing device-to-Core SSE. Maintain a single logical ingress, with per-network isolation and capacity testing rather than a single global connection bottleneck.

## Evidence and limitations

Physical baseline: three successful elected-origin negative probes across epochs 10, 11, 12 (Mac -> Windows -> Mac), both dedicated connectors healthy. A first fixed-Gateway probe returned 502; three subsequent probes returned 401. Direct standby returned 503. Earlier disconnected upstream produced 530; returning authorized Core restored 401. A 401 here proves forwarding and denial, **not successful authorized task execution**. Local real DevSpace fixture reads passed independently. Full OAuth callback and authorized remote read remain open. No new shared transport implementation or production deployment is claimed.

## Acceptance and selection criteria

1. Same public MCP URL, issuer, membership and local scope across transport changes; no manual provider operations per new device. Preserve existing Agent/Core SSE compatibility.
2. Physical Mac and Windows bidirectional takeover, former Core rejoin without preemption, no dispatch to stale/revoked session; fresh live lease check at execution.
3. Same OAuth client authorized fixture read before/after takeover; reject other paths, stale workspace handles, forged device IDs, expired/revoked tokens. No public mutation probe unless separately scoped.
4. Measure repeated failover/reconnect latency, p50/p95 read latency, success rate, bytes/request counts, concurrent connected candidates, memory and backlog limits. Record sample size, faults and environment; do not invent performance comparisons.
5. On lost response after dispatch, return an unknown-outcome receipt; no automatic re-dispatch. Pre-dispatch absence fails closed. Test restart, wake, disconnect, stale responses and backpressure. Long-lived streaming is a separate acceptance gate.
6. Keep baseline branch/commit reachable and production untouched until selection, regression, actual OAuth and user acceptance. Merge only reviewed work. Remove experiment worktrees/branches only when clean, inactive and integrated, or explicitly abandoned with a recoverable reference; do not force-delete unrelated worktrees.

**Current decision:** evaluate shared SSE+POST and WSS in isolation before investing in automatic dedicated-Tunnel provisioning. Until evidence supports replacement, retain the existing Tunnel architecture as the control and rollback option.

### Experiment update — 2026-12-10

The first cross-platform loopback comparison is complete: [method and results](../experiments/dce-transport-20261210.md), [per-run summaries](../experiments/dce-transport-20261210.json). Both shared modes passed bounded synthetic DCE/failure checks, and WebSocket led the local latency comparison on both hosts in all six rotated runs. Prioritize a shared WSS cloud Beta using existing authority and local authorization; preserve existing device-to-Core SSE. This is a provisional evaluation choice, not approval to replace the transport in production. The public OAuth/real DevSpace gate and cloud recovery/cost measurements remain open.

The owner approved proceeding with WSS. Isolated cloud Beta deployment is now verified, using the same existing journal and OAuth bindings. Both physical devices established WSS sessions and acquired valid leases in Mac → Windows → Mac order (epochs 13–15); a returning Mac remained a candidate while Windows held a healthy lease. Both local real DevSpace fixture preflights passed. The public authenticated task round-trip, WAN performance and production lifecycle remain separate open gates. The prior dedicated-Tunnel version is retained for rollback.
