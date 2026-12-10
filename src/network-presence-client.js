import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { validateCoreOrigin } from "./network-client.js";
import { validateNetworkIdentity, isNodeId, isNetworkId } from "./network-identity.js";

// Foreground, owner-enabled presence only. No automatic join, no commands,
// no filesystem access, no legacy worker activation.
export class MemberPresenceClient {
  #abort = null;
  #task = null;
  #lastAck = 0;
  #state = "offline";
  constructor({ stateDir, allowLoopbackHttp = false, fetchFn = fetch,
    retryMs = 1000, idleMs = 16000, clock = () => performance.now(),
    directoryGrant = null } = {}) {
    Object.assign(this, { stateDir, allowLoopbackHttp, fetchFn, retryMs, idleMs, clock, directoryGrant });
  }
  status() {
    return { enabled: Boolean(this.#task), connected: this.#state === "online" &&
      this.clock() - this.#lastAck < this.idleMs, state: this.#state,
      executionEnabled: false };
  }
  async start() {
    if (this.#task) return this.status();
    const saved = JSON.parse(await readFile(path.join(this.stateDir, "router.json"), "utf8"));
    if (saved?.version !== 2 || saved.role !== "member" || !isNodeId(saved.nodeId) ||
        typeof saved.agentToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(saved.agentToken)) {
      throw new Error("No complete network membership");
    }
    const network = validateNetworkIdentity(saved.network,{allowLaterEpoch:true});
    const origin = validateCoreOrigin(saved.coreOrigin, { allowLoopbackHttp: this.allowLoopbackHttp });
    const abort = new AbortController();
    this.#abort = abort;
    this.#state = "connecting";
    this.#task = this.#loop(saved, network, origin, abort.signal).finally(() => {
      this.#state = "offline";
      this.#lastAck = 0;
      this.#task = null;
      this.#abort = null;
    });
    return this.status();
  }
  async stop() {
    this.directoryGrant?.clear();
    this.#abort?.abort();
    await this.#task;
    return this.status();
  }
  async #loop(saved, network, origin, signal) {
    const headers = { authorization: "Bearer " + saved.agentToken,
      "x-codas-network-id": network.networkId, "x-codas-node-id": saved.nodeId,
      "x-codas-core-epoch": String(network.epoch) };
    while (!signal.aborted) {
      this.#state = "connecting";
      this.#lastAck = 0;
      const sessionAbort = new AbortController();
      const sessionSignal = AbortSignal.any([signal, sessionAbort.signal]);
      let timer, reader;
      const reset = () => {
        clearTimeout(timer);
        timer = setTimeout(() => sessionAbort.abort(), this.idleMs);
      };
      let permanent = false;
      try {
        reset();
        const response = await this.fetchFn(origin + "/_codassol/network/presence", {
          headers: { ...headers, accept: "text/event-stream" },
          redirect: "error", signal: sessionSignal
        });
        if (response.status === 401 || response.status === 403) permanent = true;
        if (response.status !== 200 ||
            !/^text\/event-stream(?:;|$)/i.test(response.headers.get("content-type") || "")) {
          await response.body?.cancel();
          throw new Error("Presence rejected");
        }
        reader = response.body.getReader();
        const decoder = new TextDecoder("utf-8", { fatal: true });
        let buffer = "", sessionId = null, lastChallenge = null, lastJob = null;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          if (buffer.length > 16384) throw new Error("Presence frame exceeds bound");
          let end;
          while ((end = buffer.indexOf("\n\n")) !== -1) {
            const frame = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const match = /^event: presence\ndata: ([^\r\n]+)$/.exec(frame);
            if (!match) throw new Error("Unexpected presence frame");
            const proof = JSON.parse(match[1]);
            if (proof.networkId !== network.networkId || proof.deviceId !== saved.nodeId ||
                proof.coreEpoch !== network.epoch || proof.executionEnabled !== false ||
                !isNetworkId(proof.sessionId) || !isNetworkId(proof.challenge) ||
                (sessionId && sessionId !== proof.sessionId)) {
              permanent = true;
              throw new Error("Presence identity mismatch");
            }
            sessionId = proof.sessionId;
            if (lastChallenge === proof.challenge) continue;
            const ack = await this.fetchFn(origin + "/_codassol/network/presence/ack", {
              method: "POST", redirect: "error",
              signal: AbortSignal.any([sessionSignal, AbortSignal.timeout(5000)]),
              headers: { ...headers, "content-type": "application/json" },
              body: JSON.stringify({ sessionId, challenge: proof.challenge })
            });
            if (ack.status === 401 || ack.status === 403) permanent = true;
            if (ack.status !== 204) { await ack.body?.cancel(); throw new Error("Presence ACK rejected"); }
            lastChallenge = proof.challenge;
            this.#lastAck = this.clock();
            this.#state = "online";
            reset();
            const request = proof.request;
            if (request !== undefined && request?.type === "list-root" &&
                isNetworkId(request.id) && request.id !== lastJob && !sessionSignal.aborted) {
              lastJob = request.id;
              const result = this.directoryGrant?.list() ?? { ok: false, error: "NOT_AUTHORIZED" };
              const reply = await this.fetchFn(origin + "/_codassol/network/presence/listing", {
                method: "POST", redirect: "error",
                signal: AbortSignal.any([sessionSignal, AbortSignal.timeout(5000)]),
                headers: { ...headers, "content-type": "application/json" },
                body: JSON.stringify({ sessionId, jobId: request.id, result })
              });
              if (reply.status === 401 || reply.status === 403) permanent = true;
              if (reply.status !== 204) { await reply.body?.cancel(); throw new Error("Listing reply rejected"); }
            }
          }
        }
      } catch { /* Fail closed; retry transport failures, not invalid identity. */ }
      finally {
        clearTimeout(timer);
        sessionAbort.abort();
        await reader?.cancel().catch(() => {});
        reader?.releaseLock();
        this.#state = "offline";
        this.#lastAck = 0;
        this.directoryGrant?.clear();
      }
      if (permanent || signal.aborted) break;
      await delay(this.retryMs, undefined, { signal }).catch(() => {});
    }
  }
}
