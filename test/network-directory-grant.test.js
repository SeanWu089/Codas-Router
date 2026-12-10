import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, rename, symlink, realpath, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { NetworkDirectoryGrant } from "../src/network-directory-grant.js";
import { OnboardingController } from "../src/onboarding-controller.js";

async function fixture(t, { cleanup = true } = {}) {
  const root = await mkdtemp(path.join(await realpath(process.cwd()), ".codas-listing-test-"));
  if (cleanup) t.after(() => rm(root, {recursive:true,force:true}));
  const workspace=path.join(root,"project"), stateDir=path.join(root,"state"), legacyDir=path.join(root,"legacy");
  await mkdir(workspace);
  await mkdir(stateDir);
  await writeFile(path.join(workspace,"test.txt"),"synthetic-content-must-not-be-returned");
  await writeFile(path.join(workspace,".secret"),"synthetic-hidden");
  await mkdir(path.join(workspace,"folder"));
  await writeFile(path.join(workspace,"folder","nested.txt"),"nested");
  return {root,workspace,stateDir,legacyDir};
}

test("local directory grant exposes only bounded immediate names; denies private roots, expiry, and replacement",async t=>{
  const f=await fixture(t);
  let now=1000;
  const grant=new NetworkDirectoryGrant({...f,clock:()=>now});
  assert.deepEqual(grant.list(),{ok:false,error:"NOT_AUTHORIZED"});
  assert.throws(()=>grant.allow(os.homedir()));
  assert.throws(()=>grant.allow(path.parse(f.workspace).root));
  assert.throws(()=>grant.allow(f.stateDir));
  assert.throws(()=>grant.allow(f.root));
  if (process.platform !== "win32") {
    const alias=path.join(f.root,"alias");
    await symlink(f.workspace,alias);
    await symlink(path.join(f.root,"state"),path.join(f.workspace,"link"));
    assert.throws(()=>grant.allow(alias));
  }
  grant.allow(f.workspace);
  const result=grant.list();
  assert.equal(result.ok,true);
  assert.deepEqual(result.entries.sort((a,b)=>a.name.localeCompare(b.name)),
    [{name:"folder",type:"directory"},{name:"test.txt",type:"file"}]);
  assert.equal(result.truncated,false);
  now+=10*60_000;
  assert.deepEqual(grant.list(),{ok:false,error:"NOT_AUTHORIZED"});
  grant.allow(f.workspace);
  await rename(f.workspace,f.workspace+"-old");
  await mkdir(f.workspace);
  await writeFile(path.join(f.workspace,"replacement.txt"),"not authorized");
  assert.equal(grant.list().error,"DIRECTORY_UNAVAILABLE");
  assert.equal(grant.status(),null);
  grant.allow(f.workspace);
  grant.clear();
  assert.equal(grant.list().error,"NOT_AUTHORIZED");
});

test("Core requests listing only from foreground-approved member and grant is removed on disconnect",async t=>{
  const f=await fixture(t,{cleanup:false});
  const controllers=[];
  const create=(name,port=0)=>{
    const c=new OnboardingController({
      stateDir:path.join(f.stateDir,name),legacyDir:path.join(f.legacyDir,name),
      platform:"win32",label:name,port,allowLoopbackHttp:true,
      privateDirectory:async(p,{create})=>{if(create)await mkdir(p,{recursive:true,mode:0o700});}
    });
    controllers.push(c); return c;
  };
  t.after(async()=>{try{for(const c of controllers.reverse())await c.close();}finally{await rm(f.root,{recursive:true,force:true});}});
  const local=type=>({type,localConsent:true});
  const core=create("core");
  await core.dispatch(local("create"));
  const active=await core.dispatch(local("startCore"));
  const member=create("member");
  const invite=await core.dispatch(local("invite"));
  const joined=await member.dispatch({...local("join"),networkId:invite.networkId,
    invitation:invite.invitation,origin:"http://127.0.0.1:"+active.corePort});
  const list={...local("listMemberDirectory"),deviceId:joined.nodeId};
  await assert.rejects(core.dispatch(list),/not connected/);
  await assert.rejects(member.dispatch({...local("grantDirectory"),path:f.workspace}),/Connected/);
  await member.dispatch(local("startPresence"));
  for(let i=0;i<100;i++){
    if((await member.dispatch({type:"status"})).presence.connected)break;
    await delay(30);
  }
  assert.equal((await member.dispatch({type:"status"})).presence.connected,true);
  assert.deepEqual(await core.dispatch(list),{ok:false,error:"NOT_AUTHORIZED"});
  await assert.rejects(member.dispatch({type:"grantDirectory",path:f.workspace}),/consent/);
  await member.dispatch({...local("grantDirectory"),path:f.workspace});
  // An arbitrary remote path parameter is ignored; the only granted root is used.
  const result=await core.dispatch({...list,path:f.stateDir});
  assert.equal(result.ok,true);
  assert.deepEqual(result.entries.map(e=>e.name).sort(),["folder","test.txt"]);
  assert.equal(JSON.stringify(result).includes("synthetic-content"),false);
  assert.equal(JSON.stringify(result).includes(f.workspace),false);
  await member.dispatch(local("revokeDirectory"));
  assert.equal((await core.dispatch(list)).error,"NOT_AUTHORIZED");
  await member.dispatch({...local("grantDirectory"),path:f.workspace});
  await member.dispatch(local("stopPresence"));
  assert.equal((await member.dispatch({type:"status"})).directoryGrant,null);
  await member.dispatch(local("startPresence"));
  for(let i=0;i<100;i++){
    if((await member.dispatch({type:"status"})).presence.connected)break;
    await delay(30);
  }
  assert.equal((await core.dispatch(list)).error,"NOT_AUTHORIZED");
});
