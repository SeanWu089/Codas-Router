/**
 * Transaction-only state machine for an independent ingress/OAuth witness.
 *
 * Caller MUST authenticate the installation identity and persist the returned
 * state atomically. Neither this module nor the witness fences ngrok traffic.
 * Never use a local-process or eventually consistent store for this state.
 */
const HASH = /^[a-f0-9]{64}$/;
const DIGEST = /^[A-Za-z0-9_-]{43}$/;
const ID = /^[A-Za-z0-9:_-]{12,128}$/;
const ACTIONS = new Set(["acquire", "acquire-prepared", "recover-replication", "verify", "renew", "release", "publish", "confirm", "status", "begin-replication", "commit-replication", "replica-offer", "replica-fetch", "replica-ack", "replica-receipt"]);

export function emptyWitnessState() {
  return { version: 1, epoch: 0, lease: null, latest: null, domain: null };
}

function invalid(message) {
  return Object.assign(new Error(message), { code: "INVALID_WITNESS_REQUEST" });
}

function validClaim(state, actor, claim, tokenHash, now) {
  const current = state.lease;
  return !!current && current.ownerId === actor &&
    claim?.ownerId === actor && claim?.epoch === current.epoch &&
    typeof tokenHash === "string" && tokenHash === current.tokenHash &&
    current.expiresAt > now;
}

export function applyWitnessAction({
  state, action, actor, payload = {}, now, ttlMs = 30_000,
  newToken, newTokenHash, presentedTokenHash
}) {
  if (!ACTIONS.has(action) || !ID.test(actor ?? "") ||
      !Number.isSafeInteger(now) || !Number.isSafeInteger(ttlMs) ||
      ttlMs < 5_000 || ttlMs > 60_000 ||
      !state || state.version !== 1 ||
      !Number.isSafeInteger(state.epoch) || state.epoch < 0) {
    throw invalid("Invalid action, actor, clock or witness state");
  }
  const unchanged = (result) => ({ state, result, changed: false });
  if (action === "status") {
    return unchanged({
      epoch: state.epoch,
      ownerId: state.lease?.ownerId ?? null,
      leaseExpiresAt: state.lease?.expiresAt ?? null,
      latestCommitted: state.latest ?? null,
      ...(state.replicationRequired ? {replicationRequired:true,pendingReplication:state.pendingReplication??null,
        pendingAcknowledged:state.replicaMailbox?.acknowledged===true}: {})
    });
  }
  if (action === "acquire" || action === "acquire-prepared" || action === "recover-replication") {
    if (payload.ownerId !== actor) throw invalid("Wrong installation");
    if (typeof payload.domain !== "string" ||
        !/^https:\/\/[a-z0-9.-]+(?::443)?$/.test(payload.domain) ||
        (state.domain !== null && state.domain !== payload.domain)) {
      throw invalid("Witness domain is not the pinned public origin");
    }
    if (state.lease?.expiresAt > now || (state.pendingReplication && action!=="recover-replication") ||
        (state.replicationRequired && action==="acquire")) return unchanged(null);
    let recovered;
    if(action==="recover-replication"){
      const p=state.pendingReplication,c=payload.prepared;
      // Only the acknowledged, exact ciphertext revision can settle a
      // stranded transaction after the source lease has expired. The source
      // publishes ciphertext only after its local mutation is flushed.
      if(!p || p.mailboxRequired!==true || state.replicaMailbox?.acknowledged!==true ||
          actor!==p.targetNodeId || p.epoch!==state.epoch || !c || c.epoch!==p.epoch ||
          c.revision!==p.revision || c.digest!==p.digest || c.previousOwnerId!==p.sourceNodeId ||
          state.lease?.ownerId!==p.sourceNodeId)return unchanged(null);
      recovered={pendingReplication:null,replicaMailbox:null,latest:{revision:p.revision,digest:p.digest,
        epoch:p.epoch,sourceNodeId:p.sourceNodeId,targetNodeId:p.targetNodeId,updatedAt:now}};
    }
    // Compare-and-acquire for a prepared standby. Check inside the same
    // transaction as epoch advancement, not just a client-side status read.
    if (action === "acquire-prepared") {
      const p = payload.prepared;
      if (!p || !Number.isSafeInteger(p.epoch) || p.epoch < 1 ||
          !Number.isSafeInteger(p.revision) || p.revision < 1 ||
          !DIGEST.test(p.digest ?? "") || !ID.test(p.previousOwnerId ?? "") ||
          p.previousOwnerId === actor) throw invalid("Invalid prepared acquisition");
      if (state.epoch !== p.epoch || state.latest?.epoch !== p.epoch ||
          state.latest?.revision !== p.revision || state.latest?.digest !== p.digest ||
          (state.lease && state.lease.ownerId !== p.previousOwnerId) ||
          (state.replicationRequired && (state.latest.targetNodeId!==actor || state.latest.sourceNodeId!==p.previousOwnerId))) return unchanged(null);
    }
    if (!Number.isSafeInteger(state.epoch + 1) ||
        typeof newToken !== "string" || newToken.length < 32 ||
        !HASH.test(newTokenHash ?? "")) throw invalid("Invalid lease token");
    const epoch = state.epoch + 1;
    const expiresAt = now + ttlMs;
    return {
      state: { ...state, ...recovered, domain: payload.domain, epoch, lease: {
        ownerId: actor, epoch, expiresAt, tokenHash: newTokenHash
      } },
      result: { ownerId: actor, epoch, expiresAt, fencingToken: newToken },
      changed: true
    };
  }
  const claim = payload.claim;
  const valid = validClaim(state, actor, claim, presentedTokenHash, now);
  // The mailbox stores ciphertext only. The standby authenticates with its
  // own installation credential, never the source lease or its bearer.
  const p=state.pendingReplication;
  const matches=p && payload.revision===p.revision && payload.digest===p.digest;
  if(action==="replica-fetch")return unchanged(matches && actor===p.targetNodeId ? state.replicaMailbox?.envelope??null : null);
  if(action==="replica-ack"){
    if(!matches || actor!==p.targetNodeId || !state.replicaMailbox || payload.envelopeHash!==state.replicaMailbox.envelopeHash)return unchanged(false);
    return {state:{...state,replicaMailbox:{...state.replicaMailbox,acknowledged:true}},changed:true,result:true};
  }
  if(action==="replica-receipt")return unchanged(valid && matches && actor===p.sourceNodeId && state.replicaMailbox?.acknowledged===true ? {durable:true,targetNodeId:p.targetNodeId,revision:p.revision,digest:p.digest}:null);
  if(action==="replica-offer"){
    const envelope=payload.envelope;
    if(!valid || !matches || actor!==p.sourceNodeId || p.mailboxRequired!==true || !HASH.test(payload.envelopeHash??"") || typeof envelope!=="string" || envelope.length>90000 || !/^[A-Za-z0-9_-]+$/.test(envelope))return unchanged(false);
    if(state.replicaMailbox)return unchanged(state.replicaMailbox.envelopeHash===payload.envelopeHash && state.replicaMailbox.envelope===envelope);
    return {state:{...state,replicaMailbox:{envelope,envelopeHash:payload.envelopeHash,acknowledged:false}},changed:true,result:true};
  }
  // Pending replication fences source service as well as takeover, even if
  // a crash happened before the local replicated-mode marker was persisted.
  if (action === "verify") return unchanged(valid && !state.pendingReplication);
  if (action === "confirm") {
    const checkpoint = payload.checkpoint;
    return unchanged(valid && !state.pendingReplication && Number.isSafeInteger(checkpoint?.revision) &&
      checkpoint?.revision === state.latest?.revision &&
      checkpoint?.digest === state.latest?.digest);
  }
  if (!valid) {
    if (action === "renew") return unchanged(null);
    return unchanged(false);
  }
  if (action === "renew") {
    const lease = { ...state.lease, expiresAt: now + ttlMs };
    return {
      state: { ...state, lease }, changed: true,
      result: { ownerId: actor, epoch: lease.epoch,
        expiresAt: lease.expiresAt, fencingToken: claim.fencingToken }
    };
  }
  if (action === "release") {
    if(state.pendingReplication)return unchanged(false);
    return { state: { ...state, lease: null }, changed: true, result: true };
  }
  // An unfinished membership transaction must invalidate the previous
  // takeover point BEFORE any local authority change can become visible.
  // No timeout or lease loss clears this barrier; reconcile explicitly.
  if(action==="begin-replication"){
    const p=payload.checkpoint;
    if(state.pendingReplication || !p || (state.mailboxRequired && p.mailboxRequired!==true) || !Number.isSafeInteger(p.revision) ||
        p.revision!==(state.latest?.revision??0)+1 || p.previous!==(state.latest?.digest??null) ||
        !DIGEST.test(p.digest??"") || !ID.test(p.targetNodeId??"") || p.targetNodeId===actor)return unchanged(false);
    return {state:{...state,replicationRequired:true,mailboxRequired:p.mailboxRequired===true,replicaMailbox:null,pendingReplication:{epoch:state.epoch,sourceNodeId:actor,
      targetNodeId:p.targetNodeId,revision:p.revision,digest:p.digest,previous:p.previous,mailboxRequired:p.mailboxRequired===true}},changed:true,result:true};
  }
  if(action==="commit-replication"){
    const p=state.pendingReplication,c=payload.checkpoint;
    if(!p || p.epoch!==state.epoch || p.sourceNodeId!==actor || !c || c.revision!==p.revision ||
        c.digest!==p.digest || c.targetNodeId!==p.targetNodeId || (p.mailboxRequired && state.replicaMailbox?.acknowledged!==true))return unchanged(false);
    return {state:{...state,pendingReplication:null,replicaMailbox:null,latest:{revision:p.revision,digest:p.digest,epoch:p.epoch,
      sourceNodeId:actor,targetNodeId:p.targetNodeId,updatedAt:now}},changed:true,result:true};
  }
  if (action === "publish") {
    if(state.replicationRequired || state.pendingReplication)return unchanged(false);
    const checkpoint = payload.checkpoint;
    const previous = state.latest;
    if (!Number.isSafeInteger(checkpoint?.revision) ||
        checkpoint.revision < 1 || !DIGEST.test(checkpoint?.digest ?? "") ||
        checkpoint.previous !== (previous?.digest ?? null) ||
        checkpoint.revision !== (previous?.revision ?? 0) + 1) {
      return unchanged(false);
    }
    // The revision chain is global: changing the lease epoch never resets it.
    return {
      state: { ...state, latest: {
        revision: checkpoint.revision, digest: checkpoint.digest,
        epoch: state.lease.epoch, updatedAt: now
      } }, changed: true, result: true
    };
  }
  throw invalid("Unsupported witness action");
}
