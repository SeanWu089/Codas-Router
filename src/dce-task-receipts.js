import {readFile,lstat,open,unlink,readdir} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {isNetworkId,isNodeId,publishNewPrivateFile} from './network-identity.js';
import {createDcePrivateStorage} from './dce-private-storage.js';
import {acquireDceNativeGuard} from './dce-native-guard.js';
import {replacePrivateFile} from './private-file-replace.js';
import {dceTaskSubmission,dceRemoteTaskIssuedAt,DCE_RECENT_TASK_LIMIT,DCE_TASK_RETENTION_MS,validDceRemoteTaskTime} from './dce-task-identity.js';
import {WSS_MAX_RESPONSE_BODY} from './dce-wss-protocol.js';

// Canonical immutable submission coordinates. The caller must still
// independently authenticate both the request and its original submission.
export {dceTaskSubmission};

// Standalone target-side receipt reference. No command runner, transport,
// production admission, cross-target rescheduling, or automatic replay.
// A started receipt survives lost results and ambiguous crashes. Only the
// process that obtained the reservation can complete it. Legacy IDs never
// expire; opt-in time-bound remote IDs retire behind a monotonic cutoff.
export async function openDceTaskReceipts({directory,identity,verifyPrivateDirectory,initialize=false,authorize,claimStart,authorizeReconciliation,guardScope,retireBoundTasks=false,clock=Date.now}={}){
  if(!isNetworkId(identity?.networkId)||!isNetworkId(identity?.ownerId)||!isNodeId(identity?.nodeId)||typeof authorize!=='function'||typeof claimStart!=='function')throw Error('Explicit task receipt identity, admission and independent start adapter required');
  const pin={networkId:identity.networkId,ownerId:identity.ownerId,nodeId:identity.nodeId};
  const storage=createDcePrivateStorage({directory,verifyPrivateDirectory});
  const release=guardScope?await guardScope.acquire(identity,'receipts'):await acquireDceNativeGuard(identity);
  const manifest=path.join(directory,'task-receipts.json');
  // Match existing WSS MCP response capacity. JSON string escaping can
  // expand a byte up to sixfold. Keep both the index and results bounded.
  const capacity=retireBoundTasks?DCE_RECENT_TASK_LIMIT:256;
  const maxBytes=retireBoundTasks?512*1024:65536,receiptMaxBytes=6*WSS_MAX_RESPONSE_BODY+4096;
  const read=async(file)=>{await storage.checkFile(file,file===manifest?maxBytes:receiptMaxBytes);return JSON.parse(await readFile(file,'utf8'));};
  const match=v=>v?.version===1&&Object.keys(pin).every(k=>v[k]===pin[k]);
  try{
    await storage.check();
    if(initialize){if((await readdir(directory)).some(n=>n.startsWith('task-')))throw Error('Task receipt store already exists or requires recovery');await publishNewPrivateFile(manifest,{version:1,...pin,index:{}});await storage.flush();}
    if(!match(await read(manifest)))throw Error('Receipt store identity mismatch');
  }catch(e){await release();throw e;}
  let queue=Promise.resolve(),closed=false,closing;
  const owned=new Map();
  const serial=fn=>{if(closed)return Promise.reject(Error('Receipt store closed'));const next=queue.then(fn);queue=next.catch(()=>{});return next;};
  const validate=t=>{
    if(!t||t.networkId!==pin.networkId||t.targetNodeId!==pin.nodeId||!isNodeId(t.coreNodeId)||!Number.isSafeInteger(t.epoch)||t.epoch<1)throw Error('Invalid task envelope');
    return dceTaskSubmission(t).digest;
  };
  const filename=id=>path.join(directory,'task-'+id+'.json');
  const readIndex=async()=>{const m=await read(manifest);if(!match(m)||!m.index||typeof m.index!=='object'||Array.isArray(m.index)||Object.keys(m.index).length>capacity||!Object.values(m.index).every(v=>/^[a-f0-9]{64}$/.test(v))||m.retiredBefore!==undefined&&(!retireBoundTasks||!Number.isSafeInteger(m.retiredBefore)||m.retiredBefore<0))throw Error('Receipt index corrupt or requires explicit migration');return m;};
  const replace=async(file,value)=>{const temp=file+'.'+randomUUID()+'.tmp';try{const h=await open(temp,'wx',0o600);try{await h.writeFile(JSON.stringify(value)+'\n');await h.sync();}finally{await h.close();}await replacePrivateFile(temp,file);await storage.flush();}finally{await unlink(temp).catch(e=>{if(e.code!=='ENOENT')throw e;});}};
  async function retire(){
    const m=await readIndex();if(!retireBoundTasks)return m;
    const prior=m.retiredBefore??-1,cutoff=Math.max(prior,Math.floor((clock()-DCE_TASK_RETENTION_MS)/60000)*60000);
    if(cutoff<0)return m;
    const index={...m.index};let changed=cutoff>prior;
    for(const id of Object.keys(index)){
      const issued=dceRemoteTaskIssuedAt(id);if(issued===null||issued>cutoff||owned.has(id))continue;
      const file=filename(id);
      try{await storage.checkFile(file,receiptMaxBytes);const r=await read(file);if(!match(r)||r.id!==id||r.digest!==index[id])throw Error('Receipt retirement identity mismatch');await unlink(file);}catch(e){if(e.code!=='ENOENT')throw e;}
      delete index[id];changed=true;
    }
    // A crash between unlink and index publication leaves a missing indexed
    // receipt (fail closed), never a fresh executable task. Retrying the
    // retirement repairs only records whose immutable lifetime has ended.
    if(!changed)return m;
    const next={...m,retiredBefore:cutoff,index};await replace(manifest,next);return next;
  }
  const lookup=async(t,digest)=>{
    const m=await readIndex(),registered=Object.hasOwn(m.index,t.id),file=filename(t.id);
    const issued=dceRemoteTaskIssuedAt(t.id);if(!registered&&issued!==null&&issued<=(m.retiredBefore??-1))throw Error('Task receipt retired; outcome unknown');
    if(registered&&m.index[t.id]!==digest)throw Error('Task receipt conflict');
    try{await lstat(file);}catch(e){if(e.code==='ENOENT'){if(registered)throw Error('Indexed receipt missing; recovery required');return null;}throw e;}
    if(!registered)throw Error('Unindexed receipt; recovery required');
    const r=await read(file);
    if(!match(r)||r.id!==t.id||r.digest!==digest||!['started','completed'].includes(r.state))throw Error('Task receipt conflict or corruption');
    if(r.state==='completed'&&(typeof r.result!=='string'||Buffer.byteLength(r.result)>WSS_MAX_RESPONSE_BODY))throw Error('Invalid completed receipt');
    return r;
  };
  const gate=async t=>{if(await authorize(Object.freeze({...t}))!==true)throw Error('Task authority refused');};
  const view=r=>r.state==='completed'?{state:'completed',result:r.result}:{state:owned.has(r.id)?'running':'uncertain'};
  return Object.freeze({
    inspect(t){const task=structuredClone(t);return serial(async()=>{const digest=validate(task);await gate(task);const r=await lookup(task,digest);return r?view(r):{state:'unknown'};});},
    // Trusted target-local caller only. This does not authenticate a remote
    // Core connection or authorize a new effect. No payload is needed to
    // inspect an already persisted receipt by its exact submission digest.
    reconcile(input){const t=structuredClone(input);return serial(async()=>{
      if(typeof authorizeReconciliation!=='function'||!t||t.networkId!==pin.networkId||t.targetNodeId!==pin.nodeId||
        !isNodeId(t.coreNodeId)||!Number.isSafeInteger(t.epoch)||t.epoch<1||!Number.isSafeInteger(t.revision)||t.revision<1||
        !/^[A-Za-z0-9_-]{43}$/.test(t.ledgerDigest??'')||!Number.isSafeInteger(t.expiresAt)||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(t.id??'')||!/^[a-f0-9]{64}$/.test(t.digest??''))throw Error('Invalid reconciliation envelope or adapter');
      const proof=async()=>{
        const p=await authorizeReconciliation(Object.freeze({...t}));
        if(p?.state==='not-started')return p;
        if(p?.state==='start-recorded'&&p.targetNodeId===pin.nodeId&&Number.isSafeInteger(p.epoch)&&p.epoch>=1&&p.epoch<=t.epoch&&Number.isSafeInteger(p.recordedAt))return p;
        throw Error('Task reconciliation authority refused');
      };
      const previous=await proof();
      const receipt=await lookup(t,t.digest);
      const current=await proof();
      // A start record is immutable. An inconsistent response cannot
      // downgrade previously observed start evidence to "unknown".
      if(previous.state==='start-recorded'&&(current.state!=='start-recorded'||current.epoch!==previous.epoch||current.recordedAt!==previous.recordedAt))return {state:'uncertain'};
      if(current.state==='not-started')return {state:receipt?'uncertain':'unknown'};
      if(!receipt)return {state:'uncertain'};
      if(receipt.epoch!==current.epoch)return {state:'uncertain'};
      return view(receipt);
    });},
    reserve(t){const task=structuredClone(t);return serial(async()=>{
      const digest=validate(task);await gate(task);const m=await retire();
      if(retireBoundTasks&&task.publicGrantHash!==undefined&&(!validDceRemoteTaskTime(task,clock())||dceRemoteTaskIssuedAt(task.id)<=(m.retiredBefore??-1)))return {state:'expired'};
      const existing=await lookup(task,digest);if(existing)return view(existing);
      if(task.expiresAt<=clock())return {state:'expired'};
      const r={version:1,...pin,id:task.id,digest,state:'started',epoch:task.epoch};
      if(Object.keys(m.index).length>=capacity)throw Error('Receipt capacity reached; safe retention required');
      // Index first. A crash between index and receipt publication blocks
      // execution rather than making a previously admitted ID look new.
      await replace(manifest,{...m,index:{...m.index,[task.id]:digest}});
      // Persist before allowing any effect; never recreate a missing store.
      await publishNewPrivateFile(filename(task.id),r);await storage.flush();
      // Recheck after disk I/O; if authority changed, preserve uncertainty.
      await gate(task);if(task.expiresAt<=clock())return {state:'uncertain'};
      // Independent atomic start is required even after total local state
      // loss. A refused/ambiguous response cannot authorize an effect.
      if(await claimStart(Object.freeze({...task}))!==true)return {state:'uncertain'};
      await gate(task);if(task.expiresAt<=clock())return {state:'uncertain'};
      const reservation=randomUUID();owned.set(task.id,reservation);return {state:'reserved',reservation};
    });},
    complete(t,reservation,result){const task=structuredClone(t);return serial(async()=>{
      const digest=validate(task);if(typeof result!=='string'||Buffer.byteLength(result)>WSS_MAX_RESPONSE_BODY||owned.get(task.id)!==reservation||typeof reservation!=='string')throw Error('Task completion refused');
      const r=await lookup(task,digest);if(r?.state!=='started')throw Error('Task completion conflict');
      // Local result recording is allowed after losing Core; delivery to a
      // successor is a separate authenticated reconciliation operation.
      await replace(filename(task.id),{...r,state:'completed',result});
      owned.delete(task.id);return {state:'completed',result};
    });},
    abandon(t,reservation){const task=structuredClone(t);return serial(async()=>{validate(task);if(owned.get(task.id)===reservation)owned.delete(task.id);});},
    close(){if(closing)return closing;closed=true;closing=queue.then(async()=>{owned.clear();await release();});return closing;}
  });
}
