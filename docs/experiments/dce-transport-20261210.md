# DCE shared transport comparison — 2026-12-10

## Scope and method

Compare direct HTTP (local proxy-path control, not actual Cloudflare Tunnel), shared SSE+POST and shared WebSocket on two physical machines. Node 22.23.2 on macOS and Node 24.21.0 on Windows. All sockets bound to loopback, cleartext HTTP/WS; no WAN, TLS, proxy or Cloudflare runtime overhead. Nine normalized source/dependency file hashes match across hosts. Locked experimental `ws` dependency, no production dependencies changed. Actual existing DCE election functions and extracted `selectDceCore` are used, but the authority clock and membership/auth are synthetic. Actual temporary file reads with exact marker verification; no real DevSpace or OAuth in this experiment.

Each machine ran three fresh processes with cyclic order rotation, 12 warm-up calls, 120 sequential reads and 64 reads in batches of eight per mode per run. Timing ends on response receipt before assertions; expected markers preloaded outside timed region. Results contain per-run percentiles, not pooled percentile estimates. 360 sequential and 192 concurrent reads per mode per machine (3,312 timed reads across both machines and all modes). Raw per-run summaries: `dce-transport-20261210.json`. The `wss` mode label in the fixture denotes **cleartext WS**; TLS is not measured.

| Host | Mode | Sequential P95 range (ms) | Median of three P95s (ms) | Concurrent P95 median (ms) |
| --- | --- | ---: | ---: | ---: |
| macOS | HTTP | 1.834–3.368 | 2.088 | 6.163 |
| macOS | SSE+POST | 1.705–3.709 | 3.432 | 6.743 |
| macOS | WS | 0.174–0.381 | 0.296 | 0.564 |
| Windows | HTTP | 1.051–1.282 | 1.237 | 8.954 |
| Windows | SSE+POST | 1.212–1.438 | 1.263 | 8.454 |
| Windows | WS | 0.416–0.501 | 0.451 | 0.809 |

All six runs completed with successful fixture checks. Each mode passed no-leader denial, same-leader reads, A→B→A, nonpreemption, dropped result without automatic re-dispatch, stale response fencing, wrong operation denial and pending revision denial. Shared modes additionally passed duplicate/unauthenticated connection rejection, wrong-session result rejection, disconnected current Core fail-closed, and reconnect recovery. SSE requires one result POST per task; WS returns the result on the existing socket. The reported JSON byte counts are application envelopes only, not network bytes or billed provider requests. HTTP control has a different envelope and no session setup; not a claim about actual Tunnel latency. Sequential ordering and different Node versions are limitations; comparing within each host mitigates them. No real election latency measured (synthetic clock advance). Full existing Node regression on Mac: 159 pass, zero fail, 3 existing skips.

## Provisional selection

Prioritize shared WebSocket over shared SSE+POST for a **separate public-ingress Beta**; do not rewrite existing Agent/Core SSE. All six per-host repetitions favor WS for this bounded workload. Cloudflare's documented WebSocket Hibernation API also supports preserving idle inbound connections while reducing duration charges, a relevant advantage for intermittently active devices. SSE remains a possible fallback, and dedicated Tunnel remains the verified control/rollback. This is not a measured cloud cost or a production decision. Sources checked 2026-12-10:

- https://developers.cloudflare.com/durable-objects/best-practices/websockets/
- https://developers.cloudflare.com/durable-objects/platform/pricing/
- https://developers.cloudflare.com/workers/platform/limits/

## Outstanding gates

Real shared WSS on an isolated cloud deployment with both physical devices; live DCE membership/lease and token revocation checks on every dispatch; actual OAuth/DevSpace bounded read before/after failover; runtime eviction/hibernation, reconnection after sleep and network failure, bounded payload/backpressure, response loss and stale-session tests. Measure WAN latency, recovery time, idle resource consumption and concurrent scale. The experimental broker holds pending calls in memory and uses injected synchronous authority; not a deployable cloud/session security implementation. No automatic migration, no deletion of the baseline, no production modifications. Keep new device pairing provider-agnostic; select automatic dedicated Tunnel provisioning only if comparison fails.

Reproduce in the isolated worktree: `npm ci --prefix scripts/transport-comparison --ignore-scripts`, then `node scripts/transport-comparison/run.mjs 0` (repeat for 1 and 2). Dependencies only in experiment folder; clean temporary fixture files on completion.
