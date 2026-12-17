import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {mkdtemp,realpath,rm,mkdir,unlink,writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {newNetworkIdentity} from '../src/network-identity.js';
import {verifyWorkspaceGrant} from '../src/dce-workspace-grant.js';
import {MAX_GRANT_MS,createOwnerRequest,ownerRequestBytes,issueOwnerDecision,verifyOwnerDecision,ownerDecisionDigest,acceptOwnerDecision,currentOwnerAuthorization,issueLegacyWorkspaceGrant} from '../src/dce-owner-authorization.js';
import {createOwnerAuthorizationStore} from '../src/dce-owner-authorization-store.js';

function fixture(platform='darwin',roots=platform==='win32'?['C:\\Users\\Fixture\\Desktop']:['/fixture/workspace']){
  const net=newNetworkIdentity(),identity={networkId:net.networkId,ownerId:net.ownerId,nodeId:net.coreNodeId};
  const key=generateKeyPairSync('ed25519'),ownerPublicKey=key.publicKey.export({type:'spki',format:'der'}).toString('base64url');
  const issuer='https://fixture.example.test';
  let now=1800000000000,packet=null,latest=null,consent=true,verified=true,signs=0,conflict=false;
  const clock=()=>now;
  const signer={publicKey:async()=>ownerPublicKey,sign:async bytes=>{signs++;return sign(null,bytes,key.privateKey).toString('base64url');}};
  const confirm=async review=>{assert.equal(review.nodeId,identity.nodeId);assert.ok(review.permissionWarning);return consent;};
  const authorizeRequest=async r=>verified&&r.nodeId===identity.nodeId;
  const authorizeTarget=async(r,d)=>verified&&r.nodeId===identity.nodeId&&d===latest;
  const store={load:async()=>packet,compareAndSwap:async(expected,next)=>{if(conflict||(packet?ownerDecisionDigest(packet,ownerPublicKey):null)!==expected)return false;packet=next;return true;}};
  const request=()=>createOwnerRequest({identity,issuer,platform,roots,clock});
  const issue=(extra={})=>issueOwnerDecision({request:request(),operation:'approve',roots,expiresAt:now+86400000,ownerPublicKey,signer,confirm,authorizeRequest,authorizeTarget,clock,...extra});
  const accept=(p,extra={})=>acceptOwnerDecision({packet:p,identity,issuer,platform,ownerPublicKey,localRoots:roots,store,clock,...extra});
  const current=extra=>currentOwnerAuthorization({identity,issuer,platform,ownerPublicKey,localRoots:roots,store,latestDigest:async()=>latest,clock,...extra});
  return {identity,issuer,platform,roots,ownerPublicKey,signer,clock,request,issue,accept,current,confirm,authorizeRequest,
    publish(p){latest=ownerDecisionDigest(p,ownerPublicKey);},advance(ms){now+=ms;},setConsent(v){consent=v;},setVerified(v){verified=v;},setConflict(v){conflict=v;},get signs(){return signs;}};
}
for(const platform of ['darwin','win32','android']){
  test(platform+' uses the same owner authorization protocol, including offline-target revoke and anti-rollback',async()=>{
    const f=fixture(platform),r=f.request();
    assert.deepEqual(ownerRequestBytes(r),ownerRequestBytes(Object.fromEntries(Object.entries(r).reverse())));
    const p=await f.issue({request:r});
    assert.equal(verifyOwnerDecision(p,f.ownerPublicKey).sequence,1);
    assert.equal(await f.current(),null);
    assert.equal((await f.accept(p)).sequence,1);f.publish(p);
    assert.deepEqual((await f.current()).roots,f.roots);
    assert.equal((await f.accept(p)).idempotent,true);
    const renew=await f.issue({operation:'renew',previous:p});
    f.publish(renew);assert.equal(await f.current(),null);
    assert.equal((await f.accept(renew)).sequence,2);
    assert.equal((await f.current()).sequence,2);
    f.advance(16*60000);
    const revoked=await f.issue({operation:'revoke',previous:renew,request:undefined,authorizeRequest:async()=>false});
    f.publish(revoked);assert.equal(await f.current(),null);
    await f.accept(revoked);assert.equal(await f.current(),null);
    await assert.rejects(f.accept(p),/SEQUENCE/);
    await assert.rejects(f.accept(renew),/SEQUENCE/);
    await assert.rejects(f.issue({operation:'renew',previous:revoked}),/SEQUENCE/);
    const reapproved=await f.issue({previous:revoked});
    assert.equal((await f.accept(reapproved)).sequence,4);f.publish(reapproved);
    assert.equal((await f.current()).sequence,4);
    f.advance(86400000);assert.equal(await f.current(),null);
  });
}
test('unverified request, wrong owner, declined approval, scope expansion and expiry never sign',async()=>{
  const f=fixture(),other=fixture();
  f.setVerified(false);await assert.rejects(f.issue(),/REQUEST_UNVERIFIED/);
  f.setVerified(true);f.setConsent(false);await assert.rejects(f.issue(),/CONSENT_REQUIRED/);
  f.setConsent(true);await assert.rejects(f.issue({signer:other.signer}),/SIGNER_MISMATCH/);
  await assert.rejects(f.issue({roots:['/outside']}));
  await assert.rejects(f.issue({expiresAt:f.clock()+MAX_GRANT_MS+1}));
  const old=f.request();f.advance(16*60000);await assert.rejects(f.issue({request:old}),/REQUEST_UNVERIFIED/);
  assert.equal(f.signs,0);
});
test('target rejects tampering, wrong node, missing local consent scope, stale authority and conflicting write',async()=>{
  const f=fixture(),p=await f.issue();
  const forged=structuredClone(p);forged.decision.expiresAt++;
  await assert.rejects(f.accept(forged),/SIGNATURE_INVALID/);
  await assert.rejects(f.accept(p,{identity:fixture().identity}));
  await assert.rejects(f.accept(p,{localRoots:[]}));
  f.setConflict(true);await assert.rejects(f.accept(p),/CONCURRENT_UPDATE/);
  f.setConflict(false);await f.accept(p);f.publish(p);
  assert.equal(await f.current({latestDigest:async()=>{throw Error('offline')}}),null);
  assert.equal(await f.current({localRoots:[]}),null);
  assert.ok(await f.current());
});
test('legacy issuance preserves the installed V1 verifier and requires explicit approval',async t=>{
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'dce-owner-v1-')));t.after(()=>rm(root,{recursive:true,force:true}));
  const f=fixture(process.platform==='win32'?'win32':'darwin',[root]);
  const request={version:1,profile:'workspace-lite-v1',...f.identity,issuer:f.issuer,roots:[root],expiresAt:f.clock()+86400000};
  const opts={request,ownerPublicKey:f.ownerPublicKey,signer:f.signer,authorizeRequest:f.authorizeRequest,confirm:f.confirm,clock:f.clock};
  f.setConsent(false);await assert.rejects(issueLegacyWorkspaceGrant(opts),/CONSENT_REQUIRED/);
  f.setConsent(true);
  const grant=await issueLegacyWorkspaceGrant(opts);
  assert.deepEqual(await verifyWorkspaceGrant({grant,identity:f.identity,issuer:f.issuer,ownerPublicKey:f.ownerPublicKey,localRoots:[root],clock:f.clock}),{roots:[root],expiresAt:request.expiresAt});
});

test('protected append-only decision log survives restart, rejects forks and missing sequence',async t=>{
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'dce-owner-log-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  // This test uses the POSIX private directory adapter. Windows ACL
  // conformance is separately required before release.
  if(process.platform==='win32'){t.skip('Requires native Windows ACL fixture adapter');return;}
  const directory=path.join(root,'auth');await mkdir(directory,{mode:0o700});
  const f=fixture('darwin',[root]);
  const opts={directory,identity:f.identity,issuer:f.issuer,platform:f.platform,ownerPublicKey:f.ownerPublicKey};
  const a=createOwnerAuthorizationStore(opts),b=createOwnerAuthorizationStore(opts);
  const p=await f.issue();
  assert.equal(await a.load(),null);
  assert.equal(await a.compareAndSwap(null,p),true);
  assert.deepEqual(await b.load(),p);
  const r=await f.issue({operation:'renew',previous:p});
  const fork=await f.issue({operation:'renew',previous:p,expiresAt:f.clock()+90000000});
  const expected=ownerDecisionDigest(p,f.ownerPublicKey);
  const outcomes=await Promise.all([a.compareAndSwap(expected,r),b.compareAndSwap(expected,fork)]);
  assert.equal(outcomes.filter(Boolean).length,1);
  const winner=await createOwnerAuthorizationStore(opts).load();
  assert.equal(winner.decision.sequence,2);
  assert.equal(await a.compareAndSwap(null,p),false);
  f.publish(winner);
  const revoked=await f.issue({operation:'revoke',previous:winner});
  assert.equal(await a.compareAndSwap(ownerDecisionDigest(winner,f.ownerPublicKey),revoked),true);
  assert.equal((await b.load()).decision.operation,'revoke');
  await unlink(path.join(directory,'workspace-owner-decision-2.json'));
  await assert.rejects(b.load(),/CHAIN_INVALID/);
  // Replacing the last record by an unsigned payload must not resurrect scope.
  await writeFile(path.join(directory,'workspace-owner-decision-2.json'),'{}',{mode:0o600});
  await assert.rejects(b.load());
});

test('parent scope needs a fresh explicit replacement, never renewal or implicit union',async()=>{
  const f=fixture('darwin',['/fixture/Desktop/project']);
  const first=await f.issue();f.publish(first);await f.accept(first);
  const roots=['/fixture/Desktop'];
  const request=createOwnerRequest({...f,roots});
  const change={previous:first,request,roots,operation:'replace'};
  await assert.rejects(f.issue({...change,operation:'renew'}),/SEQUENCE/);
  await assert.rejects(f.issue({...change,operation:'approve'}),/SEQUENCE/);
  await assert.rejects(f.issue({...change,request:createOwnerRequest({...f,roots:[...roots,'/fixture/other']})}),/SEQUENCE/);
  f.setConsent(false);
  await assert.rejects(f.issue(change),/CONSENT_REQUIRED/);
  assert.equal(f.signs,1);assert.deepEqual((await f.current()).roots,f.roots);
  f.setConsent(true);
  const packet=await f.issue(change);
  f.publish(packet);
  assert.equal(await f.current(),null);
  await assert.rejects(f.accept(packet));
  await f.accept(packet,{localRoots:roots});
  assert.deepEqual((await f.current({localRoots:roots})).roots,roots);
  await assert.rejects(f.accept(first),/SEQUENCE/);
  const revoked=await f.issue({previous:packet,operation:'revoke'});
  await assert.rejects(f.issue({...change,previous:revoked,request:createOwnerRequest({...f,roots})}),/SEQUENCE/);
});
