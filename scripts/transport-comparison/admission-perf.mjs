// Synthetic scheduler A/B, not a live Connector or network benchmark.
// Usage: node scripts/transport-comparison/admission-perf.mjs /path/to/baseline-runtime-host.mjs
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {startDceRuntimeHost as candidate} from '../../src/dce-runtime-host.js';

const baselinePath=process.argv[2];
if(!baselinePath)throw Error('Pass the isolated baseline runtime-host source file');
const {startDceRuntimeHost:baseline}=await import(pathToFileURL(path.resolve(baselinePath)));
const samples=100,tickMs=30,proofMs=5;
async function setup(impl){
  let slow=false,entered;
  const supervisor={concurrentRequestAdmission:true,canAdmit:()=>true,async step(){if(slow){entered();await delay(tickMs);}return {role:'core',mayServe:true,epoch:1};},async authorizeRequest(){await delay(proofMs);return true;},stop(){}};
  const host=await impl({supervisor,acquireGuard:async()=>async()=>{},onFence:()=>{},intervalMs:5000});
  return {host,async measure(){slow=true;const started=new Promise(r=>entered=r);const tick=host.tick();await started;const begin=performance.now();assert.equal(await host.authorizeRequest(),true);const ms=performance.now()-begin;await tick;slow=false;return ms;}};
}
const stats=rows=>{const s=rows.toSorted((a,b)=>a-b);const round=n=>Math.round(n*100)/100;return {n:s.length,p50_ms:round(s[Math.ceil(s.length*.5)-1]),p95_ms:round(s[Math.ceil(s.length*.95)-1]),mean_ms:round(s.reduce((a,b)=>a+b,0)/s.length)};};
const a=await setup(baseline),b=await setup(candidate),before=[],after=[];
try{
  await a.measure();await b.measure();
  for(let i=0;i<samples;i++){
    if(i%2){after.push(await b.measure());before.push(await a.measure());}
    else{before.push(await a.measure());after.push(await b.measure());}
  }
  console.log(JSON.stringify({benchmark:'synthetic-scheduler-admission',injected:{tick_ms:tickMs,proof_ms:proofMs},baseline:stats(before),candidate:stats(after)}));
}finally{await Promise.all([a.host.stop(),b.host.stop()]);}
