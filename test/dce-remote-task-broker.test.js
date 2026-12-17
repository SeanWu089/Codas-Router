import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {newNetworkIdentity,newNodeId} from '../src/network-identity.js';
import {dceTaskSubmission} from '../src/dce-task-identity.js';
import {createDceRemoteTaskBroker,createDceRemoteTaskReceiver} from '../src/dce-remote-task-broker.js';

function fixture(){
  const n=newNetworkIdentity(),a=n.coreNodeId,b=newNodeId(),c=newNodeId();
  let route={nodeId:a,epoch:1,revision:1,digest:'A'.repeat(43)},allowed=true,now=1000;
  const sockets=new Map(),frames=[];
  for(const id of [a,b,c])sockets.set(id,{send(raw){frames.push({id,frame:JSON.parse(raw)});}});
  const broker=createDceRemoteTaskBroker({networkId:n.networkId,readRoute:()=>route,findSocket:id=>sockets.get(id),authorizeSubmission:async()=>allowed,clock:()=>now,timeoutMs:100});
  const task=()=>({id:randomUUID(),networkId:n.networkId,targetNodeId:b,coreNodeId:a,epoch:1,revision:1,ledgerDigest:route.digest,expiresAt:now+90,payload:'fixture'});
  const dispatch=async t=>{const result=broker.dispatch(sockets.get(a),t);await Promise.resolve();return {result,frame:frames.at(-1)?.frame};};
  const result=(m,t)=>JSON.stringify({type:'target-result',id:m.id,taskId:t.id,digest:dceTaskSubmission(t).digest,result:{state:'completed',body:Buffer.from('fixture').toString('base64')}});
  return {n,a,b,c,sockets,frames,broker,task,dispatch,result,changeCore(){route={...route,nodeId:b,epoch:2};},deny(){allowed=false;},advance(){now+=1000;}};
}

test('remote broker correlates authenticated source and target, rejects forged result and stale authority',async()=>{
  const f=fixture(),t=f.task();
  assert.equal((await f.broker.dispatch(f.sockets.get(f.c),t)).state,'denied');
  assert.equal((await f.broker.dispatch(undefined,t)).state,'denied');
  const {result,frame}=await f.dispatch(t);assert.equal(frame.task.targetNodeId,f.b);
  assert.equal(f.broker.receive(f.sockets.get(f.c),f.result(frame,t)),false);
  assert.equal(f.broker.pendingCount(),1);
  assert.equal(f.broker.receive(f.sockets.get(f.b),f.result(frame,t)),true);assert.equal((await result).state,'completed');
  const next=f.task(),p=await f.dispatch(next);f.changeCore();
  assert.equal(f.broker.receive(f.sockets.get(f.b),f.result(p.frame,next)),true);assert.equal((await p.result).state,'uncertain');
  assert.equal(f.broker.pendingCount(),0);assert.equal(f.frames.length,2);
});

test('remote broker never redispatches after disconnect or timeout; new target session cannot claim old result',async()=>{
  const f=fixture(),t=f.task(),p=await f.dispatch(t),old=f.sockets.get(f.b);
  f.broker.close(old);assert.equal((await p.result).state,'uncertain');
  f.sockets.set(f.b,{send(){}});assert.equal(f.broker.receive(f.sockets.get(f.b),f.result(p.frame,t)),false);
  f.sockets.set(f.b,old);const next=await f.dispatch(f.task());assert.equal((await next.result).state,'uncertain');
  assert.equal(f.frames.length,2);assert.equal(f.broker.pendingCount(),0);
  f.deny();assert.equal((await f.broker.dispatch(f.sockets.get(f.a),f.task())).state,'denied');assert.equal(f.frames.length,2);
});

test('remote receiver refuses expired or wrong-target work and propagates connection cancellation',async()=>{
  const f=fixture();let active=true,called=0;
  const receiver=createDceRemoteTaskReceiver({identity:{networkId:f.n.networkId,nodeId:f.b},active:()=>active,clock:()=>1000,executor:{async execute(t,peer,sessionActive){called++;assert.equal(peer.nodeId,f.a);assert.equal(sessionActive(),true);active=false;assert.equal(sessionActive(),false);return {state:'uncertain'};}}});
  const t=f.task(),m={type:'target-task',id:randomUUID(),task:t,deadline:t.expiresAt};
  assert.equal(await receiver(JSON.stringify({...m,task:{...t,targetNodeId:f.c}})),null);
  assert.equal(await receiver(JSON.stringify({...m,deadline:999})),null);
  assert.equal(await receiver(JSON.stringify(m)),null);assert.equal(called,1);
  assert.equal(await receiver(JSON.stringify(m)),null);assert.equal(called,1);
});
