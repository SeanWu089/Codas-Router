import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import tcp from 'node:net';
import { newNetworkIdentity,newNodeId } from '../src/network-identity.js';
import { startDceRouterService } from '../src/dce-router-service.js';
import { DeviceRegistry } from '../src/device-registry.js';
import { RoutingPolicy } from '../src/routing-policy.js';
import { WorkspaceBindingStore } from '../src/workspace-bindings.js';
import { mkdtemp,mkdir,rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash,randomBytes } from 'node:crypto';
import { newDceRecoveryKeyPair } from '../src/dce-recovery-envelope.js';
import { newDceOwnerSigningKeys,approveDceJournalRevision } from '../src/dce-journal-approval.js';
import { applyDceJournalAction } from '../src/dce-journal-transition.js';
import { createDceLocalReplica } from '../src/dce-local-replica.js';
import { openDceObservationFloor } from '../src/dce-observation-floor.js';
import { createDceNodeSupervisor } from '../src/dce-node-supervisor.js';
import { createWindowsPrivateDirectoryAdapter } from '../clients/windows/runtime/network-state-acl.mjs';
import { createBetaExecutionPolicy } from '../scripts/dce-mcp-probe/beta-execution-policy.mjs';

test('opt-in DCE MCP discovery and unique receipts require a fresh elected Core and public authorization',async t=>{
  const net=newNetworkIdentity(),a=net.coreNodeId,b=newNodeId(),issuer='https://fixture.example.test';
  let leader=a,epoch=1,checks=0,oauthChecks=0,denyAtOAuth=null,loseAtOAuth=null;const services=[];
  t.after(async()=>{await Promise.all(services.map(s=>s.stop()));});
  const steps=[];
  const connect=tcp.createConnection;
  t.mock.method(tcp,'createConnection',function(options,...rest){
    if(options?.port===1)steps.push('probe');
    return connect.call(this,options,...rest);
  });
  const access={issuer,async authorize(token){steps.push('auth');oauthChecks++;if(oauthChecks===loseAtOAuth)leader=b;if(token!=='fixture-public'||oauthChecks===denyAtOAuth)throw Object.assign(Error('invalid'),{code:'invalid_token'});},unauthorizedHeaders(){return {'www-authenticate':'Bearer'};}};
  async function start(id,label){
    const supervisor={async step(){return leader===id?{role:'core',mayServe:true,epoch}:{role:'follower',mayServe:false};},async authorizeRequest(){checks++;return leader===id;},stop(){}};
    const devices=new DeviceRegistry();devices.register({id,platform:'win32',presence:'static',roots:['/Fixture']});
    const phone=newNodeId();
    const readDceNetworkView=async()=>{
      steps.push('view');
      await Promise.resolve();
      steps.push('view-ready');
      return {version:1,localId:id,coreId:leader,epoch,pending:false,devices:[{id,name:label,platform:'win32',presence:'online',eligible:true},{id:phone,name:'Phone',platform:'android',presence:'online',eligible:true}]};
    };
    const s=await startDceRouterService({identity:{networkId:net.networkId,nodeId:id},supervisor,runtime:{localDeviceId:id,devices,catalog:{list:()=>[{id,name:label,platform:'win32',kind:'router'}]},readDceNetworkView},acceptance:{label,issuer,transport:'WSS'},config:{listenHost:'127.0.0.1',listenPort:0,backendHost:'127.0.0.1',backendPort:1,backendTimeoutMs:1000,dcePublicAccess:access,dceLocalAccessToken:async()=>{throw Error('discovery must not access backend token');},dceAuthorizePayload:createBetaExecutionPolicy({root:'/Fixture',nodeId:id,active:()=>true})},intervalMs:5000});services.push(s);return s;
  }
  const mac=await start(a,'Mac'),wpc=await start(b,'WPC');
  const call=(s,method,params={},token='fixture-public')=>fetch(s.origin+'/mcp',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json',connection:'close'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
  const statusArgs={name:'codas_dce_status',arguments:{}};
  const list=await call(mac,'tools/list');assert.equal(list.status,200);assert.deepEqual((await list.json()).result.tools.map(x=>x.name),['codas_dce_status','codas_list_devices','open_workspace','read']);
  assert.equal((await call(mac,'tools/call',statusArgs,'bad')).status,401);
  assert.equal((await call(mac,'tools/call',{...statusArgs,arguments:{extra:true}})).status,403);
  const receipt=async(s,label,e)=>{const r=await call(s,'tools/call',statusArgs);assert.equal(r.status,200);const data=(await r.json()).result.structuredContent;assert.equal(data.architecture,'DCE');assert.equal(data.transport,'WSS');assert.equal(data.issuer,issuer);assert.equal(data.core,label);assert.equal(data.epoch,e);assert.match(data.receipt_id,/^[0-9a-f-]{36}$/);return data.receipt_id;};
  const before=checks;const first=await receipt(mac,'Mac',1);assert.equal(checks-before,1,'metadata must use exactly one fresh authority proof');
  const renamedArgs={name:'codas_list_devices',arguments:{}};
  steps.length=0;
  const renamedBefore=checks;
  const renamed=await call(mac,'tools/call',renamedArgs);assert.equal(renamed.status,200);
  const roster=(await renamed.json()).result.structuredContent;
  assert.deepEqual(steps,['auth','view','probe','view-ready','auth']);
  assert.equal(roster.localDeviceId,a);
  assert.equal(roster.networkViewAvailable,true);
  const phone=roster.devices.find(d=>d.platform==='android');
  assert.equal(phone.presence,'online');assert.equal(phone.coreEligible,true);
  assert.equal(phone.executionRouteRegistered,false);assert.deepEqual(phone.authorizedRoots,[]);
  assert.equal(checks-renamedBefore,1);
  assert.equal((await call(mac,'tools/call',{name:'open_workspace',arguments:{path:'/Fixture',device_id:phone.id}})).status,403);
  assert.equal((await call(mac,'tools/call',renamedArgs,'bad')).status,401);
  assert.equal((await call(mac,'tools/call',{...renamedArgs,arguments:{extra:true}})).status,403);
  assert.equal((await call(wpc,'tools/call',renamedArgs)).status,503);
  denyAtOAuth=oauthChecks+2;
  assert.equal((await call(mac,'tools/call',renamedArgs)).status,401,'a revocation during discovery must block the roster');
  denyAtOAuth=oauthChecks+2;assert.equal((await call(mac,'tools/call',statusArgs)).status,401,'retain final OAuth check');denyAtOAuth=null;
  assert.notEqual(await receipt(mac,'Mac',1),first);assert.equal((await call(wpc,'tools/list')).status,503);
  loseAtOAuth=oauthChecks+2;
  const fenced=await call(mac,'tools/call',statusArgs).then(r=>r.status,error=>{assert.equal(error.cause?.code,'UND_ERR_SOCKET');return 'closed';});
  assert.ok([503,'closed'].includes(fenced),'loss after early auth must fail final guard');loseAtOAuth=null;
  leader=b;epoch=2;await mac.tick();await wpc.tick();assert.equal((await call(mac,'tools/call',statusArgs)).status,503);assert.notEqual(await receipt(wpc,'WPC',2),first);
});

test('actual Router MCP dispatch is fenced across Core replacement; backend auth remains enforced',async t=>{
  const net=newNetworkIdentity(),a=net.coreNodeId,b=newNodeId();
  let leader=a,epoch=1,available=true,seen=[];
  const backend=http.createServer(async(req,res)=>{
    if(req.headers.authorization!=='Bearer fixture-owner'){res.writeHead(401).end();return;}
    let body='';for await(const c of req)body+=c;
    const m=JSON.parse(body);seen.push(m);
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{ok:true}}));
  });
  await new Promise(r=>backend.listen(0,'127.0.0.1',r));
  const services=[];
  t.after(async()=>{await Promise.all(services.map(s=>s.stop()));backend.closeAllConnections();await new Promise(r=>backend.close(r));});
  async function start(id){
    const devices=new DeviceRegistry();devices.register({id,platform:'win32',presence:'static',roots:['C:\\Fixture']});
    const bindings=await new WorkspaceBindingStore().load();
    const runtime={localDeviceId:id,devices,bindings,routing:new RoutingPolicy({devices,bindings})};
    const supervisor={async step(){return available&&leader===id?{role:'core',mayServe:true,epoch}:{role:'follower',mayServe:false};},async authorizeRequest(){return available&&leader===id;},stop(){}};
    const service=await startDceRouterService({identity:{networkId:net.networkId,nodeId:id},supervisor,config:{listenHost:'127.0.0.1',listenPort:0,backendHost:'127.0.0.1',backendPort:backend.address().port,backendTimeoutMs:2000},runtime,intervalMs:5000});
    services.push(service);return service;
  }
  const mac=await start(a),wpc=await start(b);
  const call=async(s,token='fixture-owner',body=JSON.stringify({jsonrpc:'2.0',id:1,method:'ping'}))=>{
    try{return (await fetch(s.origin+'/mcp',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json',connection:'close'},body})).status;}catch{return 'closed';}
  };
  assert.equal(await call(mac),200);assert.equal(await call(wpc),503);assert.equal(seen.length,1);
  assert.equal(await call(mac,'invalid'),401);assert.equal(await call(mac,'fixture-owner','not-json'),400);
  assert.equal(seen.length,1);
  leader=b;epoch=2;
  assert.ok([503,'closed'].includes(await call(mac)));
  await wpc.tick();assert.equal(await call(wpc),200);assert.equal(seen.length,2);
  await mac.tick();assert.equal(mac.status().mayServe,false);
  assert.equal((await fetch(wpc.origin+'/_codassol/agent/enroll',{method:'POST',body:'{}'})).status,403);
  available=false;assert.ok([503,'closed'].includes(await call(wpc)));assert.equal(seen.length,2);
});

test('signed journal and actual supervisors elect the Router that serves MCP; former Core rejoin cannot preempt',{timeout:180000},async t=>{
  const root=await mkdtemp(path.join(process.platform==='win32'?process.cwd():os.tmpdir(),'dce-router-'));
  const net=newNetworkIdentity(),a=net.coreNodeId,b=newNodeId(),owner=newDceOwnerSigningKeys();
  const keys=Object.fromEntries([a,b].map(id=>[id,newDceRecoveryKeyPair()]));
  const hash=(s,encoding='hex')=>createHash('sha256').update(s).digest(encoding);
  const ledger={version:2,networkId:net.networkId,ownerId:net.ownerId,revision:1,nodes:[a,b].map((nodeId,i)=>({nodeId,label:'Fixture '+i,platform:i?'win32':'darwin',credentialHash:hash(randomBytes(32),'base64url'),coreAllowed:true,revoked:false}))};
  const packet=approveDceJournalRevision({ledger,ownerPrivateKey:owner.privateKey,recipientPublicKeys:Object.fromEntries([a,b].map(id=>[id,keys[id].publicKey]))});
  const config={networkId:net.networkId,ownerId:net.ownerId,ownerPublicKey:owner.publicKey,bootstrapNodeId:a,domain:'https://dce.example.test'};
  let state,now=1000000,available=true;
  const request=(actor,action,payload={},p)=>{if(!available)throw Error('Witness offline');const token=randomBytes(32).toString('hex');const r=applyDceJournalAction({state,actor,action,payload,packet:p,config,now,newToken:token,newTokenHash:hash(token),presentedTokenHash:payload.claim?hash(payload.claim.fencingToken):undefined});state=r.state;return r.result;};
  assert.equal(request(a,'bootstrap',{},packet),true);
  const services=[],backends=[],seen=[];
  t.after(async()=>{await Promise.allSettled(services.map(s=>s.stop()));for(const backend of backends){backend.closeAllConnections();await new Promise(r=>backend.close(r));}await rm(root,{recursive:true,force:true});});
  async function makeNode(id){
    const base=path.join(root,id);await mkdir(base,{mode:0o700});let directory=base,verifyPrivateDirectory;
    if(process.platform==='win32'){directory=path.join(base,'CodasWindowsNetworkPreview','network-v2');verifyPrivateDirectory=createWindowsPrivateDirectoryAdapter({environment:{...process.env,LOCALAPPDATA:base},appFolder:'CodasWindowsNetworkPreview',batchRead:true});await verifyPrivateDirectory(directory,{create:true});}
    const identity={networkId:net.networkId,ownerId:net.ownerId,nodeId:id};
    const options={directory,identity,verifyPrivateDirectory};
    const floor=await openDceObservationFloor({...options,initialize:true});
    const replica=createDceLocalReplica({...options,ownerPublicKey:owner.publicKey,localPrivateKey:keys[id].privateKey});
    const backend=http.createServer(async(req,res)=>{if(req.headers.authorization!=='Bearer fixture-owner'){res.writeHead(401).end();return;}let body='';for await(const c of req)body+=c;seen.push(id);res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:JSON.parse(body).id,result:{node:id}}));});
    await new Promise(r=>backend.listen(0,'127.0.0.1',r));backends.push(backend);
    const devices=new DeviceRegistry();devices.register({id,platform:'win32',presence:'static',roots:['C:\\Fixture']});
    const bindings=await new WorkspaceBindingStore().load();
    const runtime={localDeviceId:id,devices,bindings,routing:new RoutingPolicy({devices,bindings})};
    return async()=>{const supervisor=createDceNodeSupervisor({identity,client:{nodeId:id,request:async(...args)=>request(id,...args)},floor,replica,clock:()=>now,localConsent:()=>true,runtimeReady:()=>true});const s=await startDceRouterService({identity,supervisor,config:{listenHost:'127.0.0.1',listenPort:0,backendHost:'127.0.0.1',backendPort:backend.address().port,backendTimeoutMs:2000},runtime,intervalMs:5000});services.push(s);return s;};
  }
  const startMac=await makeNode(a),startWpc=await makeNode(b);
  const mac=await startMac(),wpc=await startWpc();
  const call=async s=>{try{return (await fetch(s.origin+'/mcp',{method:'POST',headers:{authorization:'Bearer fixture-owner','content-type':'application/json',connection:'close'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'ping'})})).status;}catch{return 'closed';}};
  assert.equal(mac.status().epoch,1);assert.equal(wpc.status().mayServe,false);
  assert.equal(await call(mac),200);assert.equal(await call(wpc),503);
  const route={nodeId:a,epoch:1,revision:packet.manifest.revision,digest:packet.manifest.digest};
  const routed=async(s,r,options={})=>s.dispatchRouted({route:r,deadline:Date.now()+5000,headers:{authorization:'Bearer fixture-owner','content-type':'application/json',connection:'close'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'ping'}),...options});
  assert.equal((await routed(mac,route)).status,200);
  for(const bad of [{...route,epoch:2},{...route,revision:2},{...route,digest:'A'.repeat(43)},{...route,nodeId:b}])assert.equal((await routed(mac,bad)).status,503);
  assert.equal(mac.status().mayServe,true);
  const aborted=new AbortController();aborted.abort();assert.equal((await routed(mac,route,{signal:aborted.signal})).status,503);
  assert.equal((await routed(mac,route,{deadline:Date.now()-1})).status,503);
  let savedTicket;assert.equal((await routed(mac,route,{fetchFn:async(url,options)=>{savedTicket=options.headers.get('x-codas-local-route-ticket');return fetch(url,options);}})).status,200);
  const forged=await fetch(mac.origin+'/mcp',{method:'POST',headers:{authorization:'Bearer fixture-owner','content-type':'application/json','x-codas-local-route-ticket':savedTicket},body:'{"jsonrpc":"2.0","id":1,"method":"ping"}'});assert.equal(forged.status,403);
  await mac.stop();now+=31000;
  await wpc.tick();assert.equal(wpc.status().epoch,2);assert.equal(await call(wpc),200);
  const returned=await startMac();assert.equal(returned.status().mayServe,false);assert.equal(await call(returned),503);assert.equal(await call(wpc),200);
  assert.deepEqual(seen,[a,a,a,b,b]);available=false;assert.ok([503,'closed'].includes(await call(wpc)));assert.deepEqual(seen,[a,a,a,b,b]);
});
