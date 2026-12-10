import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash,randomBytes,generateKeyPairSync,sign } from 'node:crypto';
import { mkdtemp,rm,readFile,writeFile,appendFile } from 'node:fs/promises';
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
import { createPublicMcpAccess } from '../src/dce-public-mcp-access.js';
import { createDceMcpIngress,selectDceMcpIngress } from '../src/dce-mcp-ingress.js';
import { createWindowsPrivateDirectoryAdapter } from '../clients/windows/runtime/network-state-acl.mjs';

async function runTakeover(t, sharedIssuer=false) {
  const net=newNetworkIdentity(),a=net.coreNodeId,b=newNodeId(),owner=newDceOwnerSigningKeys();
  const keys=Object.fromEntries([a,b].map(id=>[id,newDceRecoveryKeyPair()]));
  const ledger={version:2,networkId:net.networkId,ownerId:net.ownerId,revision:1,nodes:[a,b].map((nodeId,i)=>({nodeId,label:'Fixture '+i,platform:i?'win32':'darwin',credentialHash:createHash('sha256').update(nodeId).digest('base64url'),coreAllowed:true,revoked:false}))};
  const packet=approveDceJournalRevision({ledger,ownerPrivateKey:owner.privateKey,recipientPublicKeys:{[a]:keys[a].publicKey,[b]:keys[b].publicKey}});
  const config={networkId:net.networkId,ownerId:net.ownerId,ownerPublicKey:owner.publicKey,bootstrapNodeId:a,domain:'https://dce.example.test'};
  const hash=x=>createHash('sha256').update(x).digest('hex');
  let state,now=1000000,reachable=true;
  const publicOrigin=config.domain,origins={[a]:'https://mac.example.test',[b]:'https://wpc.example.test'};
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const kid='fixture-key-1',sub='fixture-owner-subject',jti='fixture-token-identifier-001';
  const encode=v=>Buffer.from(JSON.stringify(v)).toString('base64url');
  const issue=(claims={})=>{
    const message=encode({alg:'EdDSA',typ:'at+jwt',kid})+'.'+encode({iss:publicOrigin,aud:publicOrigin+'/mcp',sub,jti,iat:1000,nbf:1000,exp:2800,scope:'mcp:invoke',...claims});
    return message+'.'+sign(null,Buffer.from(message),privateKey).toString('base64url');
  };
  const publicToken=issue(),revoked=new Set();
  let consent=true,revocationsUpdatedAt=now,localGrantBlocked=false,revokeDuringExchange=false;
  const localToken=id=>'fixture-local-'+id;
  const request=(actor,action,payload={},p)=>{if(!reachable)throw Error('unavailable');const token=randomBytes(32).toString('hex'),r=applyDceJournalAction({state,actor,action,payload,packet:p,config,now,newToken:token,newTokenHash:hash(token),presentedTokenHash:payload.claim?hash(payload.claim.fencingToken):undefined});state=r.state;return r.result;};
  assert.equal(request(a,'bootstrap',{},packet),true);
  const services=[],backends=[],dirs=[],hits=[],toolHits=[],mutationHits=[];
  t.after(async()=>{await Promise.all(services.map(s=>s.stop()));await Promise.all(backends.map(s=>{s.closeAllConnections();return new Promise(r=>s.close(r));}));await Promise.all(dirs.map(d=>rm(d,{recursive:true,force:true})));});
  const local=new Map();
  async function start(id){
    let info=local.get(id);
    if(!info){
      const base=await mkdtemp(path.join(process.platform==='win32'?process.cwd():os.tmpdir(),'codas-router-dce-'));dirs.push(base);
      let directory=base,verifyPrivateDirectory;
      if(process.platform==='win32'){
        directory=path.join(base,'CodasWindowsNetworkPreview','network-v2');
        verifyPrivateDirectory=createWindowsPrivateDirectoryAdapter({environment:{...process.env,LOCALAPPDATA:base},appFolder:'CodasWindowsNetworkPreview',batchRead:true});
        await verifyPrivateDirectory(directory,{create:true});
      }
      const identity={networkId:net.networkId,ownerId:net.ownerId,nodeId:id};
      const floor=await openDceObservationFloor({directory,identity,verifyPrivateDirectory,initialize:true});
      const replica=createDceLocalReplica({directory,identity,verifyPrivateDirectory,ownerPublicKey:owner.publicKey,localPrivateKey:keys[id].privateKey});
      const root=id===a?'/Fixture':'C:\\Fixture',workspaceId='fixture-'+id,fixture=path.join(base,'marker.txt');
      await writeFile(fixture,'marker:'+id,{flag:'wx',mode:0o600});
      const backend=http.createServer(async(req,res)=>{
        if(req.headers.authorization!=='Bearer '+(sharedIssuer?localToken(id):'fixture-owner')||localGrantBlocked){res.writeHead(401,{'www-authenticate':'Bearer local-only'}).end();return;}
        let body='';for await(const c of req)body+=c;const m=JSON.parse(body);
        if(m.method==='tools/call'){
          const args=m.params?.arguments??{},name=m.params?.name;let result;
          if(name==='open_workspace'&&args.path===root)result={structuredContent:{workspace_id:workspaceId,root,mode:'checkout'}};
          else if(name==='read'&&args.workspace_id===workspaceId&&args.path==='marker.txt')result={content:[{type:'text',text:await readFile(fixture,'utf8')}]};
          else if(name==='apply_patch'&&args.workspace_id===workspaceId&&args.patch==='fixture:append-once'){
            await appendFile(fixture,'\nmutation');mutationHits.push(id);
            result={content:[{type:'text',text:'fixture mutation committed'}]};
          }
          else{res.writeHead(403).end();return;}
          toolHits.push([id,name]);res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));return;
        }
        hits.push(id);
        res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{node:id}}));
      });await new Promise(r=>backend.listen(0,'127.0.0.1',r));backends.push(backend);
      const devices=new DeviceRegistry();devices.register({id,platform:id===a?'darwin':'win32',presence:'static',roots:id===a?['/Fixture']:['C:\\Fixture']});
      const bindings=await new WorkspaceBindingStore().load();
      const runtime={localDeviceId:id,devices,bindings,routing:new RoutingPolicy({devices,bindings})};
      info={identity,floor,replica,backend,runtime,fixture};local.set(id,info);
    }
    const supervisor=createDceNodeSupervisor({identity:info.identity,client:{nodeId:id,request:async(...args)=>request(id,...args)},floor:info.floor,replica:info.replica,clock:()=>now,localConsent:()=>true,runtimeReady:()=>true});
    const publicConfig=sharedIssuer?{
      dcePublicAccess:createPublicMcpAccess({issuer:publicOrigin,trustedKeys:new Map([[kid,publicKey]]),allowedSubjects:new Set([sub]),now:()=>now,revocationReader:async()=>({updatedAt:revocationsUpdatedAt,revokedJtis:[...revoked]})}),
      dceLocalAccessToken:async()=>{if(revokeDuringExchange)revoked.add(jti);return localToken(id);},
      dceAuthorizePayload:payload=>consent&&payload?.jsonrpc==='2.0'&&(payload.method==='ping'||payload.method==='tools/call'&&['open_workspace','read','apply_patch'].includes(payload.params?.name))
    }:{};
    const service=await startDceRouterService({identity:info.identity,supervisor,config:{listenHost:'127.0.0.1',listenPort:0,backendHost:'127.0.0.1',backendPort:info.backend.address().port,backendTimeoutMs:2000,...publicConfig},runtime:info.runtime,intervalMs:5000});
    services.push(service);return service;
  }
  const makeRequest=(origin,token=sharedIssuer?publicToken:'fixture-owner',method='ping')=>new Request(origin+'/mcp',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json',connection:'close'},body:JSON.stringify({jsonrpc:'2.0',id:1,method})});
  const result=async res=>res.status===200?(await res.json()).result.node:res.status;
  const call=async(s,token,method)=>{try{return await result(await fetch(makeRequest(s.origin,token,method)));}catch{return 'closed';}};
  const mac=await start(a),wpc=await start(b);
  const upstreams=new Map([[origins[a],mac],[origins[b],wpc]]);
  let loseNextResponse=false;
  const gateway=createDceMcpIngress({publicOrigin,sharedIssuerVerified:true,readRoute:async()=>reachable?selectDceMcpIngress({state,networkId:net.networkId,ownerId:net.ownerId,origins,publicOrigin,now}):null,fetchFn:async(target,options)=>{
    const response=await fetch(upstreams.get(new URL(target).origin).origin+'/mcp',options);
    if(loseNextResponse){loseNextResponse=false;assert.equal(response.status,200);await response.text();throw Error('fixture: response lost after committed mutation');}
    return response;
  }});
  const callGateway=async(token,method)=>result(await gateway(makeRequest(publicOrigin,token,method)));
  const tool=async(name,args,token=publicToken)=>gateway(new Request(publicOrigin+'/mcp',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name,arguments:args}})}));
  const openAndRead=async(id,root)=>{
    const opened=await tool('open_workspace',{path:root});assert.equal(opened.status,200);
    const workspace_id=(await opened.json()).result.structuredContent.workspace_id;
    const read=await tool('read',{workspace_id,path:'marker.txt'});assert.equal(read.status,200);assert.equal((await read.json()).result.content[0].text,'marker:'+id);return workspace_id;
  };
  let macWorkspace,wpcWorkspace;
  const callCore=sharedIssuer?()=>callGateway():call;
  assert.equal(mac.status().epoch,1);assert.equal(await callCore(mac),a);assert.equal(await call(wpc),503);
  if(sharedIssuer){
    for(const token of ['fixture-owner',issue({sub:'other-subject'}),issue({scope:'other'}),issue({aud:'https://wrong.example.test/mcp'}),issue({exp:999})])assert.equal(await callGateway(token),401);
    assert.equal(await callGateway(publicToken,'tools/call'),403);
    revokeDuringExchange=true;assert.equal(await callGateway(),401);revokeDuringExchange=false;revoked.clear();
    localGrantBlocked=true;assert.equal(await callGateway(),503);localGrantBlocked=false;
    consent=false;assert.equal(await callGateway(),403);consent=true;
    assert.deepEqual(hits,[a]);
    macWorkspace=await openAndRead(a,'/Fixture');
    assert.equal((await tool('open_workspace',{path:'/Unapproved'})).status,502);
    assert.equal((await tool('read',{workspace_id:macWorkspace,path:'../outside.txt'})).status,403);
    assert.deepEqual(toolHits,[[a,'open_workspace'],[a,'read']]);
  }
  await mac.stop();now+=31000;revocationsUpdatedAt=now;
  await wpc.tick();assert.equal(wpc.status().epoch,2);assert.equal(await callCore(wpc),b);
  const returning=await start(a);assert.equal(returning.status().mayServe,false);assert.equal(await call(returning),503);
  upstreams.set(origins[a],returning);
  assert.equal(await callCore(wpc),b);assert.deepEqual(hits,[a,b,b]);
  if(sharedIssuer){
    const stale=await tool('read',{workspace_id:macWorkspace,path:'marker.txt'});assert.equal(stale.status,502);assert.equal((await stale.json()).error,'WORKSPACE_NOT_BOUND');
    wpcWorkspace=await openAndRead(b,'C:\\Fixture');
    revoked.add(jti);assert.equal(await callGateway(),401);revoked.clear();
    revocationsUpdatedAt=now-301000;assert.equal(await callGateway(),503);
    revocationsUpdatedAt=now;
    // The backend commits a real temporary-file mutation; only its reply is lost.
    // The fixed gateway must not re-send it to this or another Core.
    loseNextResponse=true;
    const mutation=await tool('apply_patch',{workspace_id:wpcWorkspace,patch:'fixture:append-once'});
    assert.equal(mutation.status,502);assert.equal((await mutation.json()).error,'upstream_outcome_unknown');
    assert.equal(mutation.headers.has('retry-after'),false);
    assert.deepEqual(mutationHits,[b]);
    assert.equal(await readFile(local.get(b).fixture,'utf8'),'marker:'+b+'\nmutation');
  }
  // A separate gateway remains usable after the Windows Router also stops.
  // The stale upstream is removed, not silently replaced before lease expiry.
  if(sharedIssuer){
    await wpc.stop();upstreams.delete(origins[b]);
    assert.equal(await callGateway(),502);assert.deepEqual(hits,[a,b,b]);
    now+=31000;revocationsUpdatedAt=now;
    assert.equal(await callGateway(),503);
    await returning.tick();assert.equal(returning.status().epoch,3);
    assert.equal(await callGateway(),a);
    const stale=await tool('read',{workspace_id:wpcWorkspace,path:'marker.txt'});assert.equal(stale.status,502);assert.equal((await stale.json()).error,'WORKSPACE_NOT_BOUND');
    const staleMutation=await tool('apply_patch',{workspace_id:wpcWorkspace,patch:'fixture:append-once'});
    assert.equal(staleMutation.status,502);assert.equal((await staleMutation.json()).error,'WORKSPACE_NOT_BOUND');
    await openAndRead(a,'/Fixture');
    assert.deepEqual(toolHits,[[a,'open_workspace'],[a,'read'],[b,'open_workspace'],[b,'read'],[b,'apply_patch'],[a,'open_workspace'],[a,'read']]);
    const returnedWpc=await start(b);upstreams.set(origins[b],returnedWpc);
    assert.equal(returnedWpc.status().mayServe,false);assert.equal(await call(returnedWpc),503);
    assert.equal(await callGateway(),a);assert.deepEqual(hits,[a,b,b,a,a]);
    assert.deepEqual(mutationHits,[b]);
    assert.equal(await readFile(local.get(b).fixture,'utf8'),'marker:'+b+'\nmutation');
    assert.equal(await readFile(local.get(a).fixture,'utf8'),'marker:'+a);
  }
  reachable=false;assert.ok([503,'closed'].includes(await callCore(wpc)));assert.deepEqual(hits,sharedIssuer?[a,b,b,a,a]:[a,b,b]);
}

test('real signed journal, autonomous supervisors and Router local dispatch: Mac expiry, WPC takeover, Mac rejoin',{timeout:180000},t=>runTakeover(t));
test('fixed public OAuth credential survives actual Router Core replacement; local grants, revocations and stale Core fail closed',{timeout:180000},t=>runTakeover(t,true));
