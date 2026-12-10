import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { OnboardingController } from "../src/onboarding-controller.js";
import { NetworkPresence } from "../src/network-presence.js";
import { EventEmitter } from "node:events";
import { MemberPresenceClient } from "../src/network-presence-client.js";

const local = type => ({ type, localConsent: true });
async function eventually(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await predicate()) return;
    await delay(30);
  }
  assert.fail("condition not reached");
}
test("presence requires current challenge, exact session, and fresh lease", () => {
  let now = 0;
  const service = new NetworkPresence({ clock: () => now, intervalMs: 100000, leaseMs: 20 });
  const response = new EventEmitter();
  Object.assign(response, {
    destroyed: false, writableLength: 0, writeHead() {},
    write(s) { this.frame = JSON.parse(s.split("data: ")[1]); },
    destroy() { this.destroyed = true; this.emit("close"); }
  });
  try {
    assert.equal(service.open("node", response, () => true, {}), true);
    assert.equal(service.status("node"), false);
    assert.equal(service.open("node", response, () => true, {}), false);
    assert.equal(service.ack("node", "wrong", response.frame.challenge), false);
    assert.equal(service.ack("node", response.frame.sessionId, response.frame.challenge), true);
    assert.equal(service.status("node"), true);
    assert.equal(service.ack("node", response.frame.sessionId, response.frame.challenge), false);
    now = 20;
    assert.equal(service.status("node"), false);
    assert.equal(service.ack("node", response.frame.sessionId, response.frame.challenge), false);
    service.close("node");
    assert.equal(response.destroyed, true);
  } finally { service.closeAll(); }
});

test("explicit network presence is independent of execution and reconnects after Core restarts", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(),"codas-presence-"));
  const controllers = [];
  const make = (name, port = 0) => {
    const controller = new OnboardingController({ stateDir: path.join(root,name,"network-v2"),
      legacyDir: path.join(root,name,"legacy"), platform:"win32", label:name, port,
      allowLoopbackHttp:true, privateDirectory: async(p,{create}) => {
        if (create) await mkdir(p,{recursive:true,mode:0o700});
      } });
    controllers.push(controller); return controller;
  };
  let memberClient;
  t.after(async () => {
    await memberClient?.stop();
    for (const c of controllers.reverse()) await c.close();
    await rm(root,{recursive:true,force:true});
  });
  const core = make("core");
  await core.dispatch(local("create"));
  const started = await core.dispatch(local("startCore"));
  const origin = "http://127.0.0.1:"+started.corePort;
  const member = make("member");
  const grant = await core.dispatch(local("invite"));
  const joined = await member.dispatch({...local("join"),origin, networkId:grant.networkId,invitation:grant.invitation});
  assert.equal(joined.presence.connected,false);
  await assert.rejects(member.dispatch({type:"startPresence"}),/consent/);
  const memberState = JSON.parse(await readFile(path.join(root,"member","network-v2","router.json")));
  const admin = JSON.parse(await readFile(path.join(root,"core","network-v2","router.json"))).adminToken;
  const auth = {authorization:"Bearer "+memberState.agentToken, "x-codas-network-id":grant.networkId,
    "x-codas-core-epoch":"1","x-codas-node-id":joined.nodeId};
  // Reject wrong epoch and all legacy execution paths before connecting.
  assert.equal((await fetch(origin+"/_codassol/network/presence",{headers:{...auth,"x-codas-core-epoch":"2"}})).status,409);
  assert.equal((await fetch(origin+"/_codassol/agent/events",{headers:auth})).status,403);
  assert.equal((await fetch(origin+"/_codassol/network/members",{headers:auth})).status,401);
  await member.dispatch(local("startPresence"));
  await eventually(async()=> (await member.dispatch({type:"status"})).presence.connected);
  await eventually(async()=> (await core.dispatch({type:"status"})).members[0].connected);
  assert.equal((await core.dispatch({type:"status"})).members[0].executionEnabled,false);
  assert.equal((await fetch(origin+"/_codassol/network/presence",{headers:auth})).status,409);
  assert.equal((await fetch(origin+"/_codassol/network/presence/ack",{method:"POST",headers:{...auth,"content-type":"application/json"},body:"{}"})).status,409);
  await core.dispatch({type:"stopCore"});
  await eventually(async()=> !(await member.dispatch({type:"status"})).presence.connected);
  // Reopen the same persisted network on the original port.
  core.port = started.corePort;
  await core.dispatch(local("startCore"));
  await eventually(async()=> (await member.dispatch({type:"status"})).presence.connected);
  const revoked = await fetch(origin+"/_codassol/devices/"+joined.nodeId,{method:"DELETE",headers:{authorization:"Bearer "+admin}});
  assert.equal(revoked.status,200);
  await eventually(async()=> !(await member.dispatch({type:"status"})).presence.enabled);
  assert.equal((await core.dispatch({type:"status"})).members.length,0);
  assert.equal((await fetch(origin+"/_codassol/network/presence",{headers:auth})).status,401);
});

test("presence refuses mismatched identity without acknowledging or retrying", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(),"codas-presence-rejected-"));
  const controller = new OnboardingController({stateDir:path.join(root,"core"),legacyDir:path.join(root,"old"),
    platform:"win32",label:"Core",port:0,allowLoopbackHttp:true,privateDirectory:async(p,{create})=>{if(create)await mkdir(p,{recursive:true});}});
  let client;
  t.after(async()=>{await client?.stop();await controller.close();await rm(root,{recursive:true,force:true});});
  await controller.dispatch(local("create"));
  const core = await controller.dispatch(local("startCore"));
  const invite = await controller.dispatch(local("invite"));
  const member = new OnboardingController({stateDir:path.join(root,"member"),legacyDir:path.join(root,"old-member"),
    platform:"win32",label:"Member",port:0,allowLoopbackHttp:true,privateDirectory:async(p,{create})=>{if(create)await mkdir(p,{recursive:true});}});
  t.after(()=>member.close());
  await member.dispatch({...local("join"),origin:"http://127.0.0.1:"+core.corePort,networkId:invite.networkId,invitation:invite.invitation});
  let requests=0;
  client = new MemberPresenceClient({stateDir:path.join(root,"member"),allowLoopbackHttp:true,retryMs:10,
    fetchFn:async (_url,options)=>{
      requests++; assert.equal(options.redirect,"error");
      return new Response('event: presence\ndata: {"networkId":"wrong"}\n\n',{headers:{"content-type":"text/event-stream"}});
    }});
  await client.start();
  await eventually(()=>!client.status().enabled);
  await delay(30);
  assert.equal(requests,1);
  assert.equal(client.status().connected,false);
});
