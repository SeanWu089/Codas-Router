# Codas-Router development rules

- Read `docs/findings.md`, `docs/thoughts.md`, `docs/todos.md`,
  `docs/git-workflow.md`, and `SECURITY.md` before substantial work.
- Keep the owner's authoritative development checkout and isolated review
  worktrees distinct. Preserve dirty worktrees and existing local instructions.
- Integrate reviewed work into `develop`; promote to `main` after regression
  checks. Never force-push shared history or move an existing release tag.
- Follow the 2026-12-14 branch lifecycle in `docs/git-workflow.md`.
  Only `main`, `develop`, `integration/dce-shared` and one `client/*` per
  supported platform are long-lived. After merge and acceptance, promptly
  check and remove clean, unused task worktrees and temporary branches.
  Preserve local changes and record any cleanup blocker in `docs/todos.md`.
- Before publishing, inspect newly reachable commits as well as the current
  diff. Keep real device identities, fixed private ingress addresses, local
  project inventories, credentials, and runtime state out of the public repo.
  Use neutral examples and private environment configuration instead.
- Production is independent of the development checkout and any cloud-synced
  Desktop. The supported macOS runtime uses an immutable release under
  `~/Library/Application Support/CodasSol/production`, with an atomic `current`
  symlink and separate `bin` launchers. The legacy runtime is backup only.
- A Git update does not deploy services. Deploy only when the task authorizes
  it, after review, an isolated dry run, and a rollback plan. Do not promote this
  source over a newer runtime until production-only modules are reconciled.
- Verify the physical hostname and OS before device-specific actions. If more
  than one device fits, resolve the intended device; never infer execution
  readiness from heartbeat or a green UI indicator alone.
- Preserve per-device configuration, enrollment IDs, local canonical paths,
  and existing credentials. Read those details from approved local context;
  do not add a real machine inventory to these public instructions.
- Keep accepted transport constraints and existing service health intact.
  The current ingress supports Cloudflare Tunnel with authenticated outbound
  SSE; do not silently substitute a different network architecture.
- Update the three canonical project-memory files at meaningful checkpoints.
  Preserve unconfirmed ideas separately from accepted work. Keep automated
  checks separate from user acceptance; mark a user test passed only after
  explicit user confirmation, retaining failed and pending test IDs.
- Run relevant tests and review the final diff before committing. Source
  validation does not establish reboot, sleep/wake, or physical Windows
  acceptance, which remain separate gates.

## Shared DCE development (owner decision, 2026-12-11)

- Follow `docs/adr/0002-shared-dce-development.md`. Shared DCE protocol,
  membership, election, presence, WSS and routing changes belong in
  `integration/dce-shared` until reviewed into develop. Platform branches
  own UI and native adapters, not independent common-protocol forks.
- Existing accepted DCE uses shared WSS; legacy SSE remains a separate
  rollback installation, never an automatic DCE fallback.
- Coordinate a single Worker rollout. Preserve all active platform
  worktrees and verify pinned runtime provenance before integration.

- Use Codas / codas for new code, UI, tools and fixtures. Preserve installed
  identifiers, state paths and wire contracts until a tested migration.
- Use client/macos, client/windows and client/android for native changes.
  Branch from integration/dce-shared. Publish shared fixes there first and
  consume its reviewed revision in each client. Do not import sibling
  worktrees, staging directories, signed artifacts or device state.
