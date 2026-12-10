import { randomUUID } from "node:crypto";
import { mkdir, open, link, unlink, readdir, readFile } from "node:fs/promises";
import path from "node:path";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const isNetworkId = value => typeof value === "string" && UUID.test(value);
export const isNodeId = value => typeof value === "string" && value.startsWith("node-") && isNetworkId(value.slice(5));
export const newNodeId = () => "node-" + randomUUID();

export function validateNetworkIdentity(value, {allowLaterEpoch=false} = {}) {
  if (!value || value.version !== 1 ||
      !isNetworkId(value.networkId) || !isNetworkId(value.ownerId) ||
      value.ownerId === value.networkId || !isNodeId(value.coreNodeId) ||
      !Number.isSafeInteger(value.epoch) || value.epoch < 1 || (!allowLaterEpoch && value.epoch !== 1)) {
    throw new Error("Unsupported or invalid network identity (only initial Core epoch supported)");
  }
  return { version: 1, networkId: value.networkId, ownerId: value.ownerId,
    coreNodeId: value.coreNodeId, epoch: value.epoch };
}

export function newNetworkIdentity() {
  return validateNetworkIdentity({ version: 1, networkId: randomUUID(), ownerId: randomUUID(),
    coreNodeId: newNodeId(), epoch: 1 });
}

export async function requireEmptyStateDirectory(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await readdir(dir)).length !== 0) throw new Error("State directory is not empty; existing network or legacy state must not be overwritten");
}

// Publish complete private state atomically without replacing a competing
// initializer's file. Hard-link support is required; fail closed otherwise.
export async function publishNewPrivateFile(filename, data) {
  await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temp = filename + "." + randomUUID() + ".tmp";
  const handle = await open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(data, null, 2) + "\n");
      await handle.sync();
    } finally { await handle.close(); }
    await link(temp, filename);
  } finally { await unlink(temp); }
}

// This is only a single-host process guard, not distributed leader election.
// An unclean shutdown leaves a lock that requires explicit local recovery.
export async function acquireCoreProcessGuard(stateDir, networkId) {
  if (!isNetworkId(networkId)) throw new Error("Invalid network guard identity");
  const filename = path.join(stateDir, "core-active.lock");
  const record = { version: 1, networkId, pid: process.pid, nonce: randomUUID() };
  try { await publishNewPrivateFile(filename, record); }
  catch (error) {
    if (error.code === "EEXIST") throw new Error("Core already active or requires explicit stale-lock recovery");
    throw error;
  }
  let released = false;
  return async () => {
    if (released) return;
    const current = JSON.parse(await readFile(filename, "utf8"));
    if (current.nonce !== record.nonce || current.networkId !== networkId || current.pid !== process.pid) {
      throw new Error("Core guard ownership changed; refusing to remove it");
    }
    await unlink(filename);
    released = true;
  };
}
