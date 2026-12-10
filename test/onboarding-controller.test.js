import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { OnboardingController } from "../src/onboarding-controller.js";
import { startRouter } from "../src/server.js";

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codas-onboarding-adapter-"));
  const controllers = [];
  const checks = [];
  const make = (name, override = {}) => {
    const controller = new OnboardingController({
      stateDir: path.join(dir, name, "network-v2"), legacyDir: path.join(dir, name, "state-v3"),
      platform: "win32", label: "Fixture Windows", port: 0, allowLoopbackHttp: true,
      privateDirectory: async (p, { create }) => {
        checks.push({ p, create });
        if (create) await mkdir(p, { recursive: true, mode: 0o700 });
        else assert.equal((await stat(p)).isDirectory(), true);
      },
      ...override
    });
    controllers.push(controller);
    return controller;
  };
  t.after(async () => {
    for (const controller of controllers.reverse()) await controller.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, make, checks };
}
const local = type => ({ type, localConsent: true });

test("Windows-first membership Core works without Mac, backend, or permission grant", async t => {
  const { make, checks } = await fixture(t);
  const core = make("core");
  assert.equal((await core.dispatch({ type: "status" })).mode, "uninitialized");
  assert.equal(checks.length, 0);
  await assert.rejects(core.dispatch({ type: "create" }), /local consent/);
  await assert.rejects(core.dispatch(local("startCore")), /state does not allow/);
  const created = await core.dispatch(local("create"));
  assert.equal(created.mode, "network");
  assert.equal(created.coreRunning, false);
  assert.equal(created.executionEnabled, false);
  const active = await core.dispatch(local("startCore"));
  assert.equal(active.coreRunning, true);
  const base = "http://127.0.0.1:" + active.corePort;
  const health = await fetch(base + "/_codassol/health");
  assert.deepEqual(await health.json(), { ok: true, backendReachable: false });
  for (const url of ["/mcp", "/healthz", "/.well-known/oauth-authorization-server", "/_codassol/health"]) {
    const denied = await fetch(base + url, { method: "POST", body: "{}" });
    assert.equal(denied.status, 403);
  }
  assert.equal((await fetch(base + "/_codassol/network")).status, 401);
  await assert.rejects(core.dispatch({ type: "invite" }), /local consent/);
  const invitation = await core.dispatch(local("invite"));
  const member = make("member", { platform: "android", label: "Fixture phone" });
  await assert.rejects(member.dispatch(local("create")), /Mobile Core/);
  const joined = await member.dispatch({ ...local("join"), origin: base,
    networkId: invitation.networkId, invitation: invitation.invitation });
  assert.equal(joined.mode, "member");
  assert.equal(joined.coreOrigin, base);
  assert.equal("agentToken" in joined, false);
  assert.equal("invitation" in joined, false);
  assert.equal(joined.executionEnabled, false);
  const check = await member.dispatch({ type: "checkMember" });
  assert.equal(check.verified, true);
  const proof = await member.dispatch({ type: "probeTransport" });
  assert.equal(proof.transport, "sse-probe");
  await core.dispatch(local("invite"));
  await assert.rejects(core.dispatch({ type: "cancelInvitations" }), /local consent/);
  assert.equal((await core.dispatch(local("cancelInvitations"))).activeCount, 0);
  assert.equal((await member.dispatch({ type: "checkMember" })).verified, true);
  assert.equal(check.networkId, created.networkId);
  await assert.rejects(member.dispatch(local("startCore")), /state does not allow/);
  await assert.rejects(core.dispatch(local("create")), /state does not allow/);
  const stopped = await core.dispatch({ type: "stopCore" });
  assert.equal(stopped.coreRunning, false);
  await assert.rejects(member.dispatch({ type: "checkMember" }));
  const restarted = await core.dispatch(local("startCore"));
  assert.equal(restarted.networkId, created.networkId);
  assert.equal(restarted.coreNodeId, created.coreNodeId);
});

test("legacy state is never migrated or overwritten; mixed roles fail closed", async t => {
  const { dir, make, checks } = await fixture(t);
  const old = path.join(dir, "legacy", "state-v3");
  await mkdir(old, { recursive: true });
  const filename = path.join(old, "profile.json");
  await writeFile(filename, '{"fixture":true}');
  const legacy = make("legacy");
  assert.equal((await legacy.dispatch({ type: "status" })).mode, "legacy");
  await assert.rejects(legacy.dispatch(local("create")));
  await assert.rejects(legacy.dispatch(local("startCore")));
  assert.equal(checks.length, 0);
  assert.equal(await readFile(filename, "utf8"), '{"fixture":true}');
  const both = make("both");
  await both.dispatch(local("create"));
  await mkdir(path.join(dir, "both", "state-v3"));
  assert.equal((await both.dispatch({ type: "status" })).mode, "conflict");
  await assert.rejects(both.dispatch(local("startCore")));
});

test("native private-directory denial prevents creation; listener conflict preserves identity", async t => {
  const { make } = await fixture(t);
  const denied = make("denied", { privateDirectory: async () => { throw new Error("ACL denied"); } });
  await assert.rejects(denied.dispatch(local("create")), /ACL denied/);
  assert.equal((await denied.dispatch({ type: "status" })).mode, "uninitialized");
  const foreign = http.createServer((_req, res) => res.end("foreign"));
  await new Promise(resolve => foreign.listen(0, "127.0.0.1", resolve));
  const core = make("port-conflict", { port: foreign.address().port });
  try {
    const created = await core.dispatch(local("create"));
    await assert.rejects(core.dispatch(local("startCore")), { code: "EADDRINUSE" });
    assert.equal((await core.dispatch({ type: "status" })).networkId, created.networkId);
    assert.equal(await (await fetch("http://127.0.0.1:" + foreign.address().port)).text(), "foreign");
  } finally { foreign.closeAllConnections(); await new Promise(resolve => foreign.close(resolve)); }
  assert.equal((await core.dispatch(local("startCore"))).coreRunning, true);
});

test("membership-only launch cannot create implicit legacy state", async t => {
  const { dir } = await fixture(t);
  const stateDir = path.join(dir, "missing");
  await assert.rejects(startRouter({ stateDir, listenHost: "127.0.0.1", listenPort: 0, membershipOnly: true }), /existing explicit/);
  await assert.rejects(stat(stateDir), { code: "ENOENT" });
});

test("configured ingress round trip is bound to running Core and gates remote invitation", async t => {
  const { make } = await fixture(t);
  const core = make("ingress-core");
  await core.dispatch(local("create"));
  const active = await core.dispatch(local("startCore"));
  const origin = "http://127.0.0.1:" + active.corePort;
  await assert.rejects(core.dispatch({ ...local("invite"), requireVerifiedIngress: true, origin }), /Verify/);
  await assert.rejects(core.dispatch({ type: "verifyIngress", origin }), /consent/);
  const verified = await core.dispatch({ ...local("verifyIngress"), origin });
  assert.equal(verified.ingress.origin, origin);
  assert.equal(verified.ingress.kind, "core-round-trip");
  const remote = await core.dispatch({ ...local("invite"), requireVerifiedIngress: true, origin });
  assert.equal(remote.coreOrigin, origin);
  const member = make("ingress-member");
  const joined = await member.dispatch({ ...local("join"), origin: remote.coreOrigin,
    networkId: remote.networkId, invitation: remote.invitation });
  assert.equal(joined.mode, "member");
  assert.equal((await member.dispatch({type:"probeTransport"})).verified, true);
  assert.equal((await fetch(origin + "/_codassol/network/ingress-proof/unknown")).status, 404);
  assert.equal((await core.dispatch(local("invite"))).coreOrigin, undefined);
  await assert.rejects(core.dispatch({ ...local("invite"), requireVerifiedIngress: true, origin: "https://other.example.com" }), /Verify/);
  const stopped = await core.dispatch({ type: "stopCore" });
  assert.equal(stopped.ingress, null);
  const restarted = await core.dispatch(local("startCore"));
  assert.equal(restarted.ingress, null);
  await assert.rejects(core.dispatch({ ...local("invite"), requireVerifiedIngress: true, origin }), /Verify/);
});

test("live status is display only; authorization still rechecks private state", async t => {
  const { make } = await fixture(t);
  let checks = 0, deny = false;
  const c = make("display", { privateDirectory: async(p,{create}) => {
    checks++;
    if (deny) throw new Error("private directory rejected");
    if (create) await mkdir(p,{recursive:true,mode:0o700});
  }});
  await assert.rejects(c.dispatch({type:"liveStatus"}),/not been checked/);
  await c.dispatch(local("create"));
  await c.dispatch(local("startCore"));
  const before = checks;
  assert.equal((await c.dispatch({type:"liveStatus"})).coreRunning,true);
  assert.equal(checks,before);
  deny = true;
  await assert.rejects(c.dispatch(local("invite")),/private directory rejected/);
  await assert.rejects(c.dispatch({type:"liveStatus"}),/not been checked/);
  deny = false;
  assert.equal((await c.dispatch({type:"status"})).mode,"network");
});
