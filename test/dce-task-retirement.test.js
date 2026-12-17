import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {newNetworkIdentity,newNodeId} from '../src/network-identity.js';
import {dceTaskSubmission,dcePublicGrantHash,newDceRemoteTaskId,dceRemoteTaskIssuedAt,validDceRemoteTaskTime,DCE_TASK_RETENTION_MS} from '../src/dce-task-identity.js';
import {createDceTaskSqlStore} from '../src/dce-task-sql-store.js';
import {openDceTaskReceipts} from '../src/dce-task-receipts.js';

function fixture(){const net=newNetworkIdentity(),identity={networkId:net.networkId,ownerId:net.ownerId,nodeId:newNodeId()},now=1_800_000_000_000;return {identity,now,task:(at=now)=>({id:newDceRemoteTaskId(at),networkId:net.networkId,targetNodeId:identity.nodeId,coreNodeId:net.coreNodeId,epoch:1,expiresAt:at+20000,payload:'fixture',publicGrantHash:dcePublicGrantHash('fixture')})};}

test('bound task ID has immutable lifetime and full existing WSS body capacity',()=>{
  const f=fixture(),t=f.task();assert.equal(dceRemoteTaskIssuedAt(t.id),f.now);assert.equal(validDceRemoteTaskTime(t,f.now),true);
  assert.equal(validDceRemoteTaskTime(t,f.now+21000),false);assert.throws(()=>dceTaskSubmission({...t,expiresAt:f.now+26000}));assert.throws(()=>dceTaskSubmission({...t,id:randomUUID()}));
  assert.doesNotThrow(()=>dceTaskSubmission({...t,payload:'x'.repeat(64*1024)}));assert.throws(()=>dceTaskSubmission({...t,payload:'x'.repeat(64*1024+1)}));
});

test('durable SQL retirement deletes only expired time-bound metadata and never rolls cutoff back',()=>{
  const db=new DatabaseSync(':memory:');try{
    const sql={exec(statement,...params){const prepared=db.prepare(statement);return /^SELECT\b/i.test(statement)?prepared.all(...params):(prepared.run(...params),[]);}};
    const s=createDceTaskSqlStore({sql}),f=fixture(),old=dceTaskSubmission(f.task()),fresh=dceTaskSubmission(f.task(f.now+DCE_TASK_RETENTION_MS+60000));
    const legacy={...old,id:randomUUID()};s.insert(old.id,old);s.insertStart(old.id,{epoch:1});s.insertPayload(old.id,{encrypted:true});s.insert(legacy.id,legacy);s.insert(fresh.id,fresh);
    const cutoff=s.retire(f.now+DCE_TASK_RETENTION_MS+60000);assert.ok(cutoff>=f.now);assert.equal(s.get(old.id),null);assert.equal(s.getStart(old.id),null);assert.equal(s.getPayload(old.id),null);assert.deepEqual(s.get(legacy.id),legacy);assert.deepEqual(s.get(fresh.id),fresh);assert.equal(s.retire(f.now),cutoff);assert.ok(dceRemoteTaskIssuedAt(old.id)<=cutoff);assert.equal(s.count(),2);
    const reopened=createDceTaskSqlStore({sql});assert.equal(reopened.retire(f.now),cutoff);
  }finally{db.close();}
});

test('target receipt retirement remains fail closed after reopen and clock rollback',{skip:process.platform==='win32'},async t=>{
  const f=fixture(),directory=await mkdtemp(path.join(tmpdir(),'dce-retirement-'));let store,now=f.now,starts=0;
  t.after(async()=>{await store?.close();await rm(directory,{recursive:true,force:true});});
  const options={directory,identity:f.identity,retireBoundTasks:true,clock:()=>now,authorize:async()=>true,claimStart:async()=>{starts++;return true;}};
  store=await openDceTaskReceipts({...options,initialize:true});const old=f.task(),r=await store.reserve(old);assert.equal(r.state,'reserved');await store.complete(old,r.reservation,'finished');
  now+=DCE_TASK_RETENTION_MS+60000;const fresh=f.task(now),p=await store.reserve(fresh);assert.equal(p.state,'reserved');await store.complete(fresh,p.reservation,'next');
  const index=JSON.parse(await readFile(path.join(directory,'task-receipts.json'),'utf8'));assert.equal(index.index[old.id],undefined);assert.ok(index.retiredBefore>=f.now);await assert.rejects(readFile(path.join(directory,'task-'+old.id+'.json')),e=>e.code==='ENOENT');
  await store.close();now=f.now;store=await openDceTaskReceipts(options);assert.deepEqual(await store.reserve(old),{state:'expired'});await assert.rejects(store.inspect(old),/retired/);assert.equal(starts,2);
});
