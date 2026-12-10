// Platform-neutral onboarding transport contract. No execution service is
// started here; native clients must separately obtain local workspace consent.
import { readFile, writeFile, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { isNetworkId, isNodeId, newNodeId, validateNetworkIdentity,
  requireEmptyStateDirectory, publishNewPrivateFile } from "./network-identity.js";
import { replacePrivateFile } from "./private-file-replace.js";

export function validateCoreOrigin(value, { allowLoopbackHttp = false } = {}) {
  if (typeof value !== "string" || !value.trim() || value !== value.trim() || /[\s\\]/.test(value) || !/^https?:\/\/[^/?#@]+\/?$/i.test(value)) {
    throw new Error("Invalid Core origin");
  }
  const url = new URL(value);
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      /[?#]/.test(value) ||
      !(url.protocol === "https:" || (allowLoopbackHttp && loopback && url.protocol === "http:"))) {
    throw new Error("Core must be a trusted HTTPS origin without credentials, path or query");
  }
  return url.origin;
}

export async function joinNetwork({ stateDir, origin, networkId, invitation, label, platform, nodeId,
  expectedNetwork,
  allowLoopbackHttp = false, fetchFn = fetch } = {}) {
  if (typeof stateDir !== "string" || !stateDir.trim()) throw new Error("Explicit state directory required");
  if (!isNetworkId(networkId)) throw new Error("Explicit valid Network ID required");
  if (nodeId !== undefined && !isNodeId(nodeId)) throw new Error("Invalid planned node identity");
  if (expectedNetwork !== undefined && validateNetworkIdentity(expectedNetwork,{allowLaterEpoch:true}).networkId !== networkId) {
    throw new Error("Expected network mismatch");
  }
  if (typeof invitation !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(invitation)) throw new Error("Invalid invitation");
  if (typeof label !== "string" || !label.trim() || label.length > 80 ||
      /[\x00-\x1f\x7f]/.test(label) ||
      !["darwin", "win32", "linux", "android"].includes(platform)) throw new Error("Invalid node metadata");
  const coreOrigin = validateCoreOrigin(origin, { allowLoopbackHttp });
  await requireEmptyStateDirectory(stateDir);
  const filename = path.join(stateDir, "router.json");
  const id = nodeId ?? newNodeId();
  // Claim the same state filename as Create before sending any credential.
  // A joined node must not accidentally launch a legacy Core. A failed or
  // interrupted request stays pending; do not replay single-use invitations.
  const pending = { version: 2, role: "joining", networkId, nodeId: id, coreOrigin };
  await publishNewPrivateFile(filename, pending);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetchFn(coreOrigin + "/_codassol/network/join", {
      method: "POST", redirect: "error", signal: controller.signal,
      headers: { authorization: "Bearer " + invitation, "content-type": "application/json" },
      body: JSON.stringify({ networkId, id, label, platform, roots: [], capabilities: [] })
    });
    if (response.status !== 201) throw new Error("Join rejected; inspect pending enrollment before retrying");
    const result = await response.json();
    const network = validateNetworkIdentity(result.network,{allowLaterEpoch:true});
    if (expectedNetwork && JSON.stringify(network) !== JSON.stringify(validateNetworkIdentity(expectedNetwork,{allowLaterEpoch:true}))) {
      throw new Error("Joined Core does not match the approved network identity");
    }
    if (result.ok !== true || network.networkId !== networkId || result.deviceId !== id ||
        typeof result.agentToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(result.agentToken)) {
      throw new Error("Invalid join response; inspect pending enrollment");
    }
    const membership = { version: 2, role: "member", network, nodeId: id, coreOrigin,
      label: label.trim(), platform, agentToken: result.agentToken };
    // The pending file is owned by this operation. Do not overwrite a
    // changed state, or publish a partially written member credential.
    const observed = JSON.parse(await readFile(filename, "utf8"));
    if (JSON.stringify(observed) !== JSON.stringify(pending)) throw new Error("Onboarding state changed");
    const temporary = filename + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temporary, JSON.stringify(membership, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      await replacePrivateFile(temporary, filename);
    } finally { await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; }); }
    return { mode: "member", networkId, nodeId: id, coreOrigin, coreEpoch: network.epoch };
  } finally { clearTimeout(timer); }
}

// Reopening an existing installation checks its pinned membership. It never
// silently creates a Core, retries enrollment, or sends credentials elsewhere.
export async function verifyNetworkMembership({ stateDir, allowLoopbackHttp = false, fetchFn = fetch } = {}) {
  if (typeof stateDir !== "string" || !stateDir.trim()) throw new Error("Explicit state directory required");
  const saved = JSON.parse(await readFile(path.join(stateDir, "router.json"), "utf8"));
  if (saved?.version !== 2 || saved.role !== "member" ||
      !isNetworkId(saved.network?.networkId) || !isNodeId(saved.nodeId) ||
      typeof saved.agentToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(saved.agentToken)) {
    throw new Error("No complete network membership");
  }
  const network = validateNetworkIdentity(saved.network,{allowLaterEpoch:true});
  const coreOrigin = validateCoreOrigin(saved.coreOrigin, { allowLoopbackHttp });
  const response = await fetchFn(coreOrigin + "/_codassol/network/member", {
    method: "GET", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { authorization: "Bearer " + saved.agentToken }
  });
  if (response.status !== 200) throw new Error("Membership not verified; no automatic re-enrollment");
  const result = await response.json();
  if (result.ok !== true || result.networkId !== network.networkId ||
      result.deviceId !== saved.nodeId || result.coreEpoch !== network.epoch ||
      result.executionEnabled !== false) {
    throw new Error("Network membership or Core epoch mismatch");
  }
  return { verified: true, networkId: network.networkId, nodeId: saved.nodeId,
    coreEpoch: network.epoch, executionEnabled: false };
}

// A bounded authenticated SSE probe. It proves framing and identity at this
// endpoint, not a persistent session, execution readiness or tunnel ownership.
export async function probeNetworkTransport({ stateDir, allowLoopbackHttp = false, fetchFn = fetch } = {}) {
  const saved = JSON.parse(await readFile(path.join(stateDir, "router.json"), "utf8"));
  if (saved?.version !== 2 || saved.role !== "member" || !isNodeId(saved.nodeId) ||
      typeof saved.agentToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(saved.agentToken)) {
    throw new Error("No complete network membership");
  }
  const network = validateNetworkIdentity(saved.network,{allowLaterEpoch:true});
  const origin = validateCoreOrigin(saved.coreOrigin, { allowLoopbackHttp });
  const response = await fetchFn(origin + "/_codassol/network/probe", {
    method: "GET", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { authorization: "Bearer " + saved.agentToken, accept: "text/event-stream",
      "x-codas-network-id": network.networkId, "x-codas-node-id": saved.nodeId,
      "x-codas-core-epoch": String(network.epoch) }
  });
  if (response.status !== 200 || !/^text\/event-stream(?:;|$)/i.test(response.headers.get("content-type") || "")) {
    await response.body?.cancel();
    throw new Error("Transport probe rejected");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let data = "", length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { data += decoder.decode(); break; }
      length += value.byteLength;
      if (length > 4096) throw new Error("Transport probe response exceeds bound");
      data += decoder.decode(value, { stream: true });
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  const match = /^event: ready\r?\ndata: ([^\r\n]+)\r?\n\r?\n$/.exec(data);
  if (!match) throw new Error("Invalid transport probe framing");
  const proof = JSON.parse(match[1]);
  if (proof.networkId !== network.networkId || proof.deviceId !== saved.nodeId ||
      proof.coreEpoch !== network.epoch || proof.executionEnabled !== false) {
    throw new Error("Transport probe identity mismatch");
  }
  return { verified: true, transport: "sse-probe", networkId: network.networkId,
    nodeId: saved.nodeId, coreEpoch: network.epoch, executionEnabled: false };
}
