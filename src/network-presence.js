import { randomUUID } from "node:crypto";

// Presence is deliberately separate from AgentHub, DeviceRegistry routing,
// and execution grants. Receiving a stream is not enough to count as online:
// the member must acknowledge a server-generated challenge.
export class NetworkPresence {
  #sessions = new Map();
  constructor({ intervalMs = 5000, leaseMs = 20000, clock = () => performance.now() } = {}) {
    Object.assign(this, { intervalMs, leaseMs, clock });
  }
  open(id, response, stillAuthorized, proof) {
    const previous = this.#sessions.get(id);
    if (previous && this.clock() < previous.deadline) return false;
    if (previous) this.close(id);
    const session = { id: randomUUID(), challenge: null, acked: false,
      deadline: this.clock() + this.leaseMs, response, timer: null, job: null };
    this.#sessions.set(id, session);
    const cleanup = () => {
      clearInterval(session.timer);
      this.#finish(session, { ok: false, error: "DISCONNECTED" });
      if (this.#sessions.get(id) === session) this.#sessions.delete(id);
    };
    response.once("close", cleanup);
    response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store", "x-accel-buffering": "no" });
    const send = () => {
      if (!stillAuthorized() || this.clock() >= session.deadline ||
          response.destroyed || response.writableLength > 8192) {
        if (this.#sessions.get(id) === session) this.close(id);
        return;
      }
      // Retain unacknowledged challenge to tolerate a delayed upstream ACK.
      session.challenge ||= randomUUID();
      response.write("event: presence\ndata: " + JSON.stringify({
        ...proof, sessionId: session.id, challenge: session.challenge,
        ...(session.job ? { request: { type: "list-root", id: session.job.id } } : {})
      }) + "\n\n");
    };
    session.send = send;
    send();
    session.timer = setInterval(send, this.intervalMs);
    session.timer.unref?.();
    return true;
  }
  ack(id, sessionId, challenge) {
    const s = this.#sessions.get(id);
    if (!s || s.id !== sessionId || this.clock() >= s.deadline ||
        !s.challenge || s.challenge !== challenge) return false;
    s.challenge = null;
    s.acked = true;
    s.deadline = this.clock() + this.leaseMs;
    return true;
  }
  #finish(session, result) {
    const job = session.job;
    if (!job) return;
    session.job = null;
    clearTimeout(job.timer);
    job.resolve(result);
  }
  requestListing(id) {
    const s = this.#sessions.get(id);
    if (!this.status(id)) throw new Error("Member not connected");
    if (s.job) throw new Error("Member request already pending");
    return new Promise(resolve => {
      const job = { id: randomUUID(), resolve, timer: null };
      s.job = job;
      job.timer = setTimeout(() => this.#finish(s, { ok: false, error: "REQUEST_TIMEOUT" }), 12000);
      s.send();
    });
  }
  completeListing(id, sessionId, jobId, result) {
    const s = this.#sessions.get(id);
    if (!this.status(id) || s.id !== sessionId || !s.job || s.job.id !== jobId) return false;
    let safe;
    if (result?.ok === false && ["NOT_AUTHORIZED", "DIRECTORY_UNAVAILABLE"].includes(result.error)) {
      safe = { ok: false, error: result.error };
    } else if (result?.ok === true && typeof result.truncated === "boolean" &&
        Array.isArray(result.entries) && result.entries.length <= 64 &&
        result.entries.every(e => e && typeof e.name === "string" && e.name.length > 0 &&
          e.name.length <= 128 && !/[/\\\\\x00-\x1f\x7f]/.test(e.name) && !e.name.startsWith(".") &&
          ["file", "directory"].includes(e.type))) {
      safe = { ok: true, entries: result.entries.map(({name,type}) => ({name,type})), truncated: result.truncated };
    } else return false;
    this.#finish(s, safe);
    return true;
  }
  status(id) {
    const s = this.#sessions.get(id);
    return Boolean(s?.acked && !s.response.destroyed && this.clock() < s.deadline);
  }
  close(id) {
    const s = this.#sessions.get(id);
    if (!s) return;
    this.#sessions.delete(id);
    clearInterval(s.timer);
    this.#finish(s, { ok: false, error: "DISCONNECTED" });
    s.response.destroy();
  }
  closeAll() { for (const id of this.#sessions.keys()) this.close(id); }
}
