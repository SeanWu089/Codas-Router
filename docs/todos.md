# Todos

## 2026-11-23 — Codas-Router and Mac release

- [x] Unify current repository, package, display and release-artifact naming as Codas / Codas-Router / Codas-mac, retaining required installation/protocol compatibility identifiers.
- [x] Integrate the complete Mac 0.3.12 source, stable layout, matching device-dot order, ZIP-only build, exact-path login launcher and recoverable installer.
- [x] Add generic portable installer packaging and include focused menu regressions in the standard Mac test command.
- [x] Verify the final source locally: 50 Node tests, the full native Mac suite, 24 offscreen dot renders, eight installer-fault cases, six migration cases, signed build and portable installer --plan. The release PR/main workflow supplies the additional hosted CI record.
- [x] MACUI-04 / MACUI-05 — User accepted the installed rename and current visible device-order repair. This does not imply additional physical service or reboot scenarios were performed.
- [ ] MACUI-03 — After a natural login/reboot, verify exactly one Codas-mac application at ~/Applications/Codas-mac.app and correct device order. Preserve the earlier recurrence report until this check is accepted.
- [ ] MACCLEAN-01 — Resolve any cleanup_deferred entries from a local install through authorized access. Preserve verified backup archives; do not claim every historical application is retired when a rename or LaunchServices cleanup was denied.

## 2026-10-28 — Reconciled runtime baseline

- [x] Read production source directly with local tools; expanding connector allowed roots is unnecessary. Recover active runtime modules onto the PR #1 baseline and verify regressions (80 Node, 26 Python).
- [ ] Integrate this source-reconciliation checkpoint into develop after the final branch review. Preserve PR #1 release-helper changes; runtime promotion is separate.
- [ ] Android wireless Agent: paired HTTPS/SSE connection, local access switch, phone information command, APK installation with system confirmation, launch and accessibility screenshots/gestures. User approved ordinary Android authorization prompts; no USB dependency or on-phone build requirement.
- [ ] AND-01: USB disconnected; enable phone access. Expected: correct phone discovery and successful phone-side identity operation. Awaiting implementation/physical acceptance.
- [ ] AND-02: disable access, then request an action. Expected: no new phone action executes. Awaiting implementation/physical acceptance.
- [ ] AND-03: deliver a known APK, confirm system installation, launch it. Expected: intended package/version runs without USB. Awaiting implementation/physical acceptance.
- [ ] AND-04: grant control permission and test a screenshot/tap/swipe in an unlocked test app. Expected: observable intended transition. Awaiting implementation/physical acceptance.
- [ ] AND-05: switch Wi-Fi/mobile data. Expected: recover the same phone identity without replaying expired actions. Awaiting implementation/physical acceptance.

## 2026-10-28 — GitHub synchronization

- [x] Preserve the original private development branch and uncommitted files;
  prepare a separate public-safe source snapshot from published history.
- [x] Add CI coverage for `develop` and portable production-helper tests.
- [x] Verify 53 Node tests and the initial 13 isolated Python tests, shell syntax and diff hygiene.
- Integration gate: [PR #1](https://github.com/SeanWu089/CodasSol-Router/pull/1)
  targets `develop`; its merge status and CI results on GitHub are authoritative.
- [ ] Review other unpublished branch/tag histories separately before pushing;
  preserve branches containing device-specific deployment records locally.
- [ ] Reconcile production-only Router modules before any whole-source runtime
  promotion. Existing SEC-01, NET-03 and CF-03 user acceptance remains pending.
- [x] Reproduce and fix deployment serialization, externally linked inputs,
  foreign-current protection and durable interruption recovery; verify the
  expanded isolated regression suite before integration.
- [x] Verify 26 helper tests, including recovery to the previous release when
  an interrupted candidate is missing or damaged; retain all 53 Node tests.
- [ ] Before production adoption, rehearse the updated helper in an authorized
  maintenance window after reconciling production-only modules. Physical
  sleep/wake, restart and reboot acceptance is still outstanding.

The original local project-state draft remains unchanged. Public notes omit
real deployment identities and addresses in accordance with `SECURITY.md`.

- [x] Promote the Mac Device Registry v1, path-routing fail-closed fix and Mac menu app v0.3.2 into `develop`/`main` after Node + macOS regression suites pass, updating public release-status notes. Do not present the Windows Mac-offline v0.2 milestone as completed.
- [ ] Keep the root Android worktree's uncommitted `docs/thoughts.md` intact; retire only clean, merged temporary Worktrees, and do not delete the three active dirty development checkouts.

- [x] Create a dedicated `fix/windows-v0.2-unified` worktree branch based on the distributed Router v0.2 branch, without modifying the Android worktree.
- [x] Port the independent Windows DevSpace startup-path fix into v0.2, add install/upgrade regression contracts, and build an address-free Windows node archive.
- [x] Install Mac Router v0.2 into its actual LaunchAgent runtime, recover from transient launchd registration failure, and verify protocol 2 plus backend reachability.
- [ ] Install the new v0.2 node on the intended physical Windows computer and verify `/_codassol/health`, authenticated protocol-2 peer info, DevSpace tools, scheduled tasks, and Mac-offline execution.
- v0.2: [in progress] Independent Router node on Windows and macOS, trusted peer discovery, peer execution, owner-side bindings, and a Mac-offline failover integration test.
- v0.2 next: optional stable client ingress, automated node discovery/reachability, and peer-token rotation/revocation before Internet-facing use.

- Add CI regression coverage that builds the Windows public bundle and asserts no private Router address is embedded.
- Add a reproducible end-to-end remote `open_workspace` integration test with a follow-up workspace-bound operation.
- Add release automation that generates checksums and validates bundle contents before publishing.
- Add Agent revocation/token-rotation commands before recommending Internet-facing deployments.
- Add a version/protocol handshake so the Router can identify incompatible or outdated Agents.
- Add backend health to Agent heartbeats and expose distinct states such as online/backend-ready/backend-degraded.
- Add an Agent-side DevSpace supervisor/restart path so a remote machine can recover from a dead local execution backend without requiring an interactive login or reboot.
- [x] Device Registry v1 backend: persist metadata and installation UUIDs, authenticated list/rename API, deterministic peer synchronization, same-ID collision protection, and offline/non-routable device status.
- [ ] Device Registry v1 client: local-first Tailscale-style device list with live status, device detail, and authenticated rename on Mac/Windows/Android (iOS subsequently).
- [ ] Device onboarding: create immutable per-device enrollment identifiers for legacy hostname-based Agent IDs, including RedMagic registration. Never silently migrate existing router/device identities or workspace bindings.
- [ ] Test device directory on two physical PCs with bidirectional trusted peer connectivity. Peer synchronization is presently covered by local multi-Router integration tests.
- [x] Build CodasSol Mobile Android V0 as a lightweight native Kotlin control client under `mobile/android/`.
- [x] Verify the RedMagic physical-device path end to end: ADB authorization, debug APK build/install/launch, USB reverse tunnel, healthy Router response, failure state, and recovery.

- [x] Build a minimal macOS menu bar UI that independently probes DevSpace and Router health and offers start/stop for menu-managed DevSpace only.
- [ ] Test a fresh start/stop cycle with no pre-existing DevSpace process; preserve the presently active live connection until a safe test window.
- [ ] Add optional Login Items registration, error details/log viewing, and a packaged signed release after first-pass user feedback.
- [x] Safely migrate externally started DevSpace to a managed macOS LaunchAgent with an independent migration worker, watchdog, and legacy rescue fallback. Completed after notifying the user of the expected brief interruption.
- [x] v0.2 pre-migration: build a stable location-independent DevSpace helper with package/Node fallback discovery and guarded LaunchAgent lifecycle, improve status diagnostics and icon opacity, and exercise path-failure regression tests.
- [x] Verify a LaunchAgent start/stop cycle with an isolated mock DevSpace service and an app-independent startup helper prior to physical migration.
- [x] Execute the live one-time migration using the independent launchd worker and confirm the new managed PID and Router backend health; no fallback was needed.
- [ ] At a separately announced maintenance window, verify the real GUI-controlled Stop/Start cycle and a clean macOS login/reboot. Isolated LaunchAgent tests have passed, but full physical reboot behavior is not yet verified.
- [x] Use the new black-and-white Sean image only for the macOS menu bar template; retain the existing blue Finder/application icon unchanged.
- [x] Build a CodasSol-mac v0.3 menu-bar device popover with local-first list, per-device detail, rename via Registry v1, local DevSpace start/stop/diagnostic actions, and legacy Router fallback that never invents online state.
- [ ] Deploy Registry v1 to the actual Windows Router and verify cross-node peer names, backend health and rename propagation. Mac Router Registry v1 was deployed and verified on 2026-10-10.
- [ ] Finalize secure client pairing/credential distribution and realtime push subscriptions for Windows/Android/iOS; current macOS implementation reads only local admin state and polls every 8 seconds.
- [x] v0.3.1: polish legacy UI by hiding development warnings, listing both Agent and Peer records while excluding unregistered phones, suppress unsupported renames, and verify DevSpace listener ownership before Stop.
- [x] v0.2 path-routing repair (staged): add authenticated MCP device discovery and explicit selection, deny wrong-machine fallback, and cover tilde/Windows-path behavior with regression tests in `fix/device-routing-v0.2`.
- [x] Back up and deploy Mac Router-only routing repair with detached rollback worker (2026-10-10; source `864e368`, 45 tests passed; Router PID changed, DevSpace PID preserved, Router health and Registry v1 verified).
- [x] After approval, switch the fixed-domain ngrok ingress from DevSpace `localhost:7676` to Mac Router `localhost:17676` with detached rollback protection. Public health and authenticated public MCP `tools/list` / `codassol_list_devices` passed; preserved original ngrok configuration and Router/DevSpace processes.
- [ ] Confirm refreshed ChatGPT connector tool metadata: public MCP offers `codassol_list_devices` and optional `device_id`, while the current session's callable tool schema still lists the original six DevSpace tools. Do not claim automatic device discovery is available to every current ChatGPT session until refreshed.
- [ ] Verify physical Windows legacy Agent `open_workspace` and `exec_command` via Mac Router. Existing `Windows node B` workspace-bound remote exec still returned an internal connector error despite online heartbeat; do not re-enroll, delete bindings or infer backend readiness from presence.
- [x] Fix misleading Mac menu bar status on `fix/mac-device-execution-status-v0.2`: distinguish Agent heartbeat from execution verification, show unknown Agent backend as unverified, add legacy API and state-label regression tests; build and install Mac GUI v0.3.2 with guarded rollback while preserving Router/DevSpace/ngrok processes.
- [ ] Deploy the Router `/_codassol/devices` API tri-state `backendReachable` fix in an approved Router maintenance window; current production API still reports heartbeat as backend reachability, but Mac v0.3.2 renders Agents defensively without implying execution works.

- [x] 2026-10-13: Remove obsolete Windows node B registration, retain current Windows outbound node, install Mac v0.3.3 live network/ingress status and invalidate stale green indicators; verify build, fixtures and live model. Source: fix/mac-live-connectivity in CodasSol-Router-mac-status.

- [x] 2026-10-13: Complete Mac menu v0.3.4 install/verification: move Connection into This Device detail, keep registered Windows visible independent of external checks, show live HTTPS request/payload-byte totals and rates. Windows reconnect is not a deployment prerequisite per Sean; do not expand into Windows recovery.

- [x] 2026-10-14: Verify Mac through the CodasSol plugin, fix online Windows green indicator and local-row external-probe coupling; build/test/install menu v0.3.5 without restarting connection services.

- [x] 2026-10-14: Explain HTTPS request count and install clickable request categories/recent logs with private metadata, preserve pre-classification totals, reduce repeated public checks on panel opening.

- [x] 2026-10-14: Audit icon/list/detail consistency, replace independent icon condition with shared aggregate state, expire local health, test connected/partial/checking/offline and recovery, install menu v0.3.7.

- [x] 2026-10-14: Fix hidden request-page Back navigation, pin subpage return outside scroll content, reset scroll when routes change, build/install menu v0.3.8.

- [x] 2026-10-14: Verify Mac access after grey-icon report, distinguish partial peer outage with orange dot instead of dimming usable local connection, build/test/install menu v0.3.9.

- [x] 2026-10-14: Add outside-click/app-deactivation dismissal, preserve panel interactions, remove event monitors after closure, build/install menu v0.3.10.

- [x] 2026-10-15: Isolate macOS production away from iCloud Desktop under Application Support, introduce versioned releases/guarded deployment, retarget all three LaunchAgents and verify restored end-to-end CodasSol access.
- [ ] 2026-10-15 follow-up: Verify reboot/login persistence of the new macOS production LaunchAgents. iCloud Git metadata and essential source files were hydrated and project folder marked Keep Downloaded, but project-level release scripts remain uncommitted pending focused review.


## 2026-10-22 — Cloudflare ingress migration

- [x] Configure new Cloudflare DNS/tunnel, private credential and login LaunchAgent; migrate DevSpace publicBaseUrl with backup/rollback; verify HTTPS, missing-auth rejection, PKCE OAuth and actual Mac workspace/hostname execution.
- [ ] Switch/recreate the app-backed CodasSol connector with `https://router.example.com/mcp`, then reauthorize and perform an actual connector tool call. Existing connector migration is not complete.
- [ ] Before the next Router promotion, update the production deployment helper's old ngrok public-health target and validate the change.
- [ ] Verify installed menu-app ingress monitoring against the Cloudflare route; record any old-ngrok coupling before changing it.
- [ ] Migrate each intended Windows outbound node to the new ingress only after selecting/verifying its physical identity; preserve credentials and enrollment IDs. Not part of the verified Mac path yet.

### User acceptance — awaiting explicit user confirmation

- [ ] CF-01 — In the app, connect CodasSol using `https://router.example.com/mcp` and complete existing owner-password authorization. Expected: authorization stays on the new domain and the connector connects. Status: untested; no user confirmation yet.
- [ ] CF-02 — After CF-01, ask CodasSol to read a known Desktop project file or run hostname. Expected: returns the intended Mac result without ngrok. Status: untested by user; automated HTTPS workspace/hostname verification passed separately.
- [ ] CF-03 — At a convenient time, log out/in or reboot Mac, then repeat CF-02. Expected: Cloudflare tunnel starts automatically and Codas works. Status: untested; no reboot performed.


## 2026-10-22 — Security audit and reconnect follow-up

- [x] Reproduce backend-error authentication fail-open in an isolated mock; prepare and deploy fail-closed ping verification without false OAuth401 responses. Latest version stable-20261022-112732-3aa1ac; 53 tests passed and actual Codas discovery/hostname verified.
- [x] Enforce HTTPS/minimumTLS1.2 and loopback-only Router binding; preserve backups and verify HTTP301 plus loopback listeners.
- [x] Verify restored Codas app through real workspace and command calls. Prior connector-migration execution item is complete; user-facing acceptance remains separate below.
- [x] Reconcile production-only src enhancements in isolated source checkpoint 37fbce9 (2026-10-28); integration into develop and production promotion remain separate pending steps below.
- [ ] Complete remaining security review scope (release/update scripts, mobile code, transitive dependency checks and intended physical Windows runtime) before any claim of a comprehensive all-platform audit. Do not infer Windows identity/readiness from Mac success.

### User acceptance — preserve reported reconnect failure

- [ ] SEC-01 — Sean reported repeated reconnection on intermediate release stable-20261022-111907-071a0b. Repaired in stable-20261022-112732-3aa1ac; awaiting user retest: use Codas several times in the same chat. Expected: device discovery and Mac file/hostname calls succeed without repeated Owner-password login. Automated verification passed; user confirmation still pending.
- [ ] SEC-02 — From another LAN device, direct Mac:17676 should be unreachable, while the authenticated HTTPS Codas MCP endpoint works. Awaiting user test; automated listener inspection shows loopback only.
- [ ] SEC-03 — Existing CF-03 physical logout/login or reboot test remains untested. Do not mark passed from a LaunchAgent state alone.

- [ ] NET-01 (2026-10-23, awaiting user test): After normal network switching/sleep-wake, use @Codas to read a Desktop project. Expected: connection recovers without reinstall or repeated authorization. Public HTTPS and real Mac tool calls were verified after tunnel DNS adjustment; long-term recovery remains untested.

- [x] NET-02 automated: supervisor startup grace, consecutive failures, recovery reset, private metrics, and owned-process shutdown regression tests (5) passed.
- [ ] NET-03 user acceptance: after natural sleep/wake or Wi-Fi switching, wait up to several minutes and use Codas again. Expected: automatic recovery without entering owner password. Awaiting user confirmation.

## 2026-10-23 — Cloudflare migration checkpoint
- [x] Isolate Mac fixes from Android branch and verify 53 Node / 5 supervisor tests.
- [ ] SEC-01 user acceptance: use Codas repeatedly without repeated owner-password login; awaiting explicit confirmation.
- [ ] NET-03 user acceptance: after sleep/wake or network switching, verify automatic recovery; awaiting explicit confirmation.
- [ ] CF-03 user acceptance: verify automatic startup after logout/login or reboot.
- [x] Recover production-only Router enhancements into tested checkpoint 37fbce9 (2026-10-28); no production promotion performed.


## 2026-10-28 — Android wireless preview checkpoint

- [x] Compare active production source locally without expanding Codas allowed roots; recover routing/SSE/diagnostic/traffic modules on `fix/runtime-source-reconcile` (37fbce9), based on merged develop 2e339ef. 80 Node and 26 isolated Python checks passed. Production was not restarted or deployed.
- [x] Implement native Android outbound HTTPS/SSE Agent, encrypted device credential, user-controlled access switch, bounded native commands, APK download/hash/package verification and explicit system installation confirmation; add permission-free Test Pad fixture.
- [x] Build/install preview.2 (versionCode 3); build and lint passed (zero lint errors), 19 JVM protocol checks passed. Six native protocol checks passed on preview.1; debug instrumentation APK removed after setup. USB reverse list was empty.
- [x] Verify public MCP path on preview.1: phone workspace/info, HTTPS APK download and system-confirmed installation, launch, screenshot, tap and swipe after unplugging USB. User explicitly confirmed installation/unplug and Taps: 1 / Swipes: 1.
- [x] Add session-created-at guard to preview.2: reject jobs created before the current access session, alongside generation, expiry and deduplication checks. Router returned DEVICE_OFFLINE after the user disabled access. Stale-session rejection has JVM coverage; no real queued-job replay acceptance is claimed.
- [ ] Finish preview.2 unplug/reconnect smoke test and user acceptance below.
- [ ] Review/integrate source checkpoints into develop; keep production deployment and main promotion separate. Android work is isolated on `feat/android-wireless-agent`; develop ancestry is conflict-free at this checkpoint.

### Android user acceptance (separate from automated checks)

- [ ] AND-01 — Open access, unplug USB, keep phone unlocked; issue phone info and launch Test Pad through Codas. Expected: correct phone responds over Wi-Fi/mobile data. Preview.1 passed with explicit unplug confirmation; preview.2 awaiting retest after update.
- [ ] AND-02 — Close access, then issue a phone request; reopen and send a new request. Expected: closed access rejects requests and old queued work does not execute after reopening. User confirmed closing preview.1; Router returned DEVICE_OFFLINE. Preview.2 stale-task guard automated checks passed; physical reopen/queued-task acceptance pending.
- [x] AND-03 — Receive Test Pad APK, confirm installation on phone. Expected: installed app launches. Preview.1 user confirmed “已安装并拔线”; remote install status reported installed version 1.0 and launch/screenshot succeeded. No silent installation is promised.
- [ ] AND-04 — With USB unplugged, remotely tap once and swipe once in Test Pad. Expected: both counters advance and screenshot agrees. Preview.1 user confirmed “计数正确” at Taps: 1 / Swipes: 1. Preview.2 awaiting retest following the access-session fix; prior success retained.
- [ ] AND-05 — With access enabled, switch Wi-Fi/mobile network and briefly background Codas; return and issue a new request. Expected: reconnect without re-pairing. Untested; OEM battery restrictions, extended background operation and reboot remain unverified. Restarting the app/device deliberately leaves access off.


## 2026-10-28 — Confirmed reconnect, integration and cleanup work

- [x] Reproduce stale-consumer conflict and add bounded phone stream leases; regressions and guarded Router rollout passed.
- [x] Install successive repairs through preview.6; bounded acceptance is recorded below and prior failures retained.
- [ ] AND-06 — With access on and background permission granted, return Home/Back and lock the phone; issue info repeatedly, then unlock and run visual controls. Expected: connection survives background/lock; screenshot/gestures require unlock. User reported failure on preview.2; awaiting repaired-version retest.
- [ ] AND-07 — Interrupt connectivity, restore it and issue a fresh request. Expected: automatic reconnect without re-pairing or manually restarting Codas, and old queued operations do not run. Awaiting physical test; lease expiry and old-ACK isolation passed automated checks.
- [ ] After physical acceptance, integrate reviewed Android/reconciliation/recovery commits into develop (user explicitly authorized). Keep main separate.
- [ ] After integration, remove only clean, fully merged, unused worktrees; preserve all dirty worktrees and unknown ignored artifacts. No blanket stash, reset or forced removal.

- [x] Build preview.3 with explicit same-signer/newer-version Agent update and prepare USB-free browser bootstrap delivery for existing preview.2.
- [ ] AND-08 — On preview.3 or newer, request update_agent with a newer same-signed APK, approve on phone and reopen Codas; verify agent_version_code. Expected: successful upgrade retaining pairing; wrong signer/equal or lower versions rejected. JVM gates passed, full device update not yet verified.

### Latest Android acceptance status (2026-10-28)

- AND-01 / AND-04: preview.3 unplugged operation and counters 2/2 explicitly confirmed by user; preview.4 awaiting retest after connection-state repair.
- AND-06: **failed on extended preview.3 run** — user observed repeated old-connection release/connecting after initial 113-second screen-off success. Preview.4 diagnostic build installed; investigate and retest before integration.
- AND-07: automated interruption/recovery succeeded on preview.3; separate user acceptance still pending.
- AND-08: wireless self-update attempt timed out; no successful on-phone upgrade acceptance. Preview.4 installed with temporary USB for diagnosis.
- Keep PR #2 draft until wireless/background acceptance; do not remove worktrees or discard uncommitted work.

- AND-06 preview.4: **failed**, repeated request timeout during extended lock/unplug test; user confirmed unplugged. Retrieve phone connection diagnostics without resetting switch/application, then repair and retest.

- AND-06 preview.5: awaiting retest after exact previous-stream replacement. Preserve preview.3/.4 failures above. Need sustained unplugged locked info, unlock visual controls, and AND-02 switch-off rejection before merging PR #2. Public-network intermittent TCP timeouts remain under investigation.

- Preview.5 automated AND-07 recovery passed; final user acceptance pending. Next: unplugged lock test, unlocked Test Pad controls, then explicit off/reopen rejection check (AND-01/02/04/06). User asked to unplug and lock; do not mark passed until confirmed.

- Preview.5 AND-01/06 automated unplugged continuation: 6/6 real public requests passed over 170 s, including five locked samples. User confirmed physical unplug/lock; corrected previous “connecting” remark as old feedback. Awaiting unlocked Test Pad and switch-off/reopen acceptance; do not classify that remark as a preview.5 failure.

- AND-04 preview.5: user explicitly confirmed Test Pad Taps 3 / Swipes 3 after wireless launch/screenshot/tap/swipe. Preview.6 callback isolation is built, awaiting installation and transport retest; no server redeployment required.
- AND-08: phone reports idle/install permission true. Preview.6 same-signer/higher-version APK ready. Temporary external download hosting was blocked by automatic approval review; explicit user approval requested before publishing.

- AND-08: user explicitly approved temporary HTTPS publication of the single Preview.6 APK. Hosting established; phone accepted exactly one update_agent task and reported downloading. Await hash/package/signer/version verification, user system-install confirmation and post-update version check. Close temporary hosting after delivery.

## 2026-10-28 — Android Preview.6 acceptance checkpoint

- [x] AND-01 / AND-03 / AND-04 — User confirmed physically unplugged operation, Test Pad installation and counters 3/3 after wireless launch/screenshot/tap/swipe. Earlier 1/1 and 2/2 confirmations remain historical evidence.
- [x] AND-02 basic switch cycle — User confirmed off; Router returned DEVICE_OFFLINE after presence detection lag. User reopened and confirmed remaining in Codas; a fresh info request succeeded on version 7. Session-generation/old-job cutoff checks passed automatically; physical replay of a queued mutation has not been demonstrated.
- [x] AND-06 bounded background/recovery — Preview.5: 6/6 public requests over 170 seconds. Preview.6: 4/5 over 180 seconds while locked; one timed out and subsequent requests recovered without user intervention. User explicitly confirmed homepage had returned to connected before closing access. This passes bounded recovery, not uninterrupted public-network reliability.
- [x] AND-08 wireless self-update — User approved temporary APK hosting and confirmed system installation/reopening without USB. Actual Preview.6/versionCode 7 and retained pairing/accessibility verified. APK download/hash/package/signature/version checks passed; temporary hosting stopped.
- [ ] AND-05 / AND-07 extended physical network-switch/endurance acceptance remains open. A controlled short cellular interruption recovered automatically with original network settings restored, but no long-duration or reboot acceptance is claimed.
- [x] Source checks — 84 Node / 26 Python release-helper tests, Android build/lint, 23 JVM protocol assertions, four access-session assertions and controlled stream-callback race tests passed. CI also runs pure protocol and stream checks.
- Integration is authorized for this accepted preview checkpoint; retain intermittent public-network timeout as an unresolved limitation. Main promotion and distributed coordinator takeover remain outside scope.

## 2026-11-25 — Android stable-source integration

- [x] Preserve the accepted Flutter UI and native recovery source as a Git checkpoint; exclude generated build output and private diagnostics.
- [ ] AND-UI-01: Verify integrated Preview.9 visual state, fresh remote info, switch-off and reconnect on the actual phone. Earlier physical info and installation evidence remains valid, not an extended stability guarantee.
- [ ] AND-UI-02: Verify user-mediated system permission and APK confirmation flows on the actual phone.
- [ ] AND-05 / AND-07: Extended network-switch and background reliability remain separate physical acceptance checks.

## 2026-11-26 — Native macOS menu popover 0.3.13 / build 17
- [x] Automated: native typecheck; device-client, layout and menu status-dot regressions; eight installer fault-injection checks; launcher regression; signed candidate and installer preflight.
- [x] Installed with guarded rollback backup; local Router and DevSpace listener PIDs unchanged, both health checks passed.
- [ ] MAC-UI-01 — User confirms the actual menu-bar appearance, click-away dismissal, online/offline rows, usage detail and scrolling.
- [ ] MAC-UI-02 — User confirms local settings and Add device guidance; actual re-enrollment is not yet verified. Secure revocation and identity-preserving re-enrollment require Router protocol support and are not implemented by this UI-only release.
- [ ] MAC-UI-03 — Reboot/login and sustained remote execution acceptance remain separate.
- [x] Recover the 0.3.13 source patch in an isolated clean checkout; include the provider-neutral health regression and align CI packaging with 0.3.13. Node and native Mac regression suites, signed build and source-only installer preflight passed.
- [ ] Integrate the recovered source checkpoint into the authoritative checkout and publish through the reviewed Git workflow. Preserve unrelated dirty changes and the original patch until recovery is verified. No backend deployment required.

## DCE shared-WSS acceptance checkpoint (2026-12-10)

- [x] Physical macOS offline to Windows Core takeover and actual scoped ChatGPT workspace read (owner confirmed).
- [ ] Owner rejoin without preemption, crash/reboot recovery, remaining production cutover gates.

## 2026-12-12 — DCE steady-path optimization checkpoint

- [x] Source-level slice: deferred healthy tick, admission timing, single online atomic proof with verified local floor; 15 focused and 201 full-suite passes (4 skips). No install or cloud deployment.
- [ ] DCE-01/A02 — Complete matched live baseline and candidate measurements, at least 100 calls per scenario, per-stage timing and gateway/packaged-runtime provenance. Current two-call Connector sample is not acceptance.
- [ ] DCE-02/03/04 — Decouple healthy background tick from foreground admission while preserving generation, revocation and final live proof. Inspect WSS route binding and repeated OAuth checks; consolidate only equivalent checks. Test renewals, contention, concurrency and failures.
- [ ] DCE-05/06 — Reconcile historical task journal, target start fencing and receipt reconciliation; reuse authorized legacy routing and target-local DevSpace adapter. Keep remote execution denial until all target-start and scope checks are enforced. Verify physical Mac/Windows cross-target execution and failover.
- [ ] DCE-07/08 — Measure Windows native ACL costs, reconcile shared and packaged runtime revisions, preserve accepted UI. DCE-09 DevSpace is profiling only.
- [ ] DCE-A01–A06 — All formal product acceptance remains pending. Do not push, compile on GitHub or deploy without owner confirmation.

### Second implementation checkpoint

- [x] Shared-source healthy tick/foreground admission decoupling with exact local floor, fresh Witness proof, same-token renewal continuity and generation fencing. Six new focused regressions and 100-sample synthetic scheduler A/B per arm; no deployment.
- [ ] DCE-02 remaining: reconcile and validate actual Mac/Windows packaged runtimes, native ACL timing, and parallel member/foreground capacity if required. Existing bounded admission behavior remains unchanged.
- [ ] DCE-03/04 remaining: bind incoming WSS route coordinates to final proof before consolidating its redundant status read. Keep final OAuth revocation and local scope checks, then measure all stages with live comparable calls.
- [ ] DCE-05/06 remaining: integrate target-side start fencing and durable receipts before restoring remote execution. All physical and public latency acceptance gates remain pending.

### Third/fourth implementation checkpoint — 2026-12-13

- [x] Source: route-bound WSS final proof; restore historical receipt, target-start, journal and native lock composition; add target-local executor, remote task broker/receiver and legacy workspace routing adapter. Real loopback WS fixture performs remote open/read/command, including automatic workspace affinity and no repeated effect. 80 KB workspace result supported; 216 full regression passes, 4 skipped, 0 failed.
- [ ] Preserve source snapshot and reconcile the unreadable shared Git metadata before committing. Do not rewrite history or stage the recovery snapshot. Production code is not yet deployed.
- [ ] Wire actual authenticated Worker/desktop WSS transport and remote MCP adapter with original public OAuth grant binding and target revalidation, target-native scope, authority, cancellation, result correlation and safe receipt retention; retain existing remote execution denial until complete. Address 256-task capacity and 16 KiB task payload constraints.
- [ ] Reconcile current packaged Mac/Windows runtime versions. User acceptance remains: perform actual authorized work on either device independent of Core role; compare normal lightweight public calls to legacy, targeting 1–2 seconds. No GitHub compilation or production deployment without owner approval.

### Integrated remote workspace — 2026-12-13

- [x] Commit baseline and integrate the actual Worker + WSS desktop + Router + target-local receipt path; verify cross-device effect with two local enrolled identities and original OAuth grant binding.
- [x] Add time-bounded task identity, durable safe retirement and existing transport body capacity; regression and local integration pass.
- [x] Preserve native Mac one-shot authorization and Windows signed-file authorization compatibility.
- [ ] Approve deployment and Windows build explicitly; verify packaged Mac/Windows profiles and owner-approved remote-task opt-in, then run actual two-device open/read/command, both Core placements, rejection/recovery and comparable live latency samples. Do not change installed versions before acceptance.
