import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash,randomBytes } from 'node:crypto';
import { mkdtemp,rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { newNetworkIdentity,newNodeId } from '../src/network-identity.js';
import { newDceRecoveryKeyPair } from '../src/dce-recovery-envelope.js';
import { newDceOwnerSigningKeys,approveDceJournalRevision } from '../src/dce-journal-approval.js';
import { applyDceJournalAction } from '../src/dce-journal-transition.js';
import { createDceLocalReplica } from '../src/dce-local-replica.js';
import { openDceObservationFloor } from '../src/dce-observation-floor.js';
import { createDceNodeSupervisor } from '../src/dce-node-supervisor.js';
import { startDceRouterService } from '../src/dce-router-service.js';
import { DeviceRegistry } from '../src/device-registry.js';
import { RoutingPolicy } from '../src/routing-policy.js';
import { WorkspaceBindingStore } from '../src/workspace-bindings.js';

test('real signed journal, autonomous supervisors and Router local dispatch: Mac expiry, WPC takeover, Mac rejoin',{skip:process.platform==='win32'},async t=>{
  const net=newNetworkIdentity(),a=net.coreNodeId,b=newNodeId(),owner=newDceOwnerSigningKeys();
  const keys=Object.fromEntries([a,b].map(id=>[id,newDceRecoveryKeyPair()]));
  const ledger={version:2,networkId:net.networkId,ownerId:net.ownerId,revision:1,nodes:[a,b].map((nodeId,i)=>({nodeId,label:'Fixture '+i,platform:i?'win32':'darwin',credentialHash:createHash('sha256').update(nodeId).digest('base64url'),coreAllowed:true,revoked:false}))};
  const packet=approveDceJournalRevision({ledger,ownerPrivateKey:owner.privateKey,recipientPublicKeys:{[a]:keys[a].publicKey,[b]:keys[b].publicKey}});
  const config={networkId:net.networkId,ownerId:net.ownerId,ownerPublicKey:owner.publicKey,bootstrapNodeId:a,domain:'https://dce.example.test'};
  const hash=x=>createHash('sha256').update(x).digest('hex');
  let state,now=1000000,reachable=true;
  const request=(actor,action,payload={},p)=>{if(!reachable)throw Error('unavailable');const token=randomBytes(32).toString('hex'),r=applyDceJournalAction({state,actor,action,payload,packet:p,config,now,newToken:token,newTokenHash:hash(token),presentedTokenHash:payload.claim?hash(payload.claim.fencingToken):undefined});state=r.state;return r.result;};
  assert.equal(request(a,'bootstrap',{},packet),true);
  const services=[],backends=[],dirs=[],hits=[];
  t.after(async()=>{await Promise.all(services.map(s=>s.stop()));await Promise.all(backends.map(s=>{s.closeAllConnections();return new Promise(r=>s.close(r));}));await Promise.all(dirs.map(d=>rm(d,{recursive:true,force:true})));});
  const local=new Map();
  async function start(id){
    let info=local.get(id);
    if(!info){
      const directory=await mkdtemp(path.join(os.tmpdir(),'codas-router-dce-'));dirs.push(directory);
      const identity={networkId:net.networkId,ownerId:net.ownerId,nodeId:id};
      const floor=await openDceObservationFloor({directory,identity,initialize:true});
      const replica=createDceLocalReplica({directory,identity,ownerPublicKey:owner.publicKey,localPrivateKey:keys[id].privateKey});
      const backend=http.createServer(async(req,res)=>{
        if(req.headers.authorization!=='Bearer fixture-owner'){res.writeHead(401).end();return;}
        let body='';for await(const c of req)body+=c;const m=JSON.parse(body);hits.push(id);
        res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{node:id}}));
      });await new Promise(r=>backend.listen(0,'127.0.0.1',r));backends.push(backend);
      const devices=new DeviceRegistry();devices.register({id,platform:id===a?'darwin':'win32',presence:'static',roots:id===a?['/Fixture']:['C:\\Fixture']});
      const bindings=await new WorkspaceBindingStore().load();
      const runtime={localDeviceId:id,devices,bindings,routing:new RoutingPolicy({devices,bindings})};
      info={identity,floor,replica,backend,runtime};local.set(id,info);
    }
    const supervisor=createDceNodeSupervisor({identity:info.identity,client:{nodeId:id,request:async(...args)=>request(id,...args)},floor:info.floor,replica:info.replica,clock:()=>now,localConsent:()=>true,runtimeReady:()=>true});
    const service=await startDceRouterService({identity:info.identity,supervisor,config:{listenHost:'127.0.0.1',listenPort:0,backendHost:'127.0.0.1',backendPort:info.backend.address().port,backendTimeoutMs:2000},runtime:info.runtime,intervalMs:5000});
    services.push(service);return service;
  }
  const call=async(s)=>{try{const res=await fetch(s.origin+'/mcp',{method:'POST',headers:{authorization:'Bearer fixture-owner','content-type':'application/json',connection:'close'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'ping'})});return res.status===200?(await res.json()).result.node:res.status;}catch{return 'closed';}};
  const mac=await start(a),wpc=await start(b);
  assert.equal(mac.status().epoch,1);assert.equal(await call(mac),a);assert.equal(await call(wpc),503);
  await mac.stop();now+=31000;
  await wpc.tick();assert.equal(wpc.status().epoch,2);assert.equal(await call(wpc),b);
  const returning=await start(a);assert.equal(returning.status().mayServe,false);assert.equal(await call(returning),503);
  assert.equal(await call(wpc),b);assert.deepEqual(hits,[a,b,b]);
  reachable=false;assert.ok([503,'closed'].includes(await call(wpc)));assert.deepEqual(hits,[a,b,b]);
});
