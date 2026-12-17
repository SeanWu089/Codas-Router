import { codasEnv } from './codas-env.js';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile, readdir, open, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { newNetworkIdentity, validateNetworkIdentity, isNetworkId, isNodeId, requireEmptyStateDirectory, publishNewPrivateFile } from "./network-identity.js";
import { replacePrivateFile } from "./private-file-replace.js";
import { validateMembershipCheckpoint, membershipCheckpointDigest } from "./network-handoff-state.js";

const INVITATION_TTL_MS = 10 * 60_000;
const INVITATION_LIMIT = 128;
function freshState(network = null) {
  return { version: network ? 2 : 1, ...(network ? { role: "core" } : {}), pairingToken: randomSecret(), peerToken: randomSecret(),
    adminToken: randomSecret(), installationId: randomUUID(), agents: {},
    ...(network ? { network, networkInvitations: [] } : {}) };
}

function validateInvitations(records) {
  if (!Array.isArray(records) || records.length > INVITATION_LIMIT) throw new Error("Invalid invitation store");
  const seen = new Set();
  for (const record of records) {
    if (!record || typeof record.tokenHash !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(record.tokenHash) ||
        (record.nodeId !== undefined && !isNodeId(record.nodeId)) ||
        !Number.isSafeInteger(record.expiresAt) || seen.has(record.tokenHash)) throw new Error("Invalid invitation record");
    seen.add(record.tokenHash);
  }
  return records.map(record => ({ tokenHash: record.tokenHash, expiresAt: record.expiresAt,
    ...(record.nodeId ? {nodeId:record.nodeId} : {}) }));
}

export async function createNetwork({ stateDir = defaultStateDir(), identity, witnessRequired = false } = {}) {
  await requireEmptyStateDirectory(stateDir);
  const state = freshState(identity === undefined ? newNetworkIdentity() : validateNetworkIdentity(identity));
  if(witnessRequired === true) state.witnessRequired=true;
  await publishNewPrivateFile(path.join(stateDir, "router.json"), state);
  return structuredClone(state.network);
}

// Import only a witness-confirmed membership snapshot into a new private
// state directory. No execution roots, admin secrets, invitations, or old
// Core local identity are replicated.
export async function importMembershipHandoff({stateDir,checkpoint,revision,claim,witness,clock=Date.now}={}){
  const snapshot=validateMembershipCheckpoint(checkpoint);
  const digest=membershipCheckpointDigest(snapshot);
  const validClaim=()=>claim?.ownerId===snapshot.targetNodeId &&
    claim.epoch===snapshot.network.epoch+1 && Number.isSafeInteger(claim.expiresAt) &&
    claim.expiresAt>clock() && typeof claim.fencingToken==="string" && claim.fencingToken.length>=32;
  if(typeof stateDir!=="string" || !path.isAbsolute(stateDir) || !Number.isSafeInteger(revision) || revision<1 ||
      !validClaim() || typeof witness?.verify!=="function" || typeof witness?.confirmLatestCommitted!=="function" ||
      await witness.verify(claim)!==true ||
      await witness.confirmLatestCommitted({claim,installationId:snapshot.targetNodeId,checkpoint:{revision,digest}})!==true ||
      await witness.verify(claim)!==true || !validClaim()) throw new Error("Handoff authority or checkpoint not confirmed");
  const network=validateNetworkIdentity({...snapshot.network,coreNodeId:snapshot.targetNodeId,epoch:claim.epoch},{allowLaterEpoch:true});
  const state=freshState(network);
  state.witnessRequired=true;
  state.agents=Object.fromEntries(snapshot.members.filter(record=>record.id!==network.coreNodeId)
    .map(({id,...record})=>[id,record]));
  await requireEmptyStateDirectory(stateDir);
  await publishNewPrivateFile(path.join(stateDir,"router.json"),state);
  return structuredClone(network);
}

export async function networkStatus({ stateDir = defaultStateDir() } = {}) {
  let state;
  try { state = JSON.parse(await readFile(path.join(stateDir, "router.json"), "utf8")); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    const files = await readdir(stateDir).catch(e => { if (e.code === "ENOENT") return []; throw e; });
    return { mode: files.length ? "occupied" : "uninitialized" };
  }
  if (state?.version === 2 && state.role === "joining" && isNetworkId(state.networkId) && isNodeId(state.nodeId)) {
    return { mode: "joining", networkId: state.networkId, nodeId: state.nodeId };
  }
  if (state?.version === 2 && state.role === "member" && isNodeId(state.nodeId)) {
    return { mode: "member", networkId: validateNetworkIdentity(state.network,{allowLaterEpoch:true}).networkId, nodeId: state.nodeId };
  }
  if (typeof state?.pairingToken !== "string") throw new Error("Unsupported Router state");
  if (state.version === 1 && state.network === undefined) return { mode: "legacy" };
  if (state.version === 2 && state.role === "core") return { mode: "network",
    ...validateNetworkIdentity(state.network,{allowLaterEpoch:state.witnessRequired===true}),
    ...(state.witnessRequired===true ? {witnessRequired:true} : {}) };
  throw new Error("Unsupported Router state");
}

function hashSecret(secret) {
  return createHash("sha256").update(secret).digest("base64url");
}

function equalSecretHashes(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function randomSecret(bytes = 32) {
  return randomBytes(bytes).toString("base64url");
}

function safeString(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value.trim();
}

export function defaultStateDir() {
  return codasEnv(process.env, "STATE_DIR") || path.join(os.homedir(), ".codassol");
}

export class RouterPrivateState {
  #filePath;
  #state = null;
  #writeChain = Promise.resolve();
  #networkMutations = Promise.resolve();
  #replication;
  #replicating=false;
  #replicationFaulted=false;

  constructor({ stateDir = defaultStateDir(),membershipReplication } = {}) {
    this.#filePath = path.join(stateDir, "router.json");
    this.#replication=membershipReplication;
  }

  async init({ allowCreate = true, allowWitnessNetwork = false } = {}) {
    if (this.#state) return this;
    try {
      const parsed = JSON.parse(await readFile(this.#filePath, "utf8"));
      const legacy = parsed?.version === 1 && parsed.network === undefined;
      const explicitCore = parsed?.version === 2 && parsed.role === "core";
      if(explicitCore && parsed.witnessRequired===true && !allowWitnessNetwork) throw new Error("Explicit witness activation required");
      if(parsed.replicationTargetNodeId!==undefined && (!explicitCore || parsed.witnessRequired!==true ||
          !isNodeId(parsed.replicationTargetNodeId) || this.#replication?.targetNodeId!==parsed.replicationTargetNodeId ||
          typeof this.#replication?.verifyCurrent!=="function" || typeof this.#replication?.commit!=="function")) throw new Error("Explicit replicated Core activation required");
      if(parsed.handoffFrozen !== undefined && (!explicitCore || parsed.witnessRequired!==true ||
          !isNodeId(parsed.handoffFrozen?.targetNodeId))) throw new Error("Invalid frozen Core state");
      if ((!legacy && !explicitCore) || typeof parsed.pairingToken !== "string") {
        throw new Error("Unsupported Codas router private-state format or non-Core node");
      }
      if (explicitCore && (typeof parsed.adminToken !== "string" || parsed.adminToken.length < 32 ||
          typeof parsed.peerToken !== "string" || parsed.peerToken.length < 32 ||
          typeof parsed.installationId !== "string" || parsed.installationId.length < 16 ||
          !parsed.agents || typeof parsed.agents !== "object" || Array.isArray(parsed.agents))) {
        throw new Error("Invalid explicit Core private state");
      }
      this.#state = {
        version: parsed.version,
        ...(explicitCore ? { role: "core" } : {}),
        pairingToken: parsed.pairingToken,
        peerToken: typeof parsed.peerToken === "string" && parsed.peerToken.length >= 32
          ? parsed.peerToken : randomSecret(),
        adminToken: typeof parsed.adminToken === "string" && parsed.adminToken.length >= 32
          ? parsed.adminToken : randomSecret(),
        installationId: typeof parsed.installationId === "string" && parsed.installationId.length >= 16
          ? parsed.installationId : randomUUID(),
        agents: parsed.agents && typeof parsed.agents === "object" ? parsed.agents : {},
        ...(explicitCore ? {
          network: validateNetworkIdentity(parsed.network,{allowLaterEpoch:parsed.witnessRequired===true}),
          ...(parsed.witnessRequired===true ? {witnessRequired:true} : {}),
          ...(parsed.handoffFrozen ? {handoffFrozen:{targetNodeId:parsed.handoffFrozen.targetNodeId}} : {}),
          ...(parsed.replicationTargetNodeId ? {replicationTargetNodeId:parsed.replicationTargetNodeId} : {}),
          networkInvitations: validateInvitations(parsed.networkInvitations)
        } : {})
      };
      if(parsed.replicationTargetNodeId && await this.#replication.verifyCurrent(this.#checkpoint(this.#state,parsed.replicationTargetNodeId))!==true){
        this.#state=null;throw new Error("Replicated Core state not confirmed; reconciliation required");
      }
      if (typeof parsed.peerToken !== "string" || parsed.peerToken.length < 32 ||
          typeof parsed.adminToken !== "string" || parsed.adminToken.length < 32 ||
          typeof parsed.installationId !== "string" || parsed.installationId.length < 16) {
        await this.#persist();
      }
    } catch (error) {
      if (error?.code !== "ENOENT" || !allowCreate) throw error;
      const initial = freshState();
      try {
        await publishNewPrivateFile(this.#filePath, initial);
        this.#state = initial;
      } catch (publishError) {
        // Another initializer may have won the exclusive publication.
        if (publishError.code !== "EEXIST") throw publishError;
        return this.init({ allowCreate });
      }
    }
    return this;
  }

  get network() {
    if (!this.#state) throw new Error("RouterPrivateState.init() must be called first");
    return this.#state.network ? structuredClone(this.#state.network) : null;
  }

  get witnessRequired(){return this.#state?.witnessRequired===true;}
  get handoffFrozen(){return Boolean(this.#state?.handoffFrozen);}
  get replicationBlocked(){return this.#replicating||this.#replicationFaulted;}

  #checkpoint(state,targetNodeId){return validateMembershipCheckpoint({version:1,network:state.network,targetNodeId,
    members:Object.entries(state.agents).map(([id,record])=>({...record,id}))});}

  async enableMembershipReplication({ownerToken,targetNodeId}={}){
    if(!this.witnessRequired || !this.verifyAdminToken(ownerToken) || this.#replication?.targetNodeId!==targetNodeId ||
        typeof this.#replication?.commit!=="function" || typeof this.#replication?.verifyCurrent!=="function")throw new Error("Explicit owner and standby replication adapter required");
    return this.#mutateNetwork(draft=>{
      if(draft.replicationTargetNodeId)throw new Error("Replication already enabled");
      this.#checkpoint(draft,targetNodeId);
      draft.replicationTargetNodeId=targetNodeId;
      return {enabled:true,targetNodeId};
    });
  }

  async readFrozenMembershipCheckpoint({ownerToken,targetNodeId}={}){
    if(!this.witnessRequired || !this.verifyAdminToken(ownerToken)) throw new Error("Handoff owner authorization required");
    await this.#networkMutations;
    if(!this.handoffFrozen || this.#state.handoffFrozen.targetNodeId!==targetNodeId) throw new Error("No matching frozen Core checkpoint");
    return validateMembershipCheckpoint({version:1,network:this.#state.network,targetNodeId,
      members:Object.entries(this.#state.agents).map(([id,record])=>({...record,id}))});
  }

  async freezeMembershipForHandoff({ownerToken,targetNodeId}={}){
    if(!this.witnessRequired || !this.verifyAdminToken(ownerToken)) throw new Error("Handoff owner authorization required");
    return this.#mutateNetwork(draft=>{
      if(draft.replicationTargetNodeId)throw new Error("Replicated Core uses the committed standby protocol");
      const checkpoint=validateMembershipCheckpoint({version:1,network:draft.network,targetNodeId,
        members:Object.entries(draft.agents).map(([id,record])=>({...record,id}))});
      draft.handoffFrozen={targetNodeId};
      draft.networkInvitations=[];
      return checkpoint;
    });
  }

  // Only publish a new in-memory authority snapshot after its private file
  // has been flushed and atomically replaced. Serialize invitation consumption,
  // cancellation and member revocation so failed writes cannot mint credentials.
  #mutateNetwork(change) {
    const next = this.#networkMutations.then(async () => {
      if (!this.network) throw new Error("Explicit network initialization required");
      if(this.handoffFrozen) throw new Error("Core frozen for handoff");
      if(this.#replicationFaulted)throw new Error("Replication requires reconciliation");
      const draft = structuredClone(this.#state);
      const result = change(draft);
      const temp = this.#filePath + "." + randomUUID() + ".tmp";
      const persistLocal=async()=>{try {
        const handle = await open(temp, "wx", 0o600);
        try {
          await handle.writeFile(JSON.stringify(draft, null, 2) + "\n");
          await handle.sync();
        } finally { await handle.close(); }
        await replacePrivateFile(temp, this.#filePath);
      } catch (error) {
        await unlink(temp).catch(() => {});
        throw error;
      }};
      if(draft.replicationTargetNodeId){
        const checkpoint=this.#checkpoint(draft,draft.replicationTargetNodeId);
        this.#replicating=true;
        try{await this.#replication.commit({checkpoint,persistLocal});}
        catch(error){this.#replicationFaulted=true;throw error;}
        finally{this.#replicating=false;}
      }else await persistLocal();
      this.#state = draft;
      return result;
    });
    this.#networkMutations = next.catch(() => {});
    return next;
  }

  listNetworkInvitations({ now = Date.now() } = {}) {
    if (!this.network) throw new Error("Explicit network initialization required");
    return { activeCount: this.#state.networkInvitations.filter(record => record.expiresAt > now).length };
  }

  async cancelNetworkInvitations() {
    return this.#mutateNetwork(draft => {
      const canceledCount = draft.networkInvitations.length;
      draft.networkInvitations = [];
      return { canceledCount, activeCount: 0 };
    });
  }

  async issueNetworkInvitation({ ttlMs = INVITATION_TTL_MS, now, nodeId } = {}) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > INVITATION_TTL_MS ||
        (now !== undefined && !Number.isSafeInteger(now)) ||
        (nodeId !== undefined && !isNodeId(nodeId))) throw new Error("Invalid invitation lifetime or scope");
    return this.#mutateNetwork(draft => {
      const at = now ?? Date.now();
      if (nodeId && (nodeId === draft.network.coreNodeId || Object.hasOwn(draft.agents,nodeId))) {
        throw new Error("Invitation node is reserved");
      }
      const active = draft.networkInvitations.filter(record => record.expiresAt > at &&
        !(nodeId && record.nodeId === nodeId));
      if (active.length >= INVITATION_LIMIT) throw new Error("Too many outstanding invitations");
      const invitation = randomSecret();
      const expiresAt = at + ttlMs;
      draft.networkInvitations = [...active, { tokenHash: hashSecret(invitation), expiresAt,
        ...(nodeId ? {nodeId} : {}) }];
      return { networkId: draft.network.networkId, invitation, expiresAt };
    });
  }

  async enrollNetworkAgent(metadata, invitation, { now, allowScoped = false } = {}) {
    if (typeof invitation !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(invitation)) throw new Error("Invalid invitation");
    return this.#mutateNetwork(draft => {
      const network = draft.network;
      const at = now ?? Date.now();
      if (metadata?.networkId !== network.networkId) throw new Error("Wrong or uninitialized network");
      const index = draft.networkInvitations.findIndex(record =>
        record.expiresAt > at && equalSecretHashes(record.tokenHash, hashSecret(invitation)));
      if (index < 0) throw new Error("Invalid, expired or already used invitation");
      if (draft.networkInvitations[index].nodeId &&
          (!allowScoped || draft.networkInvitations[index].nodeId !== metadata.id)) {
        throw new Error("Scoped invitation is not authorized for this node");
      }
      if (!isNodeId(metadata.id) || metadata.id === network.coreNodeId ||
          Object.hasOwn(draft.agents, metadata.id)) throw new Error("Node identity already exists or is invalid");
      if (typeof metadata.label !== "string" || !metadata.label.trim() || metadata.label.length > 80 ||
          /[\x00-\x1f\x7f]/.test(metadata.label) ||
          !["darwin", "win32", "linux", "android"].includes(metadata.platform)) throw new Error("Invalid node metadata");
      if (!Array.isArray(metadata.roots) || metadata.roots.length ||
          !Array.isArray(metadata.capabilities) || metadata.capabilities.length) {
        throw new Error("Joining does not authorize execution");
      }
      const token = randomSecret();
      draft.networkInvitations.splice(index, 1);
      const record = {
        label: metadata.label.trim(), platform: metadata.platform, roots: [],
        capabilities: [], networkId: network.networkId,
        tokenHash: hashSecret(token), createdAt: at, rotatedAt: at
      };
      draft.agents[metadata.id] = record;
      return { token, agent: { id: metadata.id, ...record, tokenHash: undefined }, network: structuredClone(network) };
    });
  }

  get pairingToken() {
    if (!this.#state) throw new Error("RouterPrivateState.init() must be called first");
    return this.#state.pairingToken;
  }

  get peerToken() {
    if (!this.#state) throw new Error("RouterPrivateState.init() must be called first");
    return this.#state.peerToken;
  }

  get adminToken() {
    if (!this.#state) throw new Error("RouterPrivateState.init() must be called first");
    return this.#state.adminToken;
  }

  get installationId() {
    if (!this.#state) throw new Error("RouterPrivateState.init() must be called first");
    return this.#state.installationId;
  }

  verifyAdminToken(token) {
    if (!this.#state || typeof token !== "string" || !token) return false;
    return equalSecretHashes(hashSecret(token), hashSecret(this.#state.adminToken));
  }

  verifyPeerToken(token) {
    if (!this.#state || typeof token !== "string" || !token) return false;
    return equalSecretHashes(hashSecret(token), hashSecret(this.#state.peerToken));
  }

  listAgents() {
    if (!this.#state) throw new Error("RouterPrivateState.init() must be called first");
    return Object.entries(this.#state.agents).filter(([, record]) => !record.revokedAt).map(([id, record]) => ({
      id,
      ...structuredClone(record),
      tokenHash: undefined
    }));
  }

  getAgent(id) {
    if (!this.#state) throw new Error("RouterPrivateState.init() must be called first");
    const key = safeString(id, "device id");
    const record = Object.hasOwn(this.#state.agents, key) ? this.#state.agents[key] : null;
    if (!record || record.revokedAt) return null;
    return {
      id,
      ...structuredClone(record),
      tokenHash: undefined
    };
  }

  verifyPairingToken(token) {
    if (!this.#state) throw new Error("RouterPrivateState.init() must be called first");
    return equalSecretHashes(
      hashSecret(String(token ?? "")),
      hashSecret(this.#state.pairingToken)
    );
  }

  authenticateAgent(token) {
    if (!this.#state || typeof token !== "string" || token === "") return null;
    const tokenHash = hashSecret(token);
    for (const [id, record] of Object.entries(this.#state.agents)) {
      if (!record.revokedAt && (!this.#state.network || record.networkId === this.#state.network.networkId) &&
          typeof record.tokenHash === "string" && equalSecretHashes(record.tokenHash, tokenHash)) {
        return {
          id,
          ...structuredClone(record),
          tokenHash: undefined
        };
      }
    }
    return null;
  }

  revokedAgentIds() {
    return Object.entries(this.#state.agents).filter(([, record]) => record.revokedAt).map(([id]) => id);
  }

  isAgentRevoked(id) {
    return Object.hasOwn(this.#state.agents, id) && Boolean(this.#state.agents[id].revokedAt);
  }

  async revokeAgent(id) {
    const key = safeString(id, "device id");
    if (this.network) return this.#mutateNetwork(draft => {
      if (!Object.hasOwn(draft.agents, key)) return false;
      draft.agents[key].tokenHash = hashSecret(randomSecret());
      draft.agents[key].revokedAt ||= Date.now();
      return true;
    });
    if (!Object.hasOwn(this.#state.agents, key)) return false;
    const record = this.#state.agents[key];
    // Rotate to an unrecoverable random hash, rather than deleting the field:
    // an older Router can still read this record during guarded rollback, but
    // the old Agent credential remains permanently invalid.
    record.tokenHash = hashSecret(randomSecret());
    record.revokedAt ||= Date.now();
    await this.#persist();
    return true;
  }

  async enrollAgent(metadata) {
    if (!this.#state) throw new Error("RouterPrivateState.init() must be called first");
    if (this.network) throw new Error("This network requires a single-use invitation");
    const id = safeString(metadata.id, "device id");
    const token = randomSecret();
    const now = Date.now();
    this.#state.agents[id] = {
      label: safeString(metadata.label || id, "device label"),
      platform: safeString(metadata.platform || "unknown", "platform"),
      roots: Array.isArray(metadata.roots) ? metadata.roots.map(String) : [],
      capabilities: Array.isArray(metadata.capabilities)
        ? metadata.capabilities.map(String)
        : [],
      tokenHash: hashSecret(token),
      createdAt: this.#state.agents[id]?.createdAt ?? now,
      rotatedAt: now
    };
    await this.#persist();
    return { token, agent: this.getAgent(id) };
  }

  async #persist() {
    const data = JSON.stringify(this.#state, null, 2) + "\n";
    this.#writeChain = this.#writeChain.catch(() => {}).then(async () => {
      await mkdir(path.dirname(this.#filePath), { recursive: true });
      const temp = this.#filePath + "." + process.pid + ".tmp";
      await writeFile(temp, data, { mode: 0o600 });
      await replacePrivateFile(temp, this.#filePath);
    });
    return this.#writeChain;
  }
}
