import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {generateKeyPairSync,sign} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {newNetworkIdentity,newNodeId} from '../src/network-identity.js';
import {createOwnerRequest,issueOwnerDecision,acceptOwnerDecision,currentOwnerAuthorization,ownerDecisionDigest,OWNER_GRANT_UNTIL_REVOKED} from '../src/dce-owner-authorization.js';
import {createOwnerAuthorizationAuthority} from '../src/dce-owner-authorization-authority.js';

test('transactional authority consumes the authenticated request, persists revocation and rejects stale decisions',async t=>{
  const tmp=await mkdtemp(path.join(os.tmpdir(),'dce-owner-sql-'));
  let db;
  t.after(async()=>{db?.close();await rm(tmp,{recursive:true,force:true});});
  const file=path.join(tmp,'authority.sqlite');
  const n=newNetworkIdentity(),identity={networkId:n.networkId,ownerId:n.ownerId,nodeId:n.coreNodeId};
  const other={...identity,nodeId:newNodeId()};
  const issuer='https://fixture.example.test',platform='win32',roots=['C:\\Users\\Fixture\\Desktop'];
  const key=generateKeyPairSync('ed25519');
  const ownerPublicKey=key.publicKey.export({type:'spki',format:'der'}).toString('base64url');
  const ownerContext={},targetContext={},otherContext={},untrustedContext={};
  let now=1800000000000,removed=false,local=null;
  const clock=()=>now;
  const lookupMember=id=>id===identity.nodeId?{...identity,issuer,platform,admitted:!removed,revoked:removed}:
    id===other.nodeId?{...other,issuer,platform,admitted:true,revoked:false}:null;
  const resolveMember=context=>context===targetContext?lookupMember(identity.nodeId):context===otherContext?lookupMember(other.nodeId):null;
  const resolveOwner=context=>context===ownerContext?{...identity,issuer,ownerPublicKey,confirmedOwner:true}:null;
  function openAuthority(){
    db=new DatabaseSync(file);
    const storage={
      sql:{exec:(sql,...args)=>db.prepare(sql).all(...args)},
      transactionSync:change=>{db.exec('BEGIN IMMEDIATE');try{const result=change();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}}
    };
    return createOwnerAuthorizationAuthority({storage,...identity,issuer,ownerPublicKey,resolveMember,lookupMember,resolveOwner,clock});
  }
  let authority=openAuthority();
  const request=()=>createOwnerRequest({identity,issuer,platform,roots,clock});
  const signer={publicKey:async()=>ownerPublicKey,sign:async bytes=>sign(null,bytes,key.privateKey).toString('base64url')};
  const issue=(r,extra={})=>issueOwnerDecision({request:r,operation:'approve',roots,expiresAt:now+86400000,ownerPublicKey,signer,clock,
    authorizeRequest:async q=>authority.pendingRequests(ownerContext).some(p=>p.requestId===q.requestId),
    authorizeTarget:async(_,digest)=>authority.ownerCurrent(ownerContext,identity.nodeId)?.digest===digest,
    confirm:async()=>true,...extra});
  const store={load:async()=>local,compareAndSwap:async(expected,next)=>{if((local?ownerDecisionDigest(local,ownerPublicKey):null)!==expected)return false;local=next;return true;}};
  const accept=packet=>acceptOwnerDecision({packet,identity,issuer,platform,ownerPublicKey,localRoots:roots,store,clock});
  const current=()=>currentOwnerAuthorization({identity,issuer,platform,ownerPublicKey,localRoots:roots,store,clock,latestDigest:async()=>authority.current(targetContext)?.digest});
  const r=request();
  assert.throws(()=>authority.submitRequest(otherContext,r));
  assert.throws(()=>authority.submitRequest(untrustedContext,r));
  assert.equal(authority.submitRequest(targetContext,r).idempotent,false);
  assert.equal(authority.submitRequest(targetContext,r).idempotent,true);
  assert.throws(()=>authority.pendingRequests(targetContext));
  const p=await issue(r);
  assert.throws(()=>authority.publishDecision(targetContext,p));
  removed=true;
  assert.throws(()=>authority.publishDecision(ownerContext,p));
  removed=false;
  assert.equal(authority.publishDecision(ownerContext,p).sequence,1);
  assert.equal(authority.publishDecision(ownerContext,p).idempotent,true);
  assert.throws(()=>authority.submitRequest(targetContext,r));
  assert.equal(authority.pendingRequests(ownerContext).length,0);
  assert.equal(authority.current(otherContext),null);
  await accept(p);assert.ok(await current());
  const next=request();authority.submitRequest(targetContext,next);
  const renewal=await issue(next,{operation:'renew',previous:p,expiresAt:OWNER_GRANT_UNTIL_REVOKED});
  authority.publishDecision(ownerContext,renewal);assert.equal(await current(),null);
  await accept(renewal);assert.ok(await current());
  now+=3650*86400000;assert.ok(await current());
  db.close();db=undefined;authority=openAuthority();assert.ok(await current());
  // Owner can revoke a disconnected or removed target; no Core privilege.
  removed=true;
  assert.throws(()=>authority.ownerCurrent(targetContext,identity.nodeId));
  const revoke=await issue(undefined,{operation:'revoke',previous:authority.ownerCurrent(ownerContext,identity.nodeId).packet});
  authority.publishDecision(ownerContext,revoke);removed=false;
  assert.equal(await current(),null);
  await accept(revoke);assert.equal(await current(),null);
  assert.throws(()=>authority.publishDecision(ownerContext,p));
  db.close();db=undefined;authority=openAuthority();
  assert.equal(authority.current(targetContext).sequence,3);
  assert.deepEqual(authority.decisionsAfter(targetContext,1),[renewal,revoke]);
  assert.equal(await current(),null);
});
