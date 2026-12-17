import test from 'node:test';
import assert from 'node:assert/strict';
import {restartAfterPortRelease} from '../src/dce-native-restart.js';

test('native approval restart waits for delayed old listeners without resubmitting authorization',async()=>{
  let starts=0;const waits=[];
  const result=await restartAfterPortRelease(async()=>{
    if(++starts<=3)throw Error('PORT_IN_USE');
    return 'started';
  },{pause:async ms=>waits.push(ms)});
  assert.equal(result,'started');assert.equal(starts,4);assert.deepEqual(waits,[1000,1000,1000]);
});
test('native restart refuses other errors without retry and bounds port wait',async()=>{
  let starts=0,waits=0;
  await assert.rejects(restartAfterPortRelease(async()=>{starts++;throw Error('LAUNCH_AGENT_START_FAILED');},{pause:async()=>{waits++;}}),/LAUNCH_AGENT_START_FAILED/);
  assert.equal(starts,1);assert.equal(waits,0);
  starts=0;
  await assert.rejects(restartAfterPortRelease(async()=>{starts++;throw Error('PORT_IN_USE');},{attempts:3,pause:async()=>{waits++;}}),/PORT_IN_USE/);
  assert.equal(starts,3);assert.equal(waits,2);
});
test('bootout still visible to launchctl is not a successful restart',async()=>{
  let checks=0,starts=0,waits=0;
  const pause=async()=>{waits++};
  await restartAfterPortRelease(async()=>{
    assert.ok(checks>2);
    if(++starts===1)throw Error('PORT_IN_USE');
  },{isLoaded:()=>++checks<=2,pause});
  assert.equal(starts,2);assert.equal(waits,3);
  await assert.rejects(restartAfterPortRelease(async()=>{starts++},{isLoaded:()=>true,attempts:2,pause}),/BACKEND_DRAIN_TIMEOUT/);
  assert.equal(starts,2);
});
