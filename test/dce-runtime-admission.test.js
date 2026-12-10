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
