// Disposable Windows CI only. Exercise the actual bundled DevSpace Lite
// through the real fenced DCE Router, with synthetic public identity and
// local owner consent. This is not a public-network acceptance test.
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';
import {mkdtemp,mkdir,realpath,rm,readFile,writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {collectCommandResult} from './command-poll.mjs';
assert.equal(process.platform,'win32');
assert.equal(process.env.GITHUB_ACTIONS,'true','CI_ONLY');
const runtime=await realpath(process.argv[2]);
const load=p=>import(pathToFileURL(path.join(runtime,p)).href);
const {startManagedBackend,BACKEND_URL,BACKEND_PORT}=await load('managed-backend.mjs');
const {DevSpaceLocalOAuth}=await load('core/src/devspace-local-auth.js');
const {newNetworkIdentity}=await load('network-router/src/network-identity.js');
const {startDceRouterService}=await load('network-router/src/dce-router-service.js');
const {DeviceRegistry}=await load('network-router/src/device-registry.js');
const {RoutingPolicy}=await load('network-router/src/routing-policy.js');
const {WorkspaceBindingStore}=await load('network-router/src/workspace-bindings.js');
const {createDceWorkspaceToolPolicy}=await load('network-router/src/dce-workspace-tool-policy.js');
const {DCE_WORKSPACE_PROFILE}=await load('network-router/src/dce-workspace-tools.js');
const {parseMcpResponseBody}=await load('network-router/src/mcp-routing.js');
const {classifyJob,authorizeSessionTool}=await load('desktop-policy.mjs');
const temp=await realpath(await mkdtemp(path.join(os.tmpdir(),'codas-dce-lite-ci-')));
const root=path.join(temp,'workspace'),outside=path.join(temp,'outside');
let backend,router,consent=true,leader=true;
try{
  await mkdir(root);await mkdir(outside);await writeFile(path.join(root,'fixture.txt'),'original\n');
  execFileSync('git',['init','-q',root],{stdio:'ignore'});
  execFileSync('git',['-C',root,'add','fixture.txt'],{stdio:'ignore'});
  execFileSync('git',['-C',root,'-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','fixture'],{stdio:'ignore'});
  backend=await startManagedBackend({stateDir:path.join(temp,'state'),root,runtime});
  await backend.check();
  const auth=new DevSpaceLocalOAuth({baseUrl:BACKEND_URL,ownerTokenPath:backend.authFile});
  const net=newNetworkIdentity(),nodeId=net.coreNodeId,identity={networkId:net.networkId,nodeId},issuer='https://fixture.example.test';
  const policy=await createDceWorkspaceToolPolicy({profile:DCE_WORKSPACE_PROFILE,nodeId,roots:[root],active:()=>consent,authorizeNative:async payload=>{
    const job={expiresAt:Date.now()+15000,payload:{type:'devspace-http',request:{method:'POST',path:'/mcp',bodyBase64:Buffer.from(JSON.stringify(payload)).toString('base64')}}};
    return authorizeSessionTool({mode:'session-v1',kind:classifyJob(job),job,getState:()=>({enabled:consent,connected:consent}),verifyBackend:()=>backend.check()});
  }});
  const devices=new DeviceRegistry();devices.register({id:nodeId,label:'Fixture',platform:'win32',presence:'static',roots:[root]});
  const bindings=await new WorkspaceBindingStore().load(),routing=new RoutingPolicy({devices,bindings});
  const publicAccess={issuer,async authorize(token){if(token!=='fixture-public')throw Object.assign(Error('Invalid token'),{code:'invalid_token'});},unauthorizedHeaders(){return {'www-authenticate':'Bearer'};}};
  const supervisor={async step(){return leader?{role:'core',mayServe:true,epoch:1}:{role:'follower',mayServe:false};},async authorizeRequest(){return leader;},stop(){}};
  router=await startDceRouterService({identity,supervisor,runtime:{localDeviceId:nodeId,devices,bindings,routing,catalog:{list:()=>[{id:nodeId,name:'Fixture',platform:'win32',kind:'router'}]}},intervalMs:5000,acceptance:{label:'Fixture',issuer,transport:'WSS'},config:{
    listenHost:'127.0.0.1',listenPort:0,backendHost:'127.0.0.1',backendPort:BACKEND_PORT,backendTimeoutMs:20000,
    dcePublicAccess:publicAccess,dceLocalAccessToken:()=>auth.accessToken(),dceWorkspaceToolProfile:DCE_WORKSPACE_PROFILE,
    dceAuthorizePayload:p=>p.method==='tools/list'?true:policy.authorize(p),dceObserveWorkspaceResult:policy.observe
  }});
  let id=0;
  async function request(name,args,{token='fixture-public',status=200}={}){
    const payload={jsonrpc:'2.0',id:++id,method:'tools/call',params:{name,arguments:args}};
    const r=await fetch(router.origin+'/mcp',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json, text/event-stream',connection:'close'},body:JSON.stringify(payload),signal:AbortSignal.timeout(30000)});
    assert.equal(r.status,status,name);
    if(status!==200)return;
    const parsed=parseMcpResponseBody(r.headers.get('content-type'),await r.text()),m=(Array.isArray(parsed)?parsed:[parsed]).find(x=>x?.id===payload.id);
    assert.ok(m?.result&&!m.error&&!m.result.isError,name+' failed');
    return m.result.structuredContent;
  }
  await request('open_workspace',{path:outside},{status:403});
  await request('open_workspace',{path:root},{token:'bad',status:401});
  const opened=await request('open_workspace',{path:root,device_id:nodeId});
  const workspace_id=opened.workspace_id;assert.equal(typeof workspace_id,'string');
  assert.match((await request('read',{workspace_id,path:'fixture.txt'})).result,/original/);
  await request('apply_patch',{workspace_id,patch:'*** Begin Patch\n*** Update File: fixture.txt\n@@\n-original\n+edited\n*** End Patch\n'});
  assert.equal((await readFile(path.join(root,'fixture.txt'),'utf8')).trim(),'edited');
  const powershell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const initial=await request('exec_command',{workspace_id,cmd:`"${powershell}" -NoProfile -NonInteractive -Command "Start-Sleep -Milliseconds 1200; Write-Output 'dce-lite-ok'"`,yield_time_ms:0,max_output_tokens:512});
  const command=await collectCommandResult(initial,session_id=>request('write_stdin',{workspace_id,session_id,chars:'',yield_time_ms:1000,max_output_tokens:512}),{requirePoll:true});
  assert.match(command.result,/dce-lite-ok/);
  const changes=await request('show_changes',{workspace_id});assert.ok(changes&&typeof changes==='object');
  consent=false;await request('exec_command',{workspace_id,cmd:'hostname'},{status:403});
  console.log(JSON.stringify({passed:true,realDevSpaceLite:true,realFencedRouter:true,allSixTools:true,scopeRefusal:true,consentRefusal:true,productionCloudflare:false,physicalNode:false}));
}finally{await router?.stop();await backend?.close();await rm(temp,{recursive:true,force:true});}
