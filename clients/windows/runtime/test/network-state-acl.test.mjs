import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { verifyPrivateDescriptor, verifyNativeDescriptor, createWindowsPrivateDirectoryAdapter } from "../network-state-acl.mjs";

const sid="S-1-5-21-100-200-300-1001";
test('dated isolated Beta directory requires explicit opt-in and cannot escape its fixed path',async()=>{
  const environment={LOCALAPPDATA:'C:/Users/Fixture/AppData/Local',SystemRoot:'C:/Windows'};
  const exec=async()=>{throw Error('unexpected native call');};
  const options={environment,platform:'win32',exec};
  assert.throws(()=>createWindowsPrivateDirectoryAdapter({...options,appFolder:'CodasDceBeta20261210'}),/PRIVATE_STATE_ACL_REQUIRED/);
  for(const appFolder of ['CodasDceBeta','CodasDceBeta20261210/../Other','Other'])
    assert.throws(()=>createWindowsPrivateDirectoryAdapter({...options,appFolder,isolatedBeta:true}),/PRIVATE_STATE_ACL_REQUIRED/);
  const verify=createWindowsPrivateDirectoryAdapter({...options,appFolder:'CodasDceBeta20261210',isolatedBeta:true});
  await assert.rejects(verify('C:/Other',{create:false}),/PRIVATE_STATE_ACL_REQUIRED/);
});
test("ACL descriptor requires exact owner, private protected root and inherited full access",()=>{
  const safe="O:"+sid+"G:"+sid+"D:PAI(A;OICI;FA;;;"+sid+")(A;OICI;FA;;;SY)";
  assert.equal(verifyPrivateDescriptor(safe,sid,{root:true}),true);
  const adminOwned=safe.replace("O:"+sid,"O:BA");
  assert.throws(()=>verifyPrivateDescriptor(adminOwned,sid,{root:true}));
  assert.equal(verifyPrivateDescriptor(adminOwned,sid,{root:true,elevatedAdministrator:true}),true);
  assert.throws(()=>verifyPrivateDescriptor(adminOwned+"(A;OICI;FR;;;BU)",sid,{root:true,elevatedAdministrator:true}));
  assert.throws(()=>verifyPrivateDescriptor(adminOwned.replace("OICI;FA;;;"+sid,"OICI;FR;;;"+sid),sid,{root:true,elevatedAdministrator:true}));
  assert.throws(()=>verifyPrivateDescriptor(safe.replace("O:"+sid,"O:S-1-5-21-100-200-300-1002"),sid,{root:true,elevatedAdministrator:true}));
  for (const unsafe of [
    safe.replace("D:PAI","D:AI"),
    safe.replace("O:"+sid,"O:BA"),
    safe+"(A;OICI;FR;;;BU)",
    safe.replace("OICI;FA;;;"+sid,"IO;FA;;;"+sid),
    safe.replace("(A;OICI;FA;;;SY)","(D;OICI;FA;;;SY)"),
    safe+"(XA;OICI;FA;;;SY)"
  ]) assert.throws(()=>verifyPrivateDescriptor(unsafe,sid,{root:true}));
  assert.equal(verifyPrivateDescriptor("O:"+sid+"G:"+sid+"D:AI(A;ID;FA;;;"+sid+")(A;ID;FA;;;SY)",sid),true);
});

test("native Windows ACL creation and verification refuses untrusted access without changing policy",{
  skip:process.platform!=="win32"
},async t=>{
  const root=await mkdtemp(path.join(process.cwd(),"codas-acl-fixture-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const environment={...process.env,LOCALAPPDATA:root};
  // Reproduce a foreign PowerShell host inheriting incompatible modules.
  for(const key of Object.keys(environment))if(key.toLowerCase()==="psmodulepath")delete environment[key];
  environment.PSModulePath=path.join(root,"foreign-powershell-modules");
  const adapter=createWindowsPrivateDirectoryAdapter({environment,appFolder:"CodasWindowsNetworkPreview"});
  const target=path.join(root,"CodasWindowsNetworkPreview","network-v2");
  await adapter(target,{create:true});
  const file=path.join(target,"fixture.json");
  await writeFile(file,"{}");
  await adapter(target,{create:false});
  await adapter(target,{create:true});
  const icacls=path.join(process.env.SystemRoot,"System32","icacls.exe");
  execFileSync(icacls,[file,"/grant","*S-1-5-32-545:R"],{windowsHide:true,stdio:"ignore"});
  await assert.rejects(adapter(target,{create:false}),/PRIVATE_STATE_ACL_REQUIRED/);
  await assert.rejects(adapter(target,{create:true}),/PRIVATE_STATE_ACL_REQUIRED/);
  assert.equal(await readFile(file,"utf8"),"{}");
  await assert.rejects(adapter(root,{create:true}),/PRIVATE_STATE_ACL_REQUIRED/);
});

test('native descriptor uses numeric SIDs and refuses nonprivate or unknown ACEs',()=>{
  const ace={kind:'CommonAce',callback:false,qualifier:0,sid,flags:3,mask:0x1f01ff};
  const descriptor={owner:'S-1-5-32-544',control:4100,aces:[ace,{...ace,sid:'S-1-5-18'}]};
  assert.throws(()=>verifyNativeDescriptor(descriptor,sid,{root:true}));
  const options={root:true,elevatedAdministrator:true};
  assert.equal(verifyNativeDescriptor(descriptor,sid,options),true);
  for(const bad of [{...descriptor,control:4},{...descriptor,owner:'S-1-5-21-1-2-3-4'},...['callback','qualifier','sid','flags','mask','kind'].map((k,i)=>({...descriptor,aces:[{...ace,[k]:[true,1,'S-1-5-32-545',32,1,'ObjectAce'][i]}]}))])assert.throws(()=>verifyNativeDescriptor(bad,sid,options));
});
