import path from "node:path";
import { lstat, readFile } from "node:fs/promises";
import { createNetwork, networkStatus } from "./private-state.js";
import { joinNetwork, verifyNetworkMembership, validateCoreOrigin, probeNetworkTransport } from "./network-client.js";
import { startRouter } from "./server.js";
import { IngressVerifier } from "./network-ingress.js";
import { MemberPresenceClient } from "./network-presence-client.js";
import { NetworkDirectoryGrant } from "./network-directory-grant.js";

async function exists(filename) {
  try { await lstat(filename); return true; }
  catch (e) { if (e.code === "ENOENT") return false; throw e; }
}

// Native adapters supply private-directory validation and explicit local
// consent. No execution grant, ingress provisioning, or legacy migration.
export class OnboardingController {
  #server = null;
  #tail = Promise.resolve();
  #closed = false;
  #ingress = null;
  #presence = null;
  #directoryGrant = null;
  #lastIdentity = null;
  constructor({ stateDir, legacyDir, platform, label, privateDirectory,
    port = 17676, allowLoopbackHttp = false } = {}) {
    if (!path.isAbsolute(stateDir || "") || !path.isAbsolute(legacyDir || "") ||
        path.resolve(stateDir) === path.resolve(legacyDir) ||
        !["win32", "darwin", "linux", "android"].includes(platform) ||
        typeof label !== "string" || !label.trim() || label.length > 80 ||
        typeof privateDirectory !== "function") throw new Error("Invalid onboarding adapter");
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid Core port");
    Object.assign(this, { stateDir, legacyDir, platform, label, privateDirectory, port, allowLoopbackHttp });
  }
  // Display-only snapshot: no state reads, no credential access, and no
  // authorization decisions. Mutations always call the fresh #status path.
  #view(identity = this.#lastIdentity) {
    if (!identity) throw new Error("Local identity has not been checked");
    if (identity.mode === "conflict" || identity.mode === "legacy") return { ...identity, coreRunning: false };
    return { ...identity, coreRunning: Boolean(this.#server?.listening),
      ...(this.#server?.listening ? { corePort: this.#server.address().port } : {}),
      ingress: this.#ingress?.status() ?? null,
      presence: this.#presence?.status() ?? { enabled: false, connected: false, state: "offline", executionEnabled: false },
      directoryGrant: this.#directoryGrant?.status() ?? null,
      members: this.#server?.listening ? this.#server.codassolRuntime.privateState.listAgents().map(agent => ({
        id: agent.id, name: agent.label, platform: agent.platform,
        connected: this.#server.codassolRuntime.networkPresence.status(agent.id),
        executionEnabled: false
      })) : [],
      executionEnabled: false };
  }
  async #status() {
    // A failed fresh check must not leave a usable display cache.
    this.#lastIdentity = null;
    if (await exists(this.stateDir)) await this.privateDirectory(this.stateDir, { create: false });
    const status = await networkStatus({ stateDir: this.stateDir });
    const legacy = await exists(this.legacyDir);
    if (status.mode === "legacy" || (legacy && status.mode !== "uninitialized")) {
      this.#lastIdentity = { mode: "conflict" };
      return this.#view();
    }
    if (legacy) { this.#lastIdentity = { mode: "legacy" }; return this.#view(); }
    const coreOrigin = status.mode === "member"
      ? validateCoreOrigin(JSON.parse(await readFile(path.join(this.stateDir, "router.json"), "utf8")).coreOrigin,
        { allowLoopbackHttp: this.allowLoopbackHttp }) : null;
    this.#lastIdentity = { ...status, ...(coreOrigin ? { coreOrigin } : {}) };
    return this.#view();
  }
  #run(task) {
    const next = this.#tail.then(async () => {
      if (this.#closed) throw new Error("Onboarding controller closed");
      return task();
    });
    this.#tail = next.catch(() => {});
    return next;
  }
  async #require(mode) {
    const status = await this.#status();
    if (status.mode !== mode) throw new Error("Onboarding state does not allow this operation");
    return status;
  }
  async #stop() {
    const server = this.#server;
    this.#ingress?.clear();
    this.#ingress = null;
    if (!server) return;
    server.codassolRuntime.agentHub.closeStreams();
    server.codassolRuntime.networkPresence?.closeAll();
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await server.codasCoreGuardReleased;
    this.#server = null;
  }
  dispatch(message) {
    return this.#run(async () => {
      if (!message || typeof message !== "object") throw new Error("Invalid onboarding action");
      const consent = () => {
        if (message.localConsent !== true) throw new Error("Explicit local consent required");
      };
      switch (message.type) {
        case "status": return this.#status();
        case "liveStatus": return this.#view();
        case "create":
          consent();
          if (this.platform === "android") throw new Error("Mobile Core not supported");
          await this.#require("uninitialized");
          await this.privateDirectory(this.stateDir, { create: true });
          await createNetwork({ stateDir: this.stateDir });
          return this.#status();
        case "join":
          consent();
          await this.#require("uninitialized");
          await this.privateDirectory(this.stateDir, { create: true });
          await joinNetwork({ stateDir: this.stateDir, origin: message.origin,
            networkId: message.networkId, invitation: message.invitation,
            platform: this.platform, label: this.label, allowLoopbackHttp: this.allowLoopbackHttp });
          return this.#status();
        case "startCore":
          consent();
          await this.#require("network");
          if (this.platform === "android") throw new Error("Mobile Core not supported");
          if (!this.#server) {
            this.#server = await startRouter({
              stateDir: this.stateDir, listenHost: "127.0.0.1", listenPort: this.port,
              localDeviceLabel: this.label, membershipOnly: true, localRoots: [],
              backendHost: "127.0.0.1", backendPort: 1, backendTimeoutMs: 1000
            });
            this.#ingress = new IngressVerifier({ allowLoopbackHttp: this.allowLoopbackHttp });
            this.#server.codassolRuntime.ingressVerifier = this.#ingress;
          }
          return this.#status();
        case "stopCore":
          await this.#stop();
          return this.#status();
        case "verifyIngress":
          consent();
          await this.#require("network");
          if (!this.#server?.listening || !this.#ingress) throw new Error("Core is not running");
          await this.#ingress.verify(message.origin);
          return this.#status();
        case "clearIngress":
          consent();
          await this.#require("network");
          this.#ingress?.clear();
          return this.#status();
        case "invite":
          consent();
          await this.#require("network");
          if (!this.#server?.listening) throw new Error("Core is not running");
          const ingress = this.#ingress?.status();
          if (message.requireVerifiedIngress === true &&
              (!ingress || message.origin !== ingress.origin)) {
            throw new Error("Verify the selected HTTPS ingress before sharing a remote invitation");
          }
          const grant = await this.#server.codassolRuntime.privateState.issueNetworkInvitation();
          // A regular local invitation still works without a public endpoint.
          return { ...grant, ...(message.requireVerifiedIngress === true && ingress ? { coreOrigin: ingress.origin,
            ingressVerifiedAt: ingress.verifiedAt } : {}) };
        case "cancelInvitations":
          consent();
          await this.#require("network");
          if (!this.#server?.listening) throw new Error("Core is not running");
          return this.#server.codassolRuntime.privateState.cancelNetworkInvitations();
        case "checkMember":
          await this.#require("member");
          return verifyNetworkMembership({ stateDir: this.stateDir, allowLoopbackHttp: this.allowLoopbackHttp });
        case "probeTransport":
          await this.#require("member");
          return probeNetworkTransport({ stateDir: this.stateDir, allowLoopbackHttp: this.allowLoopbackHttp });
        case "startPresence":
          consent();
          await this.#require("member");
          this.#directoryGrant ||= new NetworkDirectoryGrant({ stateDir: this.stateDir, legacyDir: this.legacyDir });
          this.#presence ||= new MemberPresenceClient({ stateDir: this.stateDir, allowLoopbackHttp: this.allowLoopbackHttp,
            directoryGrant: this.#directoryGrant });
          await this.#presence.start();
          return this.#status();
        case "stopPresence":
          await this.#presence?.stop();
          return this.#status();
        case "grantDirectory":
          consent();
          await this.#require("member");
          if (!this.#presence?.status().connected || !this.#directoryGrant) throw new Error("Connected member required");
          this.#directoryGrant.allow(message.path);
          return this.#status();
        case "revokeDirectory":
          consent();
          this.#directoryGrant?.clear();
          return this.#status();
        case "listMemberDirectory":
          consent();
          await this.#require("network");
          if (!this.#server?.listening || !this.#server.codassolRuntime.privateState.getAgent(message.deviceId)) {
            throw new Error("Active member required");
          }
          return this.#server.codassolRuntime.networkPresence.requestListing(message.deviceId);
        default: throw new Error("Unknown onboarding action");
      }
    });
  }
  close() {
    // Finish outstanding actions before stopping any owned Core.
    const next = this.#tail.then(async () => { this.#closed = true; await this.#presence?.stop(); await this.#stop(); });
    this.#closed = true;
    this.#tail = next.catch(() => {});
    return next;
  }
}
