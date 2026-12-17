import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,mkdir,realpath,readFile,writeFile,rm} from 'node:fs/promises';
import {newNetworkIdentity} from '../src/network-identity.js';
import {startDceRouterService} from '../src/dce-router-service.js';
import {DeviceRegistry} from '../src/device-registry.js';
import {RoutingPolicy} from '../src/routing-policy.js';
import {WorkspaceBindingStore} from '../src/workspace-bindings.js';
import {DCE_WORKSPACE_PROFILE} from '../src/dce-workspace-tools.js';
import {createDceWorkspaceToolPolicy} from '../src/dce-workspace-tool-policy.js';

test('real fenced Router dispatches all six workspace tools to one local backend and rejects stale authority',async t=>{
  const temp=await realpath(await mkdtemp(path.join(os.tmpdir(),'dce-tools-router-')));
  const root=path.join(temp,'workspace'),outside=path.join(temp,'outside');
  await mkdir(root);await mkdir(outside);
  const file=path.join(root,'marker.txt');await writeFile(file,'original');
  let leader=true,consent=true,requests=0,service,backend;
  t.after(async()=>{await service?.stop();backend?.closeAllConnections();if(backend)await new Promise(r=>backend.close(r));await rm(temp,{recursive:true,force:true});});
  const net=newNetworkIdentity(),nodeId=net.coreNodeId,identity={networkId:net.networkId,nodeId},issuer='https://fixture.example.test';
  const policy=await createDceWorkspaceToolPolicy({profile:DCE_WORKSPACE_PROFILE,nodeId,roots:[root],active:()=>consent,authorizeNative:async()=>consent});
  const devices=new DeviceRegistry();devices.register({id:nodeId,platform:process.platform,presence:'static',roots:[root]});
  const bindings=await new WorkspaceBindingStore().load();
  const runtime={localDeviceId:nodeId,devices,bindings,routing:new RoutingPolicy({devices,bindings}),catalog:{list:()=>[{id:nodeId,name:'Fixture',platform:process.platform,kind:'router'}]}};
  // Synthetic backend only; native DevSpace acceptance is a separate gate.
  backend=http.createServer(async(req,res)=>{
    if(req.headers.authorization!=='Bearer local-devspace'){res.writeHead(401).end();return;}
    let body='';for await(const chunk of req)body+=chunk;
    const p=JSON.parse(body),{name,arguments:args}=p.params;
    requests++;let data;
    switch(name){
      case 'open_workspace':assert.equal(args.path,root);assert.equal(args.device_id,undefined);data={workspace_id:'workspace-fixture',root,mode:'checkout'};break;
      case 'read':data={result:await readFile(file,'utf8')};break;
      case 'apply_patch':await writeFile(file,'edited');data={files:[{path:'marker.txt'}]};break;
      case 'exec_command':data={running:true,session_id:7};break;
      case 'write_stdin':assert.equal(args.columns,119);assert.equal(args.rows,37);data={running:false,exit_code:0,result:'fixture-command'};break;
      case 'show_changes':data={result:'edited marker.txt'};break;
      default:throw Error('unexpected tool');
    }
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:p.id,result:{content:[],structuredContent:data}}));
  });
  await new Promise(r=>backend.listen(0,'127.0.0.1',r));
  let rendezvous,release,oauthCalls=0;
  const supervisor={async step(){return leader?{role:'core',mayServe:true,epoch:1}:{role:'follower',mayServe:false};},async authorizeRequest(){if(rendezvous)await rendezvous;return leader;},stop(){}};
  const access={issuer,async authorize(token){oauthCalls++;release?.();if(token!=='public-fixture')throw Object.assign(Error('invalid'),{code:'invalid_token'});},unauthorizedHeaders(){return {'www-authenticate':'Bearer'};}};
  service=await startDceRouterService({identity,supervisor,runtime,intervalMs:5000,acceptance:{label:'Fixture',issuer,transport:'WSS'},config:{
    listenHost:'127.0.0.1',listenPort:0,backendHost:'127.0.0.1',backendPort:backend.address().port,backendTimeoutMs:5000,
    dcePublicAccess:access,dceLocalAccessToken:async()=>'local-devspace',dceWorkspaceToolProfile:DCE_WORKSPACE_PROFILE,
    dceAuthorizePayload:p=>p.method==='tools/list'?true:policy.authorize(p),dceObserveWorkspaceResult:policy.observe
  }});
  let next=0;
  const rpc=async(method,params,token='public-fixture')=>fetch(service.origin+'/mcp',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json',connection:'close'},body:JSON.stringify({jsonrpc:'2.0',id:++next,method,params})});
  const tool=(name,args,token)=>rpc('tools/call',{name,arguments:args},token);
  const success=async response=>{const r=await response;assert.equal(r.status,200);return (await r.json()).result.structuredContent;};
  assert.equal((await (await rpc('tools/list',{})).json()).result.tools.length,8);
  // A queued guard must not serialize independent public verification.
  rendezvous=new Promise(resolve=>{release=resolve;});
  const fallback=setTimeout(()=>release('serial'),1500);
  try {
    assert.equal((await tool('open_workspace',{path:root},'bad')).status,401);
    assert.equal(await rendezvous,undefined);
    assert.equal(requests,0);
  } finally {
    clearTimeout(fallback);
    rendezvous=release=undefined;
  }
  const remote={path:root,device_id:newNetworkIdentity().coreNodeId};
  assert.equal((await tool('open_workspace',remote,'bad')).status,401);
  const unavailable=await tool('open_workspace',remote);
  assert.equal(unavailable.status,503);
  assert.equal((await unavailable.json()).error,'dce_remote_unavailable');
  const denied=await tool('open_workspace',{path:outside,device_id:nodeId});
  assert.equal(denied.status,403);
  assert.equal((await denied.json()).error,'dce_local_scope_denied');
  assert.equal((await tool('open_workspace',{path:outside})).status,403);
  assert.equal(requests,0);
  assert.equal((await tool('exec_command',{workspace_id:'unbound',cmd:'hostname'})).status,403);
  const opened=await success(tool('open_workspace',{path:root,device_id:nodeId}));
  const wid=opened.workspace_id;
  oauthCalls=0;
  assert.equal((await success(tool('read',{workspace_id:wid,path:'marker.txt'}))).result,'original');
  assert.equal(oauthCalls,2);
  await success(tool('apply_patch',{workspace_id:wid,patch:'*** Begin Patch\n*** End Patch'}));
  assert.equal(await readFile(file,'utf8'),'edited');
  const cmd=await success(tool('exec_command',{workspace_id:wid,cmd:'hostname'}));
  for(const invalid of [{columns:0},{rows:1001},{columns:1.5},{rows:'80'}]){
    assert.equal((await tool('write_stdin',{workspace_id:wid,session_id:cmd.session_id,...invalid})).status,403);
  }
  assert.equal((await success(tool('write_stdin',{workspace_id:wid,session_id:cmd.session_id,chars:'',columns:119,rows:37}))).result,'fixture-command');
  assert.equal((await success(tool('show_changes',{workspace_id:wid}))).result,'edited marker.txt');
  assert.equal(requests,6);
  assert.equal((await tool('write_stdin',{workspace_id:wid,session_id:7,chars:''})).status,403);
  consent=false;assert.equal((await tool('exec_command',{workspace_id:wid,cmd:'hostname'})).status,403);
  consent=true;leader=false;
  assert.ok([503,'closed'].includes(await tool('exec_command',{workspace_id:wid,cmd:'hostname'}).then(r=>r.status,()=> 'closed')));
  assert.equal(requests,6);
});
