import { randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { validateCoreOrigin } from "./network-client.js";

const PREFIX = "/_codassol/network/ingress-proof/";
const PROOF_TTL_MS = 15_000;
const VERIFICATION_TTL_MS = 5 * 60_000;
const secret = () => randomBytes(32).toString("base64url");

export function validateIngressOrigin(value, { allowLoopbackHttp = false } = {}) {
  const origin = validateCoreOrigin(value, { allowLoopbackHttp });
  const url = new URL(origin);
  if (allowLoopbackHttp && url.protocol === "http:" &&
      ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) return origin;
  const labels = url.hostname.split(".");
  if (url.protocol !== "https:" || url.port || isIP(url.hostname) ||
      labels.length < 2 || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      ["localhost", "local", "internal", "test", "invalid"].includes(labels.at(-1))) {
    throw new Error("Public HTTPS DNS origin required");
  }
  return origin;
}

// Ephemeral challenge service owned by exactly one running Core. A successful
// check proves a round trip from this host through the chosen endpoint back to
// this Core, not independent public reachability, DNS ownership or task access.
export class IngressVerifier {
  #pending = null;
  #verified = null;
  constructor({ allowLoopbackHttp = false, fetchFn = fetch, clock = Date.now } = {}) {
    Object.assign(this, { allowLoopbackHttp, fetchFn, clock });
  }
  status() {
    const result = this.#verified;
    return result && this.clock() < result.expiresAt ? { ...result } : null;
  }
  clear() {
    this.#pending = null;
    this.#verified = null;
  }
  proof(path) {
    const p = this.#pending;
    if (!p || this.clock() >= p.expiresAt || path !== PREFIX + p.challenge) return null;
    return { proof: p.answer };
  }
  async verify(value) {
    // New verification invalidates old readiness, including an invalid address.
    this.clear();
    const origin = validateIngressOrigin(value, this);
    const p = { challenge: secret(), answer: secret(), expiresAt: this.clock() + PROOF_TTL_MS };
    this.#pending = p;
    try {
      // Never send admin, member or invitation credentials to an unverified host.
      const response = await this.fetchFn(origin + PREFIX + p.challenge, {
        method: "GET", redirect: "error", cache: "no-store",
        signal: AbortSignal.timeout(5000), headers: { accept: "application/json" }
      });
      if (response.status !== 200 || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") || "")) {
        await response.body?.cancel();
        throw new Error("Ingress proof rejected");
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let body = "", bytes = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) { body += decoder.decode(); break; }
          bytes += value.byteLength;
          if (bytes > 512) throw new Error("Ingress proof exceeds bound");
          body += decoder.decode(value, { stream: true });
        }
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      const result = JSON.parse(body);
      if (this.#pending !== p || this.clock() >= p.expiresAt ||
          !result || typeof result.proof !== "string" ||
          !/^[A-Za-z0-9_-]{43}$/.test(result.proof) ||
          !timingSafeEqual(Buffer.from(result.proof), Buffer.from(p.answer))) {
        throw new Error("Ingress did not reach this Core");
      }
      const verifiedAt = this.clock();
      this.#verified = { origin, verifiedAt, expiresAt: verifiedAt + VERIFICATION_TTL_MS,
        kind: "core-round-trip" };
      return this.status();
    } finally { if (this.#pending === p) this.#pending = null; }
  }
}
