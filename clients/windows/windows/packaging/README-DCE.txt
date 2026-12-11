Codas DCE for Windows — 0.2.0-dce-standalone.1 internal candidate

This x64 package includes the Flutter UI, detached runtime, Node, DCE Router,
signed membership and election components, WSS transport, and DevSpace.
It is independent of the development environment and does not need a separate
Node, Flutter, Git or DevSpace installation.

This migration candidate adopts an explicitly selected existing owner-approved
DCE identity. It does not create a network or fall back to legacy SSE. The
original keys, signed membership and observation floor remain local and intact.
Fresh-device onboarding is not yet implemented by this candidate.

The old and new client cannot own the same member identity or backend listener
at the same time. Installation and runtime handoff are separate; do not stop
the existing member or legacy control service without a verified rollback path.
No automatic launch, service termination, credential copying or permission
expansion is performed by Setup. The local access grant and existing workspace
boundaries still apply. The workspace is not an operating-system sandbox.

This is an internal acceptance build, not a signed stable release. Live full
remote tool parity and actual installed-client takeover remain separate gates.
