import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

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
  return process.env.CODASSOL_STATE_DIR || path.join(os.homedir(), ".codassol");
}

export class RouterPrivateState {
  #filePath;
  #state = null;
  #writeChain = Promise.resolve();

  constructor({ stateDir = defaultStateDir() } = {}) {
    this.#filePath = path.join(stateDir, "router.json");
  }

  async init() {
    if (this.#state) return this;
    try {
      const parsed = JSON.parse(await readFile(this.#filePath, "utf8"));
      if (parsed?.version !== 1 || typeof parsed.pairingToken !== "string") {
        throw new Error("Unsupported Codas router private-state format");
      }
      this.#state = {
        version: 1,
        pairingToken: parsed.pairingToken,
        peerToken: typeof parsed.peerToken === "string" && parsed.peerToken.length >= 32
          ? parsed.peerToken : randomSecret(),
        adminToken: typeof parsed.adminToken === "string" && parsed.adminToken.length >= 32
          ? parsed.adminToken : randomSecret(),
        installationId: typeof parsed.installationId === "string" && parsed.installationId.length >= 16
          ? parsed.installationId : randomUUID(),
        agents: parsed.agents && typeof parsed.agents === "object" ? parsed.agents : {}
      };
      if (typeof parsed.peerToken !== "string" || parsed.peerToken.length < 32 ||
          typeof parsed.adminToken !== "string" || parsed.adminToken.length < 32 ||
          typeof parsed.installationId !== "string" || parsed.installationId.length < 16) {
        await this.#persist();
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      this.#state = {
        version: 1,
        pairingToken: randomSecret(),
        peerToken: randomSecret(),
        adminToken: randomSecret(),
        installationId: randomUUID(),
        agents: {}
      };
      await this.#persist();
    }
    return this;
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
    const record = this.#state.agents[safeString(id, "device id")];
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
      if (!record.revokedAt && typeof record.tokenHash === "string" && equalSecretHashes(record.tokenHash, tokenHash)) {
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
      await rename(temp, this.#filePath);
    });
    return this.#writeChain;
  }
}
