import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createWindowsPrivateDirectoryAdapter } from "../network-state-acl.mjs";
import { OnboardingController } from "../../../../src/onboarding-controller.js";

test("native Windows ACL + independent Core + joined member + foreground read-only listing", {
  skip: process.platform !== "win32",
  timeout: 180000
}, async t => {
  const root = await mkdtemp(path.join(process.cwd(),"codas-native-network-"));
  const controllers = [];
  t.after(async()=>{
    try { for (const c of controllers.reverse()) await c.close(); }
    finally { await rm(root,{recursive:true,force:true}); }
  });
  async function node(name) {
    const base=path.join(root,name);
    await mkdir(base);
    const environment={...process.env,LOCALAPPDATA:base};
    const stateDir=path.join(base,"CodasWindowsAgent","network-v2");
    const c=new OnboardingController({
      stateDir,legacyDir:path.join(base,"CodasWindowsAgent","state-v3"),
      platform:"win32",label:name,port:0,allowLoopbackHttp:true,
      privateDirectory:createWindowsPrivateDirectoryAdapter({environment})
    });
    controllers.push(c);return c;
  }
  const local = type=>({type,localConsent:true});
  const core=await node("Fixture Core");
  const member=await node("Fixture member");
  await core.dispatch(local("create"));
  const started=await core.dispatch(local("startCore"));
  assert.equal(started.coreRunning,true);
  const grant=await core.dispatch(local("invite"));
  const joined=await member.dispatch({...local("join"),origin:"http://127.0.0.1:"+started.corePort,
    networkId:grant.networkId,invitation:grant.invitation});
  assert.equal(joined.mode,"member");
  await member.dispatch(local("startPresence"));
  for(let i=0;i<100;i++){
    if((await member.dispatch({type:"liveStatus"})).presence.connected)break;
    await delay(50);
  }
  assert.equal((await member.dispatch({type:"liveStatus"})).presence.connected,true);
  const dir=path.join(root,"project");
  await mkdir(dir);
  await writeFile(path.join(dir,"fixture.txt"),"synthetic data");
  await member.dispatch({...local("grantDirectory"),path:dir});
  const result=await core.dispatch({...local("listMemberDirectory"),deviceId:joined.nodeId});
  assert.deepEqual(result,{ok:true,entries:[{name:"fixture.txt",type:"file"}],truncated:false});
  await member.dispatch(local("revokeDirectory"));
  assert.deepEqual(await core.dispatch({...local("listMemberDirectory"),deviceId:joined.nodeId}),
    {ok:false,error:"NOT_AUTHORIZED"});
  await member.dispatch(local("stopPresence"));
  await core.dispatch({type:"stopCore"});
  assert.equal((await core.dispatch({type:"liveStatus"})).coreRunning,false);
});
