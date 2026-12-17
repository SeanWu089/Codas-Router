# ADR-0003 — Shared Owner authorization lifecycle

Status: implementation candidate; native integration and physical acceptance pending.
Date: 2026-12-11

## Decision

Owner is a persistent network authorization identity, not the currently elected
Core. A device may be a member or Core without being an Owner signer. Core
takeover does not transfer signing authority. Preserve the existing network ID,
owner public-key pin, membership, leases, and local workspace consent.

Use canonical shared authorization logic in src/dce-owner-authorization.js and
the protected local decision log in src/dce-owner-authorization-store.js.
Use clients/shared/network_view/lib/owner_authorization.dart for the common
review presentation. No private keys, signer file paths, or grant contents
belong in public source, build packages, remote logs, or MCP discovery.

The desired product flow is: target requests workspace scope through its
authenticated session; Owner sees verified target, exact roots, operation,
execution implications, and expiry; native user-presence confirmation invokes
the existing pinned Owner signing identity; target verifies the signed decision,
its current authorized local roots, and current authority before enabling tools.
Ordinary members can request or inspect their own scope, not grant it.
No automatic approval, implicit scope expansion, key regeneration, or key
extraction. If the native signer is unavailable, show that state and keep
execution denied; a missing execution grant must not bar legitimate membership.

## Shared protocol and platform responsibilities

- V2 uses domain-separated canonical request/decision tuples, Ed25519, exact
  target bindings, monotonic sequence and previous-decision digest. Approval,
  renewal, revocation and reapproval form one chain per target. Renewal cannot
  expand scope. Revocation does not depend on target connectivity. V2 execution
  requires a verified online authoritative latest digest; expired, missing,
  stale, revoked or unreachable authority denies new execution.
- Native signer adapter exposes only publicKey and sign after verified
  user-presence confirmation; shared code never asks for raw key material.
  macOS: Keychain or supported protected existing-owner provider.
  Windows: native protected credential/key provider; Android: native Keystore
  provider with algorithm support checked. Existing Ed25519 keys may require
  platform-specific protected software providers. Do not promise hardware-backed
  signing or existing-key import until proven on that platform.
- Native target adapter canonicalizes actual local filesystem roots, checks
  local access consent and runtime readiness, and supplies verified member
  request transport. The Dart panel is presentation only. Android may use a
  native view implementing the same contract; shared Node tests are not native
  Android conformance evidence.
- Local append-only log verifies each signature and chain; exclusive atomic
  publication refuses competing writers. It does not establish distributed
  authority or detect deletion of the entire local log by itself.
  The isolated SQL authority adapter implements transactional request
  consumption, decision-chain publication, owner-only review and target-only
  digest/history reads; actual SQLite persistence/reopen and stale authorization
  rejection are tested. Its live Witness transport and native identity
  resolution must still be connected and verified before enabling V2.
  Revocation prevents new admission, not necessarily already-running commands;
  define cancellation separately.
- V1 immutable grants are supported by an explicit compatibility signer
  adapter; they cannot provide online V2 revocation. Never silently downgrade
  from V2 or extend V1 scope. The current Windows package still consumes V1.

## Release gates

1. Shared protocol, protected POSIX log, and shared Flutter review tests.
2. Integrate supported Owner signer enrollment/binding and native confirmation
   on each platform; match the original public-key pin. No manual file hunt
   as the product workflow. Actual current Owner custody is unresolved.
3. Integrate the isolated authority-side transactional storage with the
   authenticated Witness routes, verify fresh digest checks on every new
   tool admission, revocation and replay tests on the real native runtimes.
4. Connect all three native clients; verify Android cryptographic fixtures,
   Windows native ACL/CAS persistence, macOS protected signer, independent
   renderer lifecycle, and no privilege gain from Core transitions.
5. Review rollback and version compatibility before a coordinated live rollout;
   physical approval, revoke, renewal, restart, offline/online and Core-change
   acceptance. Do not deploy a new network or modify the live authority as
   part of isolated development.

The prior WPC ACK recovery (revision 2, three acknowledgements, epoch 70
unchanged) is independent of execution authorization. Shared ACK readiness fix
is fe71a10. Current WPC full-tool activation is still blocked on the legitimate
Owner signer; packaging success is not authorization success.
