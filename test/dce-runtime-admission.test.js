import test from 'node:test';
import assert from 'node:assert/strict';
import {startDceRuntimeHost} from '../src/dce-runtime-host.js';

test('request waits for one slow native verification tick, then performs independent live proof',async t=>{
  let leader=true,blockTick,checks=0,fences=0;
  const supervisor={async step(){if(blockTick)await blockTick.promise;return leader?{role:'core',mayServe:true,epoch:1}:{role:'follower',mayServe:false};},async authorizeRequest(){checks++;return leader;},stop(){}};
  const host=await startDceRuntimeHost({supervisor,acquireGuard:async()=>async()=>{},onFence:()=>fences++,intervalMs:5000});
  t.after(()=>host.stop());
  function delay(){let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};}
  blockTick=delay();const tick=host.tick();
  const admitted=host.authorizeRequest();assert.equal(await host.authorizeRequest(),false);assert.equal(checks,0);
  blockTick.resolve();blockTick=null;await tick;assert.equal(await admitted,true);assert.equal(checks,1);
  blockTick=delay();const losing=host.tick();const refused=host.authorizeRequest();leader=false;blockTick.resolve();blockTick=null;await losing;
  assert.equal(await refused,false);assert.equal(checks,1);assert.equal(fences,1);
});

test('wake invalidates a waiting request instead of admitting it into a new generation',async t=>{
  let releaseTick,block=false,checks=0;
  const supervisor={async step(){if(block)await new Promise(r=>releaseTick=r);return {role:'core',mayServe:true,epoch:1};},async authorizeRequest(){checks++;return true;},stop(){}};
  const host=await startDceRuntimeHost({supervisor,acquireGuard:async()=>async()=>{},onFence:()=>{},intervalMs:5000});t.after(()=>host.stop());
  block=true;const tick=host.tick();await Promise.resolve();const admission=host.authorizeRequest();const recovery=host.trigger('wake');block=false;releaseTick();await tick;
  assert.equal(await admission,false);await recovery;assert.equal(checks,0);assert.equal(await host.authorizeRequest(),true);
});

test('queued healthy tick cannot invalidate the just-admitted response; timing contains only numeric stages',async t=>{
  let releaseProof,proofStarted,steps=0;const timings=[];
  const started=new Promise(r=>proofStarted=r);
  const supervisor={async step(){steps++;return {role:'core',mayServe:true,epoch:1};},async authorizeRequest(){proofStarted();await new Promise(r=>releaseProof=r);return true;},stop(){}};
  const host=await startDceRuntimeHost({supervisor,acquireGuard:async()=>async()=>{},onFence:()=>{},onAdmissionTiming:v=>timings.push(v),intervalMs:5000});t.after(()=>host.stop());
  const admission=host.authorizeRequest();await started;const tick=host.tick();releaseProof();
  assert.equal(await admission,true);assert.equal(host.status().mayServe,true);assert.equal(steps,1);
  await tick;assert.equal(steps,2);assert.equal(host.status().mayServe,true);
  assert.equal(timings.length,1);assert.deepEqual(Object.keys(timings[0]).sort(),['accepted','proof_ms','total_ms','wait_ms']);
  assert.equal(timings[0].accepted,true);for(const k of ['proof_ms','total_ms','wait_ms'])assert.ok(Number.isFinite(timings[0][k])&&timings[0][k]>=0);
});

test('parallel request failure invalidates an older successful tick, and next fresh tick restores service',async t=>{
  let releaseTick,block=false,ok=true,fences=0;
  const supervisor={concurrentRequestAdmission:true,canAdmit:()=>true,async step(){if(block)await new Promise(r=>releaseTick=r);return {role:'core',mayServe:true,epoch:1};},async authorizeRequest(){return ok;},stop(){}};
  const host=await startDceRuntimeHost({supervisor,acquireGuard:async()=>async()=>{},onFence:()=>fences++,intervalMs:5000});t.after(async()=>{releaseTick?.();await host.stop();});
  block=true;const tick=host.tick();await Promise.resolve();ok=false;
  assert.equal(await host.authorizeRequest(),false);assert.equal(fences,1);assert.equal(host.status().mayServe,false);
  block=false;releaseTick();await tick;assert.equal(host.status().mayServe,false);
  ok=true;await host.tick();assert.equal(host.status().mayServe,true);assert.equal(await host.authorizeRequest(),true);
});

test('wake during parallel proof fences immediately and refuses even a delayed successful proof',async t=>{
  let releaseProof,proofStarted;const entered=new Promise(r=>proofStarted=r);let fences=0;
  const supervisor={concurrentRequestAdmission:true,canAdmit:()=>true,async step(){return {role:'core',mayServe:true,epoch:1};},async authorizeRequest(){proofStarted();await new Promise(r=>releaseProof=r);return true;},stop(){}};
  const host=await startDceRuntimeHost({supervisor,acquireGuard:async()=>async()=>{},onFence:()=>fences++,intervalMs:5000});t.after(async()=>{releaseProof?.();await host.stop();});
  const admission=host.authorizeRequest();await entered;const recovery=host.trigger('wake');
  assert.equal(host.status().mayServe,false);assert.equal(fences,1);releaseProof();assert.equal(await admission,false);await recovery;assert.equal(host.status().mayServe,true);
});
