import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, readFile, writeFile, stat, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createNetwork, networkStatus, RouterPrivateState } from "../src/private-state.js";
import { newNodeId } from "../src/network-identity.js";
import { joinNetwork, validateCoreOrigin, verifyNetworkMembership, probeNetworkTransport } from "../src/network-client.js";
import { createRouterRuntime } from "../src/runtime.js";
import { startRouter } from "../src/server.js";

const testCleanups = new WeakMap();
function onFixtureCleanup(t, callback) {
  const callbacks = testCleanups.get(t) || [];
  callbacks.push(callback);
  testCleanups.set(t, callbacks);
}
async function temp(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codas-onboarding-"));
  t.after(async () => {
    // Test context owns the directory. Let all listeners release their guards
    // before its filesystem state is removed.
    for (const cleanup of testCleanups.get(t) || []) await cleanup();
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}
function config(stateDir) {
  return { stateDir, listenHost: "127.0.0.1", listenPort: 0,
    localDeviceId: "local", localDeviceLabel: "Test Core",
    localRoots: ["/fixture"], backendHost: "127.0.0.1", backendPort: 1, backendTimeoutMs: 1000 };
}
function metadata(network, id = newNodeId()) {
  return { networkId: network.networkId, id, label: "Fixture Node", platform: "win32", roots: [], capabilities: [] };
}
async function listen(t, cfg) {
  const server = await startRouter(cfg);
  const runtime = server.codassolRuntime;
  onFixtureCleanup(t, async () => {
    runtime.agentHub.closeStreams();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await server.codasCoreGuardReleased;
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  async function call(route, token, method = "GET", body) {
    const r = await fetch(origin + route, { method, headers: {
      ...(token ? { authorization: "Bearer " + token } : {}), ...(body ? { "content-type": "application/json" } : {})
    }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json() };
  }
  return { origin, call, runtime };
}

test("explicit create persists independent IDs; status never implicitly initializes; create never overwrites legacy", async t => {
  const root = await temp(t);
  const dir = path.join(root, "new");
  assert.deepEqual(await networkStatus({ stateDir: dir }), { mode: "uninitialized" });
  await assert.rejects(stat(dir), { code: "ENOENT" });
  const identity = await createNetwork({ stateDir: dir });
  const first = await new RouterPrivateState({ stateDir: dir }).init();
  assert.deepEqual(first.network, identity);
  assert.notEqual(identity.networkId, identity.ownerId);
  assert.notEqual(identity.networkId, first.installationId);
  assert.notEqual(identity.ownerId, first.adminToken);
  assert.equal(identity.epoch, 1);
  assert.deepEqual(await networkStatus({ stateDir: dir }), { mode: "network", ...identity });
  const filename = path.join(dir, "router.json");
  const before = await readFile(filename);
  assert.equal(JSON.parse(before).version, 2, "older Router must reject new schema");
  await assert.rejects(createNetwork({ stateDir: dir }), /not empty/);
  assert.deepEqual(await readFile(filename), before);
  const legacy = path.join(root, "legacy");
  const previous = await new RouterPrivateState({ stateDir: legacy }).init();
  const priorFile = await readFile(path.join(legacy, "router.json"));
  await assert.rejects(createNetwork({ stateDir: legacy }), /not empty/);
  assert.deepEqual(await readFile(path.join(legacy, "router.json")), priorFile);
  assert.deepEqual(await networkStatus({ stateDir: legacy }), { mode: "legacy" });
  assert.equal((await new RouterPrivateState({ stateDir: legacy }).init()).adminToken, previous.adminToken);
  const second = await createNetwork({ stateDir: path.join(root, "independent") });
  assert.notEqual(second.networkId, identity.networkId);
  assert.notEqual(second.coreNodeId, identity.coreNodeId);
});

test("simultaneous Create never replaces another initialization", async t => {
  const dir = await temp(t);
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => createNetwork({ stateDir: dir })));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  const winner = results.find(r => r.status === "fulfilled").value;
  assert.deepEqual((await new RouterPrivateState({ stateDir: dir }).init()).network, winner);
});

test("Core runtime uses persisted identity and refuses wrong identity or implicit root grants", async t => {
  const dir = await temp(t);
  const identity = await createNetwork({ stateDir: dir });
  await assert.rejects(createRouterRuntime({ ...config(dir), localDeviceId: "other" }), /conflicts/);
  await assert.rejects(createRouterRuntime({ ...config(dir), localRoots: [] }), /local roots/);
  await assert.rejects(createRouterRuntime({ ...config(dir), listenHost: "0.0.0.0" }), /loopback/);
  const runtime = await createRouterRuntime(config(dir));
  assert.equal(runtime.localDeviceId, identity.coreNodeId);
  assert.equal(runtime.peerMesh.peers.size, 0);
  assert.equal(runtime.devices.get(identity.coreNodeId).id, identity.coreNodeId);
  assert.equal((await createRouterRuntime(config(dir))).localDeviceId, identity.coreNodeId);
});

test("invites are one-use, expire, survive restart, and never authorize a different network or execution", async t => {
  const dir = await temp(t);
  const network = await createNetwork({ stateDir: dir });
  const state = await new RouterPrivateState({ stateDir: dir }).init();
  const grant = await state.issueNetworkInvitation({ ttlMs: 1000, now: 1000 });
  const serialized = await readFile(path.join(dir, "router.json"), "utf8");
  assert.equal(serialized.includes(grant.invitation), false);
  const reloaded = await new RouterPrivateState({ stateDir: dir }).init();
  await assert.rejects(reloaded.enrollNetworkAgent(metadata({ networkId: randomUUID() }), grant.invitation, { now: 1500 }), /Wrong/);
  await assert.rejects(reloaded.enrollNetworkAgent({ ...metadata(network), roots: ["/unapproved"] }, grant.invitation, { now: 1500 }), /does not authorize/);
  await assert.rejects(reloaded.enrollNetworkAgent(metadata(network), grant.invitation, { now: 2000 }), /expired/);
  const one = await reloaded.issueNetworkInvitation({ ttlMs: 2000, now: 2000 });
  const uses = await Promise.allSettled([metadata(network), metadata(network)].map(m =>
    reloaded.enrollNetworkAgent(m, one.invitation, { now: 2001 })));
  assert.equal(uses.filter(x => x.status === "fulfilled").length, 1);
  const member = uses.find(x => x.status === "fulfilled").value;
  const persisted = await new RouterPrivateState({ stateDir: dir }).init();
  assert.equal(persisted.authenticateAgent(member.token).networkId, network.networkId);
  assert.equal(persisted.authenticateAgent(one.invitation), null);
  assert.equal(persisted.verifyAdminToken(member.token), false);
  await assert.rejects(persisted.enrollNetworkAgent(metadata(network), one.invitation, { now: 2002 }), /already used/);
  await persisted.revokeAgent(member.agent.id);
  assert.equal((await new RouterPrivateState({ stateDir: dir }).init()).authenticateAgent(member.token), null);
});

test("actual HTTP Create/Join contract: invitation-only, correct network, no automatic Core or execution activation", async t => {
  const root = await temp(t);
  const dir = path.join(root, "core");
  const net = await createNetwork({ stateDir: dir });
  const cfg = config(dir);
  const { origin, call, runtime } = await listen(t, cfg);
  const admin = runtime.privateState.adminToken;
  const issue = () => call("/_codassol/network/invitations", admin, "POST", {});
  assert.equal((await call("/_codassol/network", null)).status, 401);
  assert.deepEqual((await call("/_codassol/network", admin)).body.network, net);
  assert.equal((await call("/_codassol/network/invitations", runtime.privateState.pairingToken, "POST", {})).status, 401);
  const grant = (await issue()).body;
  assert.equal((await call("/_codassol/network/join", grant.invitation, "POST", metadata({ networkId: randomUUID() }))).status, 409);
  assert.equal((await call("/_codassol/agent/enroll", runtime.privateState.pairingToken, "POST", metadata(net))).status, 403);
  assert.equal((await call("/_codassol/peer/info", runtime.privateState.peerToken)).status, 403);
  const memberDir = path.join(root, "member");
  const joined = await joinNetwork({ stateDir: memberDir, origin, networkId: net.networkId,
    invitation: grant.invitation, label: "Test Windows", platform: "win32", allowLoopbackHttp: true });
  assert.equal(joined.mode, "member");
  assert.equal(joined.networkId, net.networkId);
  const saved = JSON.parse(await readFile(path.join(memberDir, "router.json")));
  assert.equal(saved.role, "member");
  assert.notEqual(saved.nodeId, net.coreNodeId);
  assert.equal(JSON.stringify(saved).includes(grant.invitation), false);
  assert.equal(JSON.stringify(joined).includes(saved.agentToken), false);
  assert.deepEqual(await networkStatus({ stateDir: memberDir }), { mode: "member", networkId: net.networkId, nodeId: saved.nodeId });
  await assert.rejects(createNetwork({ stateDir: memberDir }), /not empty/);
  await assert.rejects(createRouterRuntime(config(memberDir)), /non-Core/);
  assert.equal((await call("/_codassol/network/join", grant.invitation, "POST", metadata(net))).status, 403);
  const checked = await verifyNetworkMembership({ stateDir: memberDir, allowLoopbackHttp: true });
  assert.deepEqual(checked, { verified: true, networkId: net.networkId, nodeId: saved.nodeId, coreEpoch: 1, executionEnabled: false });
  for (const mismatch of [{ networkId: randomUUID() }, { coreEpoch: 2 }, { deviceId: newNodeId() }]) {
    await assert.rejects(verifyNetworkMembership({ stateDir: memberDir, allowLoopbackHttp: true,
      fetchFn: async (url, options) => {
        assert.equal(url, origin + "/_codassol/network/member");
        assert.equal(options.redirect, "error");
        return { status: 200, json: async () => ({ ok: true, networkId: net.networkId,
          deviceId: saved.nodeId, coreEpoch: 1, executionEnabled: false, ...mismatch }) };
      } }), /mismatch/);
  }
  const proof = await probeNetworkTransport({ stateDir: memberDir, allowLoopbackHttp: true });
  assert.equal(proof.transport, "sse-probe");
  assert.equal(proof.networkId, net.networkId);
  assert.equal(proof.nodeId, saved.nodeId);
  assert.equal(proof.executionEnabled, false);
  assert.equal((await call("/_codassol/network/probe", saved.agentToken)).status, 409);
  for (const response of [
    new Response("not sse", { headers: { "content-type": "text/plain" } }),
    new Response("x".repeat(4097), { headers: { "content-type": "text/event-stream" } }),
    new Response('event: ready\ndata: {"networkId":"wrong"}\n\n', { headers: { "content-type": "text/event-stream" } })
  ]) {
    await assert.rejects(probeNetworkTransport({ stateDir: memberDir, allowLoopbackHttp: true,
      fetchFn: async (_url, options) => {
        assert.equal(options.redirect, "error");
        return response;
      } }));
  }
  const outstanding = (await issue()).body;
  assert.equal((await call("/_codassol/network/invitations", saved.agentToken, "DELETE")).status, 401);
  assert.equal((await call("/_codassol/network/invitations", admin)).body.activeCount, 1);
  assert.equal((await call("/_codassol/network/invitations", admin, "DELETE")).body.canceledCount, 1);
  assert.equal((await call("/_codassol/network/join", outstanding.invitation, "POST", metadata(net))).status, 403);
  const whoami = await call("/_codassol/network/member", saved.agentToken);
  assert.deepEqual(whoami.body, { ok: true, networkId: net.networkId, deviceId: saved.nodeId, coreEpoch: 1, executionEnabled: false });
  assert.equal((await call("/_codassol/agent/heartbeat", saved.agentToken, "POST", {})).status, 403);
  assert.equal((await call("/_codassol/agent/events", saved.agentToken)).status, 403);
  assert.equal(runtime.devices.get(saved.nodeId), null);
  assert.equal((await call("/_codassol/network/invitations", saved.agentToken, "POST", {})).status, 401);
  assert.equal((await call("/_codassol/devices/" + saved.nodeId, admin, "DELETE")).status, 200);
  assert.equal((await call("/_codassol/network/member", saved.agentToken)).status, 401);
  await assert.rejects(verifyNetworkMembership({ stateDir: memberDir, allowLoopbackHttp: true }), /not verified/);
  await assert.rejects(probeNetworkTransport({ stateDir: memberDir, allowLoopbackHttp: true }), /rejected/);
  assert.deepEqual(JSON.parse(await readFile(path.join(memberDir, "router.json"))), saved);
});

test("Join validates HTTPS and refuses redirect/replay; failed joins retain explicit pending state", async t => {
  const root = await temp(t);
  assert.equal(validateCoreOrigin("https://core.example.com/"), "https://core.example.com");
  for (const origin of ["http://core.example.com", "https://user:secret@core.example.com",
    "https://core.example.com/?", "https://core.example.com/path", "https://core.example.com/path/..", "https://@core.example.com", "https://core.example.com/#hash"]) {
    assert.throws(() => validateCoreOrigin(origin));
  }
  const dir = path.join(root, "pending");
  const netId = randomUUID();
  const args = { stateDir: dir, origin: "https://core.example.com", networkId: netId,
    invitation: "A".repeat(43), label: "Test", platform: "darwin",
    fetchFn: async (_url, options) => { assert.equal(options.redirect, "error"); throw new Error("connection interrupted"); } };
  await assert.rejects(joinNetwork(args), /interrupted/);
  const pending = await networkStatus({ stateDir: dir });
  assert.equal(pending.mode, "joining");
  assert.equal(pending.networkId, netId);
  assert.equal((await readFile(path.join(dir, "router.json"), "utf8")).includes(args.invitation), false);
  await assert.rejects(joinNetwork({ ...args, fetchFn: () => assert.fail("Must not replay") }), /not empty/);
  await assert.rejects(createNetwork({ stateDir: dir }), /not empty/);
});

test("only one explicit Core listener may manage a local network; clean shutdown releases guard", async t => {
  const dir = await temp(t);
  const net = await createNetwork({ stateDir: dir });
  const cfg = config(dir);
  const stale = await createRouterRuntime(cfg);
  await assert.rejects(startRouter(cfg, stale), /load fresh state/);
  const first = await startRouter(cfg);
  let second;
  onFixtureCleanup(t, async () => {
    for (const server of [first, second]) if (server?.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await server.codasCoreGuardReleased;
    }
  });
  await assert.rejects(startRouter(cfg), /already active/);
  await new Promise(resolve => first.close(resolve));
  await first.codasCoreGuardReleased;
  second = await startRouter(cfg);
  assert.equal(second.codassolRuntime.localDeviceId, net.coreNodeId);
  await new Promise(resolve => second.close(resolve));
  await second.codasCoreGuardReleased;
  await writeFile(path.join(dir, "core-active.lock"), "stale or damaged", { flag: "wx" });
  await assert.rejects(startRouter(cfg), /stale-lock recovery/);
});

test("Create and Join race cannot publish two different local roles", async t => {
  const dir = await temp(t);
  const networkId = randomUUID();
  const results = await Promise.allSettled([
    createNetwork({ stateDir: dir }),
    joinNetwork({ stateDir: dir, origin: "https://core.example.com", networkId,
      invitation: "A".repeat(43), label: "Fixture", platform: "darwin",
      fetchFn: async () => { throw new Error("Fixture interrupted"); } })
  ]);
  const status = await networkStatus({ stateDir: dir });
  assert.ok(["network", "joining"].includes(status.mode));
  assert.equal(results.filter(r => r.status === "fulfilled").length, status.mode === "network" ? 1 : 0);
  if (status.mode === "joining") await assert.rejects(createRouterRuntime(config(dir)), /non-Core/);
});

test("invitation cancellation and enrollment commit atomically; failed persistence publishes no new membership", async t => {
  const root = await temp(t);
  const dir = path.join(root, "core");
  const network = await createNetwork({ stateDir: dir });
  const state = await new RouterPrivateState({ stateDir: dir }).init();
  const grant = await state.issueNetworkInvitation();
  const joining = metadata(network);
  // Synthetic directory displacement forces the write to fail without
  // corrupting the original file or touching production state.
  const moved = dir + "-fixture";
  await rename(dir, moved);
  try {
    await assert.rejects(state.enrollNetworkAgent(joining, grant.invitation), { code: "ENOENT" });
    assert.equal(state.getAgent(joining.id), null);
    assert.equal(state.listNetworkInvitations().activeCount, 1);
    await assert.rejects(state.cancelNetworkInvitations(), { code: "ENOENT" });
    assert.equal(state.listNetworkInvitations().activeCount, 1);
  } finally { await rename(moved, dir); }
  const member = await state.enrollNetworkAgent(joining, grant.invitation);
  const other = await state.issueNetworkInvitation();
  const results = await Promise.allSettled([state.cancelNetworkInvitations(),
    state.enrollNetworkAgent(metadata(network), other.invitation)]);
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[1].status, "rejected");
  const reopened = await new RouterPrivateState({ stateDir: dir }).init();
  assert.equal(reopened.listNetworkInvitations().activeCount, 0);
  assert.equal(reopened.authenticateAgent(member.token).id, joining.id);
  await assert.rejects(reopened.enrollNetworkAgent(metadata(network), other.invitation), /already used/);
});
