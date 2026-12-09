import test from "node:test";
import assert from "node:assert/strict";
import { IngressVerifier, validateIngressOrigin } from "../src/network-ingress.js";

test("ingress accepts explicit HTTPS DNS origin and rejects insecure or ambiguous origins", () => {
  assert.equal(validateIngressOrigin("https://core.example.com/"), "https://core.example.com");
  for (const value of ["http://core.example.com", "https://127.0.0.1", "https://[::1]",
    "https://localhost", "https://host.local", "https://core.example.com:1234",
    "https://user@core.example.com", "https://core.example.com/a",
    "https://core.example.com/?x=1"]) assert.throws(() => validateIngressOrigin(value));
});

test("proof is unpredictable, short-lived, credential-free, and invalidated on retry", async () => {
  let now = 1000;
  let route;
  let mode = "correct";
  const verifier = new IngressVerifier({
    clock: () => now,
    fetchFn: async (url, options) => {
      route = new URL(url).pathname;
      assert.equal(options.redirect, "error");
      assert.deepEqual(options.headers, { accept: "application/json" });
      assert.equal(verifier.proof(route + "wrong"), null);
      const proof = verifier.proof(route);
      assert.equal(Object.keys(proof).join(), "proof");
      assert.notEqual(proof.proof, route.split("/").at(-1));
      if (mode === "expired") now += 16000;
      if (mode === "wrong") return Response.json({ proof: "A".repeat(43) });
      if (mode === "oversize") return Response.json({ proof: "A".repeat(600) });
      return Response.json(proof);
    }
  });
  assert.equal(verifier.status(), null);
  const first = await verifier.verify("https://core.example.com");
  assert.equal(first.kind, "core-round-trip");
  assert.equal(first.origin, "https://core.example.com");
  assert.equal(verifier.proof(route), null);
  now = first.expiresAt;
  assert.equal(verifier.status(), null);
  for (mode of ["wrong", "oversize", "expired"]) {
    await assert.rejects(verifier.verify("https://core.example.com"));
    assert.equal(verifier.status(), null);
    assert.equal(verifier.proof(route), null);
  }
  mode = "correct";
  await verifier.verify("https://core.example.com");
  await assert.rejects(verifier.verify("http://bad.example.com"));
  assert.equal(verifier.status(), null);
});
