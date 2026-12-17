import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,appendFile,readFile,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {newNetworkIdentity,newNodeId} from '../src/network-identity.js';
import {createWindowsPrivateDirectoryAdapter} from '../clients/windows/runtime/network-state-acl.mjs';
import {openDceTaskReceipts,dceTaskSubmission} from '../src/dce-task-receipts.js';
import {acquireDceNativeGuard,createDceNativeGuardScope} from '../src/dce-native-guard.js';
import {startDceMembershipService} from '../src/dce-membership-service.js';

test('target receipts survive Core rotation and ambiguous restart without repeating effects',{timeout:180000},async t=>{
  const root=await mkdtemp(path.join(process.platform==='win32'?process.cwd():tmpdir(),'dce-task-'));
  const network=newNetworkIdentity(),a=network.coreNodeId,b=newNodeId(),identity={networkId:network.networkId,ownerId:network.ownerId,nodeId:newNodeId()};
  let directory=root,verifyPrivateDirectory,store;
  t.after(async()=>{await store?.close();await rm(root,{recursive:true,force:true});});
  if(process.platform==='win32'){verifyPrivateDirectory=createWindowsPrivateDirectoryAdapter({environment:{...process.env,LOCALAPPDATA:root},appFolder:'CodasWindowsNetworkPreview',batchRead:true});directory=path.join(root,'CodasWindowsNetworkPreview','network-v2');await verifyPrivateDirectory(directory,{create:true});}
  let core=a,epoch=1,now=1000,allow=true,checks=0,refuseAfter=Infinity;
  const starts=new Map();let reconChecks=0,refuseReconciliationAt=Infinity,missingStartAt=Infinity;
  const options={directory,identity,verifyPrivateDirectory,clock:()=>now,authorize:async task=>++checks<refuseAfter&&allow&&task.coreNodeId===core&&task.epoch===epoch,claimStart:async task=>{if(starts.has(task.id))return false;starts.set(task.id,{state:'start-recorded',targetNodeId:identity.nodeId,epoch:task.epoch,recordedAt:now});return true;},
    authorizeReconciliation:async task=>++reconChecks<refuseReconciliationAt&&allow&&task.coreNodeId===core&&task.epoch===epoch?(reconChecks===missingStartAt?{state:'not-started'}:starts.get(task.id)??{state:'not-started'}):null};
  await assert.rejects(openDceTaskReceipts(options),/ENOENT/);
  store=await openDceTaskReceipts({...options,initialize:true});
  await assert.rejects(openDceTaskReceipts(options),e=>e.code==='EADDRINUSE');
  const task=(payload='fixture')=>({id:randomUUID(),networkId:identity.networkId,targetNodeId:identity.nodeId,coreNodeId:core,epoch,expiresAt:10000,payload});
  const first=task(),running=task(),untouched=task(),lost=task();
  const attempts=await Promise.all([store.reserve(first),store.reserve(first)]);
  assert.equal(attempts[0].state,'reserved');assert.equal(attempts[1].state,'running');
  const effects=path.join(root,'synthetic-effects.log');
  await appendFile(effects,'first\n');
  await store.complete(first,attempts[0].reservation,'result-1');
  const r=await store.reserve(running);assert.equal(r.state,'reserved');await appendFile(effects,'running\n');
  const l=await store.reserve(lost);assert.equal(l.state,'reserved');await appendFile(effects,'lost\n');
  core=b;epoch=2;
  const current=x=>({...x,coreNodeId:core,epoch});
  const evidence=x=>({...dceTaskSubmission(x),coreNodeId:core,epoch,revision:1,ledgerDigest:'A'.repeat(43)});
  await assert.rejects(store.reserve(first),/authority refused/);
  assert.deepEqual(await store.reserve(current(first)),{state:'completed',result:'result-1'});
  assert.deepEqual(await store.reserve(current(running)),{state:'running'});
  assert.deepEqual(await store.reconcile(evidence(running)),{state:'running'});
  assert.deepEqual(await store.reconcile(evidence(untouched)),{state:'unknown'});
  refuseReconciliationAt=reconChecks+2;
  await assert.rejects(store.reconcile(evidence(first)),/reconciliation authority refused/);
  refuseReconciliationAt=Infinity;
  assert.deepEqual(await store.reconcile(evidence(first)),{state:'completed',result:'result-1'});
  missingStartAt=reconChecks+2;
  assert.deepEqual(await store.reconcile(evidence(first)),{state:'uncertain'});
  missingStartAt=Infinity;
  await store.complete(running,r.reservation,'late-result');
  await store.close();store=await openDceTaskReceipts(options);
  assert.deepEqual(await store.inspect(current(running)),{state:'completed',result:'late-result'});
  assert.deepEqual(await store.reserve(current(lost)),{state:'uncertain'});
  assert.deepEqual(await store.reconcile(evidence(lost)),{state:'uncertain'});
  await assert.rejects(store.complete(current(lost),l.reservation,'fake'),/completion refused/);
  await assert.rejects(store.reserve({...current(first),payload:'different'}),/conflict/);
  await assert.rejects(store.reserve({...current(first),targetNodeId:newNodeId()}),/Invalid task/);
  assert.deepEqual(await store.inspect(current(untouched)),{state:'unknown'});
  const u=await store.reserve(current(untouched));assert.equal(u.state,'reserved');await appendFile(effects,'untouched\n');await store.complete(current(untouched),u.reservation,'result-2');
  const interrupted=task();refuseAfter=checks+2;await assert.rejects(store.reserve(interrupted),/authority refused/);refuseAfter=Infinity;
  assert.deepEqual(await store.reserve(interrupted),{state:'uncertain'});
  const expired=task();now=10001;assert.deepEqual(await store.reserve(expired),{state:'expired'});
  assert.deepEqual(await store.reserve(current(first)),{state:'completed',result:'result-1'});
  allow=false;await assert.rejects(store.inspect(current(first)),/authority refused/);allow=true;
  assert.equal(await readFile(effects,'utf8'),'first\nrunning\nlost\nuntouched\n');
  await unlink(path.join(directory,'task-'+first.id+'.json'));
  await assert.rejects(store.reserve(current(first)),/Indexed receipt missing/);
  await store.close();store=await openDceTaskReceipts(options);
  await assert.rejects(store.reserve(current(first)),/Indexed receipt missing/);
  await store.close();await unlink(path.join(directory,'task-receipts.json'));await assert.rejects(openDceTaskReceipts(options),/ENOENT/);
  await assert.rejects(openDceTaskReceipts({...options,initialize:true}),/requires recovery/);
});

test('abrupt target process death after a synthetic effect leaves a durable uncertain receipt',{timeout:180000},async t=>{
  const root=await mkdtemp(path.join(process.platform==='win32'?process.cwd():tmpdir(),'dce-crash-'));
  const n=newNetworkIdentity(),identity={networkId:n.networkId,ownerId:n.ownerId,nodeId:newNodeId()};
  let directory=root,verifyPrivateDirectory,store;
  t.after(async()=>{await store?.close();await rm(root,{recursive:true,force:true});});
  if(process.platform==='win32'){verifyPrivateDirectory=createWindowsPrivateDirectoryAdapter({environment:{...process.env,LOCALAPPDATA:root},appFolder:'CodasWindowsNetworkPreview',batchRead:true});directory=path.join(root,'CodasWindowsNetworkPreview','network-v2');await verifyPrivateDirectory(directory,{create:true});}
  const options={identity,directory,verifyPrivateDirectory,authorize:async()=>true,claimStart:async()=>true};
  store=await openDceTaskReceipts({...options,initialize:true});await store.close();
  const task={id:randomUUID(),networkId:n.networkId,targetNodeId:identity.nodeId,coreNodeId:n.coreNodeId,epoch:1,expiresAt:Date.now()+180000,payload:'synthetic-crash-effect'};
  const module=new URL('../src/dce-task-receipts.js',import.meta.url).href,acl=new URL('../clients/windows/runtime/network-state-acl.mjs',import.meta.url).href,effect=path.join(root,'effect.log');
  const source=`import {openDceTaskReceipts} from ${JSON.stringify(module)};import {createWindowsPrivateDirectoryAdapter} from ${JSON.stringify(acl)};import {appendFile} from 'node:fs/promises';const root=${JSON.stringify(root)};const verifyPrivateDirectory=process.platform==='win32'?createWindowsPrivateDirectoryAdapter({environment:{...process.env,LOCALAPPDATA:root},appFolder:'CodasWindowsNetworkPreview',batchRead:true}):undefined;const store=await openDceTaskReceipts({directory:${JSON.stringify(directory)},identity:${JSON.stringify(identity)},verifyPrivateDirectory,authorize:async()=>true,claimStart:async()=>true});const r=await store.reserve(${JSON.stringify(task)});if(r.state!=='reserved')throw Error('Reservation failed');await appendFile(${JSON.stringify(effect)},'once\\n');console.log('EFFECT_WRITTEN');setInterval(()=>{},1000);`;
  const child=spawn(process.execPath,['--input-type=module','-e',source],{stdio:['ignore','pipe','inherit'],windowsHide:true});
  const exited=once(child,'exit');let timer;
  try{const data=await Promise.race([once(child.stdout,'data').then(([s])=>String(s)),exited.then(()=>{throw Error('Child exited prematurely');}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Child effect deadline exceeded')),60000);})]);assert.match(data,/EFFECT_WRITTEN/);}finally{clearTimeout(timer);child.kill('SIGKILL');await exited;}
  store=await openDceTaskReceipts(options);
  assert.deepEqual(await store.reserve({...task,coreNodeId:newNodeId(),epoch:2}),{state:'uncertain'});
  assert.equal(await readFile(effect,'utf8'),'once\n');
});

test('membership host and receipts share one native reservation without weakening exclusivity',{timeout:180000},async t=>{
  const root=await mkdtemp(path.join(process.platform==='win32'?process.cwd():tmpdir(),'dce-composed-'));
  const n=newNetworkIdentity(),identity={networkId:n.networkId,ownerId:n.ownerId,nodeId:n.coreNodeId};
  let directory=root,verifyPrivateDirectory,store,service;
  t.after(async()=>{await store?.close();await service?.stop();await rm(root,{recursive:true,force:true});});
  if(process.platform==='win32'){verifyPrivateDirectory=createWindowsPrivateDirectoryAdapter({environment:{...process.env,LOCALAPPDATA:root},appFolder:'CodasWindowsNetworkPreview',batchRead:true});directory=path.join(root,'CodasWindowsNetworkPreview','network-v2');await verifyPrivateDirectory(directory,{create:true});}
  const guardScope=createDceNativeGuardScope(identity);
  const supervisor={async step(){return {role:'candidate',mayServe:false};},async authorizeRequest(){return false;},async authorizeMember(){return {mode:'unavailable'};},stop(){}};
  service=await startDceMembershipService({identity,supervisor,guardScope,intervalMs:5000});
  const options={identity,directory,verifyPrivateDirectory,guardScope,authorize:async()=>false,claimStart:async()=>false};
  store=await openDceTaskReceipts({...options,initialize:true});
  await assert.rejects(openDceTaskReceipts(options),e=>e.code==='EADDRINUSE');
  await assert.rejects(acquireDceNativeGuard(identity),e=>e.code==='EADDRINUSE');
  await assert.rejects(guardScope.acquire({...identity,nodeId:newNodeId()},'runtime'),/Invalid/);
  await service.stop();service=null;
  await assert.rejects(acquireDceNativeGuard(identity),e=>e.code==='EADDRINUSE');
  await store.close();store=null;
  const release=await acquireDceNativeGuard(identity);await release();
});
