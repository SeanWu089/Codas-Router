import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {newNetworkIdentity,newNodeId} from '../src/network-identity.js';
import {createDceElectionState,applyDceElectionAction} from '../src/dce-election.js';
import {dceLedgerManifest} from '../src/dce-membership-ledger.js';
import {createDceNodeSupervisor} from '../src/dce-node-supervisor.js';
import {startDceRuntimeHost} from '../src/dce-runtime-host.js';

function fixture({readableFloor=false}={}){
  const net=newNetworkIdentity(),id=net.coreNodeId,other=newNodeId();
  const identity={networkId:net.networkId,ownerId:net.ownerId,nodeId:id};
  const ledger={version:2,networkId:net.networkId,ownerId:net.ownerId,revision:1,nodes:[id,other].map((nodeId,i)=>({nodeId,label:'Fixture '+i,platform:i?'win32':'darwin',credentialHash:randomBytes(32).toString('base64url'),coreAllowed:true,revoked:false}))};
  let state=createDceElectionState({ledger,domain:'https://fixture.example.test'}),now=1000000,claim,afterLoad,observations=0,ready=true,consent=true;
  const calls=[],hash=v=>createHash('sha256').update(v).digest('hex');let floorState,failFloor=false,afterProof;
  function request(actor,action,payload={},extra={}){
    const token=randomBytes(32).toString('hex');
    const r=applyDceElectionAction({state,actor,action,payload,now,newToken:token,newTokenHash:hash(token),presentedTokenHash:payload.claim?hash(payload.claim.fencingToken):undefined,...extra});
    state=r.state;if(actor===id&&['acquire','renew'].includes(action)&&r.result)claim=r.result;return r.result;
  }
  const supervisor=createDceNodeSupervisor({identity,clock:()=>now,localConsent:()=>consent,runtimeReady:()=>ready,
    client:{nodeId:id,async request(action,payload){calls.push(action);const result=request(id,action,payload);if(action==='verify-state'&&afterProof){const hook=afterProof;afterProof=null;await hook();}return result;}},
    floor:{async observe(s){observations++;floorState={...identity,epoch:s.epoch,revision:s.latest.revision,digest:s.latest.digest};},...(readableFloor?{async load(){if(failFloor)throw Error('private storage unavailable');return floorState;}}:{})},replica:{async load(){await afterLoad?.();return ledger;},async accept(){throw Error('unexpected replica update');}}});
  return {supervisor,calls,get observations(){return observations;},breakFloor(){failFloor=true;},setFloorEpoch(epoch){floorState={...floorState,epoch};},setReady(v){ready=v;},setConsent(v){consent=v;},advance(ms){now+=ms;},race(fn){afterLoad=fn;},pauseNextProof(fn){afterProof=fn;},beginRevision(){const manifest=dceLedgerManifest(ledger);assert.equal(request(id,'begin-revision',{networkId:identity.networkId,ownerId:identity.ownerId,revision:1,digest:manifest.digest,claim},{approvedManifest:dceLedgerManifest({...ledger,revision:2})}),true);},replaceCore(){now+=31000;const m=dceLedgerManifest(ledger);const coords={networkId:identity.networkId,ownerId:identity.ownerId,revision:m.revision,digest:m.digest};assert.equal(request(other,'ack',{...coords,durable:true}),true);assert.equal(request(other,'acquire',{...coords,observedEpoch:state.authority.epoch}).ownerId,other);}};
}

test('readable durable floor admits steady Core with one fresh atomic Witness proof',async()=>{
  const f=fixture({readableFloor:true});assert.equal((await f.supervisor.step()).role,'core');f.calls.length=0;
  assert.equal(await f.supervisor.authorizeRequest(),true);assert.deepEqual(f.calls,['verify-state']);
  f.beginRevision();f.calls.length=0;assert.equal(await f.supervisor.authorizeRequest(),false);assert.deepEqual(f.calls,['verify-state']);
});

function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};}

test('real supervisor and host admit during a blocked healthy lifecycle tick, not after it',async t=>{
  const f=fixture({readableFloor:true}),entered=deferred(),release=deferred();const timings=[];
  const host=await startDceRuntimeHost({supervisor:f.supervisor,acquireGuard:async()=>async()=>{},onFence:()=>{},onAdmissionTiming:v=>timings.push(v),intervalMs:5000});
  t.after(async()=>{release.resolve();await host.stop();});
  f.race(async()=>{entered.resolve();await release.promise;});
  const tick=host.tick();await entered.promise;f.calls.length=0;
  let timeout;try{
    assert.equal(await Promise.race([host.authorizeRequest(),new Promise(r=>timeout=setTimeout(()=>r('blocked'),250))]),true);
    assert.deepEqual(f.calls,['verify-state']);assert.equal(host.status().mayServe,true);assert.equal(timings[0].accepted,true);
  }finally{clearTimeout(timeout);release.resolve();}
  assert.equal((await tick).role,'core');
});

test('concurrent admission still refuses a new membership barrier and old tick cannot republish Core',async t=>{
  const f=fixture({readableFloor:true}),entered=deferred(),release=deferred();let fences=0;
  const host=await startDceRuntimeHost({supervisor:f.supervisor,acquireGuard:async()=>async()=>{},onFence:()=>fences++,intervalMs:5000});
  t.after(async()=>{release.resolve();await host.stop();});
  f.race(async()=>{entered.resolve();await release.promise;});
  const tick=host.tick();await entered.promise;f.beginRevision();
  let timeout;try{assert.equal(await Promise.race([host.authorizeRequest(),new Promise(r=>timeout=setTimeout(()=>r('blocked'),250))]),false);assert.equal(host.status().mayServe,false);assert.equal(fences,1);}finally{clearTimeout(timeout);release.resolve();}
  await tick;assert.equal(host.status().mayServe,false);
});

test('concurrent admission refuses expired replaced Core and loss of local consent',async t=>{
  for(const invalidate of [f=>f.replaceCore(),f=>f.setConsent(false)]){
    const f=fixture({readableFloor:true}),entered=deferred(),release=deferred();
    const host=await startDceRuntimeHost({supervisor:f.supervisor,acquireGuard:async()=>async()=>{},onFence:()=>{},intervalMs:5000});
    t.after(async()=>{release.resolve();await host.stop();});
    f.race(async()=>{entered.resolve();await release.promise;});
    const tick=host.tick();await entered.promise;invalidate(f);
    let timeout;try{assert.equal(await Promise.race([host.authorizeRequest(),new Promise(r=>timeout=setTimeout(()=>r('blocked'),250))]),false);assert.equal(host.status().mayServe,false);}finally{clearTimeout(timeout);release.resolve();}
    await tick;assert.equal(host.status().mayServe,false);
  }
});

test('same-epoch renewal during an admitted proof does not invalidate the healthy request',async t=>{
  const f=fixture({readableFloor:true}),entered=deferred(),release=deferred(),proofEntered=deferred(),proofRelease=deferred();let fences=0;
  const host=await startDceRuntimeHost({supervisor:f.supervisor,acquireGuard:async()=>async()=>{},onFence:()=>fences++,intervalMs:5000});
  t.after(async()=>{release.resolve();proofRelease.resolve();await host.stop();});
  f.advance(19000);f.race(async()=>{entered.resolve();await release.promise;});
  const tick=host.tick();await entered.promise;
  f.pauseNextProof(async()=>{proofEntered.resolve();await proofRelease.promise;});
  const admission=host.authorizeRequest();await proofEntered.promise;
  release.resolve();assert.equal((await tick).role,'core');assert.ok(f.calls.includes('renew'));
  proofRelease.resolve();assert.equal(await admission,true);assert.equal(fences,0);assert.equal(host.status().mayServe,true);
});

test('readable floor fast path denies changed or inaccessible local state before online proof',async()=>{
  for(const corrupt of [f=>f.setFloorEpoch(2),f=>f.breakFloor()]){
    const f=fixture({readableFloor:true});assert.equal((await f.supervisor.step()).role,'core');f.calls.length=0;
    corrupt(f);assert.equal(await f.supervisor.authorizeRequest(),false);assert.deepEqual(f.calls,[]);
  }
});

test('steady Core removes one status round trip and observation while keeping fresh request admission and renewal',async()=>{
  const f=fixture();assert.equal((await f.supervisor.step()).role,'core');
  const before=f.observations;f.calls.length=0;
  assert.equal((await f.supervisor.step()).role,'core');
  assert.deepEqual(f.calls,['status','verify-state']);assert.equal(f.observations-before,1);
  f.calls.length=0;assert.equal(await f.supervisor.authorizeRequest(),true);assert.deepEqual(f.calls,['status','verify-state']);
  f.advance(19000);f.calls.length=0;assert.equal((await f.supervisor.step()).role,'core');assert.deepEqual(f.calls,['status','verify-state','renew']);
});

test('a membership barrier appearing after the first status still refuses the stable Core',async()=>{
  const f=fixture();assert.equal((await f.supervisor.step()).role,'core');f.calls.length=0;
  f.race(()=>f.beginRevision());assert.equal((await f.supervisor.step()).mayServe,false);
  assert.deepEqual(f.calls,['status','verify-state']);assert.equal(await f.supervisor.authorizeRequest(),false);
});

test('a replacement Core appearing during replica load cannot authorize the previous Core',async()=>{
  const f=fixture();assert.equal((await f.supervisor.step()).role,'core');f.calls.length=0;
  f.race(()=>f.replaceCore());assert.equal((await f.supervisor.step()).mayServe,false);assert.equal(await f.supervisor.authorizeRequest(),false);
});

test('consenting member can ACK before transport readiness but cannot acquire or execute',async()=>{
  const f=fixture();f.setReady(false);f.setConsent(false);
  assert.equal((await f.supervisor.step()).mayServe,false);
  assert.ok(!f.calls.includes('ack'));assert.ok(!f.calls.includes('acquire'));
  f.calls.length=0;f.setConsent(true);
  const state=await f.supervisor.step();
  assert.equal(state.reason,'local-not-ready');assert.equal(state.mayContend,false);assert.equal(state.mayServe,false);
  assert.ok(f.calls.includes('ack'));assert.ok(!f.calls.includes('acquire'));
  assert.equal(await f.supervisor.authorizeRequest(),false);
  f.setReady(true);assert.equal((await f.supervisor.step()).role,'core');
});
