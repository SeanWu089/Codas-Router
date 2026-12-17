import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,realpath,rm,symlink,rename} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DCE_WORKSPACE_PROFILE,workspaceLiteTools,parseWorkspaceLiteCall} from '../src/dce-workspace-tools.js';
import {createDceWorkspaceToolPolicy} from '../src/dce-workspace-tool-policy.js';
import {dceAcceptanceTools} from '../src/mcp-device-tools.js';
import {dceDiscoveryResponse,prepareModernMcp} from '../src/dce-mcp-discovery.js';
import {newNetworkIdentity} from '../src/network-identity.js';
import {newDceOwnerSigningKeys} from '../src/dce-journal-approval.js';
import {signWorkspaceGrant,verifyWorkspaceGrant} from '../src/dce-workspace-grant.js';

const rpc=(name,args={},id=1)=>({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}});
const result=(id,structuredContent)=>({jsonrpc:'2.0',id,result:{content:[],structuredContent}});
test('tool grant extends fixture capability only with existing owner signature and native root consent',async t=>{
  const temp=await realpath(await mkdtemp(path.join(os.tmpdir(),'dce-workspace-grant-')));
  t.after(()=>rm(temp,{recursive:true,force:true}));
  const root=path.join(temp,'allowed'),outside=path.join(temp,'outside');await mkdir(root);await mkdir(outside);
  const net=newNetworkIdentity(),identity={networkId:net.networkId,ownerId:net.ownerId,nodeId:net.coreNodeId},owner=newDceOwnerSigningKeys();
  const now=1000000,issuer='https://fixture.example.test';
  const payload={version:1,profile:DCE_WORKSPACE_PROFILE,...identity,issuer,roots:[root],expiresAt:now+60000};
  const grant=signWorkspaceGrant(payload,owner.privateKey);
  const options={grant,identity,issuer,ownerPublicKey:owner.publicKey,localRoots:[root],clock:()=>now};
  assert.deepEqual(await verifyWorkspaceGrant(options),{roots:[root],expiresAt:payload.expiresAt});
  await assert.rejects(verifyWorkspaceGrant({...options,grant:{...grant,payload:{...payload,roots:[outside]}}}));
  await assert.rejects(verifyWorkspaceGrant({...options,ownerPublicKey:newDceOwnerSigningKeys().publicKey}));
  await assert.rejects(verifyWorkspaceGrant({...options,localRoots:[outside]}));
  await assert.rejects(verifyWorkspaceGrant({...options,clock:()=>payload.expiresAt}));
  await assert.rejects(verifyWorkspaceGrant({...options,issuer:'https://other.example.test'}));
  await assert.rejects(verifyWorkspaceGrant({...options,identity:{...identity,nodeId:newNetworkIdentity().coreNodeId}}));
});
test('workspace catalog matches legacy six names and is opt-in for both MCP versions',async()=>{
  const names=['open_workspace','read','apply_patch','exec_command','write_stdin','show_changes'];
  assert.deepEqual(workspaceLiteTools().map(t=>t.name),names);
  assert.equal(dceAcceptanceTools().length,4);
  assert.equal(dceAcceptanceTools('unknown').length,4);
  const tools=dceAcceptanceTools(DCE_WORKSPACE_PROFILE);
  assert.deepEqual(tools.map(t=>t.name),['codas_dce_status','codas_list_devices',...names]);
  assert.equal(tools.find(t=>t.name==='exec_command').annotations.readOnlyHint,false);
  const req={jsonrpc:'2.0',id:1,method:'tools/list',params:{}};
  assert.equal((await dceDiscoveryResponse(req).json()).result.tools.length,4);
  assert.equal((await dceDiscoveryResponse(req,DCE_WORKSPACE_PROFILE).json()).result.tools.length,8);
  const meta={'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{}};
  const modern={...req,params:{_meta:meta}};
  const headers=new Headers({'mcp-protocol-version':'2026-07-28','mcp-method':'tools/list'});
  assert.equal((await prepareModernMcp(modern,headers).response.json()).result.tools.length,4);
  assert.equal((await prepareModernMcp(modern,headers,DCE_WORKSPACE_PROFILE).response.json()).result.tools.length,8);
  const init={...req,method:'initialize',params:{protocolVersion:'2025-11-25'}};
  const guidance=(await dceDiscoveryResponse(init,DCE_WORKSPACE_PROFILE).json()).result.instructions;
  assert.match(guidance,/Reuse the workspace_id/);
  assert.match(guidance,/independent read-only/);
  assert.match(guidance,/Prefer read for (?:one|a single) file/);
  assert.match(guidance,/offset and limit/);
  assert.match(guidance,/never retry a denied read via (?:the )?shell/i);
  const readTool=tools.find(t=>t.name==='read');
  assert.match(readTool.description,/offset and limit/);
  assert.deepEqual(readTool.annotations,{readOnlyHint:true,destructiveHint:false,idempotentHint:true});
  assert.deepEqual(tools.find(t=>t.name==='exec_command').annotations,
    {readOnlyHint:false,destructiveHint:true,idempotentHint:false});
  assert.match(tools.find(t=>t.name==='exec_command').description,/Prefer read for one file/);
  for(const result of [
    (await dceDiscoveryResponse(req,DCE_WORKSPACE_PROFILE).json()).result,
    (await prepareModernMcp(modern,headers,DCE_WORKSPACE_PROFILE).response.json()).result
  ]) assert.deepEqual(result.tools.find(t=>t.name==='read'),readTool);

  assert.doesNotMatch((await dceDiscoveryResponse(init).json()).result.instructions,/exec_command/);
  headers.set('mcp-method','server/discover');
  const discover={...modern,method:'server/discover'};
  assert.equal((await prepareModernMcp(discover,headers,DCE_WORKSPACE_PROFILE).response.json()).result.instructions,guidance);
  assert.match(tools.find(t=>t.name==='exec_command').description,/independent read-only/);
  const call=rpc('exec_command',{workspace_id:'w',cmd:'hostname'});
  call.params._meta=meta;
  headers.set('mcp-method','tools/call');headers.set('mcp-name','exec_command');
  assert.equal(prepareModernMcp(call,headers).response.status,400);
  assert.equal(prepareModernMcp(call,headers,DCE_WORKSPACE_PROFILE).legacy.params.name,'exec_command');
  assert.equal(parseWorkspaceLiteCall(rpc('unknown',{})),null);
  assert.equal(parseWorkspaceLiteCall(rpc('exec_command',{workspace_id:'w',cmd:'',yield_time_ms:99999})),null);
  assert.equal(parseWorkspaceLiteCall(rpc('read',{workspace_id:'w',path:'x',unexpected:true})),null);
});

test('native session, real roots, workspace and command session ownership fence all six tools',async t=>{
  const temp=await realpath(await mkdtemp(path.join(os.tmpdir(),'dce-tool-policy-')));
  t.after(()=>rm(temp,{recursive:true,force:true}));
  const root=path.join(temp,'allowed'),nested=path.join(root,'project'),outside=path.join(temp,'outside'),worktree=path.join(temp,'managed-worktree');
  for(const p of [root,nested,outside,worktree])await mkdir(p);
  let consent=true,native=true;
  const opts={profile:DCE_WORKSPACE_PROFILE,nodeId:'local',roots:[root],active:()=>consent,authorizeNative:async()=>native};
  await assert.rejects(createDceWorkspaceToolPolicy({...opts,profile:undefined}),/Explicit native/);
  const p=await createDceWorkspaceToolPolicy(opts);
  const open=rpc('open_workspace',{path:nested,device_id:'local'});
  assert.equal(await p.authorize(open),true);
  assert.equal(await p.authorize(rpc('open_workspace',{path:outside})),false);
  assert.equal(await p.authorize(rpc('open_workspace',{path:nested,device_id:'remote'})),false);
  assert.equal(await p.authorize(rpc('read',{workspace_id:'arbitrary',path:'x'})),false);
  if(process.platform!=='win32'){
    const link=path.join(root,'outside-link');await symlink(outside,link);
    assert.equal(await p.authorize(rpc('open_workspace',{path:link})),false);
  }
  await assert.rejects(p.observe(open,result(1,{workspace_id:'w',root:outside,mode:'checkout'})),/Unverified workspace/);
  await p.observe(open,result(1,{workspace_id:'w',root:nested,mode:'checkout'}));
  assert.equal(await p.authorize(rpc('read',{workspace_id:'w',path:'src/main.js',offset:1,limit:20})),true);
  for(const file of ['../secret','..\\secret',outside,'C:\\secret','C:secret'])assert.equal(await p.authorize(rpc('read',{workspace_id:'w',path:file})),false);
  const patch=rpc('apply_patch',{workspace_id:'w',patch:'*** Begin Patch\n*** End Patch'});
  assert.equal(await p.authorize(patch),true);
  assert.equal(await p.authorize(rpc('show_changes',{workspace_id:'w'})),true);
  const cmd=rpc('exec_command',{workspace_id:'w',cmd:'hostname',yield_time_ms:1000});
  assert.equal(await p.authorize(cmd),true);
  assert.equal(await p.authorize(rpc('exec_command',{workspace_id:'w',cmd:'hostname',working_directory:'../outside'})),false);
  const poll=rpc('write_stdin',{workspace_id:'w',session_id:7,chars:''});
  assert.equal(await p.authorize(poll),false);
  await p.observe(cmd,result(1,{running:true,session_id:7}));
  assert.equal(await p.authorize(poll),true);
  const openWorktree=rpc('open_workspace',{path:nested,mode:'worktree',base_ref:'HEAD'},2);
  assert.equal(await p.authorize(openWorktree),true);
  await assert.rejects(p.observe(openWorktree,result(2,{workspace_id:'other',root:worktree,source_root:outside,mode:'worktree'})),/Unverified workspace/);
  await p.observe(openWorktree,result(2,{workspace_id:'other',root:worktree,source_root:nested,mode:'worktree'}));
  assert.equal(await p.authorize(rpc('read',{workspace_id:'other',path:'src/main.js'})),true);
  assert.equal(await p.authorize(rpc('write_stdin',{workspace_id:'other',session_id:7,chars:''})),false);
  await p.observe(poll,result(1,{running:false,exit_code:0}));
  assert.equal(await p.authorize(poll),false);
  native=false;assert.equal(await p.authorize(patch),false);
  native=true;consent=false;assert.equal(await p.authorize(cmd),false);
});


test('live Owner decision must still authorize each bound call; replacement directories lose their grant',async t=>{
  const temp=await realpath(await mkdtemp(path.join(os.tmpdir(),'codas-owner-live-')));
  t.after(()=>rm(temp,{recursive:true,force:true}));
  const root=path.join(temp,'approved'),nested=path.join(root,'project');
  await mkdir(root);await mkdir(nested);
  let current=true,checks=0;
  const policy=await createDceWorkspaceToolPolicy({profile:DCE_WORKSPACE_PROFILE,nodeId:'local',roots:[root],active:()=>true,authorizeNative:async()=>true,authorizeCurrent:async()=>{checks++;if(current==='offline')throw Error('unavailable');return current;}});
  const open=rpc('open_workspace',{path:nested});
  assert.equal(await policy.authorize(open),true);
  await policy.observe(open,result(1,{workspace_id:'w',root:nested}));
  const cmd=rpc('exec_command',{workspace_id:'w',cmd:'echo fixture'});
  assert.equal(await policy.authorize(cmd),true);
  current=false;assert.equal(await policy.authorize(cmd),false);
  current='offline';assert.equal(await policy.authorize(cmd),false);
  current=true;assert.equal(await policy.authorize(cmd),true);
  assert.equal(checks,5);
  await rename(nested,nested+'-old');await mkdir(nested);
  assert.equal(await policy.authorize(cmd),false);
  await rename(root,root+'-old');await mkdir(root);await mkdir(nested);
  assert.equal(await policy.authorize(open),false);
});
