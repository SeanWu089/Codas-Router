import test from 'node:test';
import assert from 'node:assert/strict';
import {DceEnrollmentReview} from '../src/dce-enrollment-review.js';
import {randomBytes,randomUUID} from 'node:crypto';
import {newNodeId} from '../src/network-identity.js';

const fingerprint=()=>randomBytes(32).toString('base64url');
const context=()=>({networkId:randomUUID(),revision:1,manifestDigest:fingerprint()});
const candidate=(platform='win32')=>({nodeId:newNodeId(),label:'Fixture device',platform,publicFingerprint:fingerprint(),requestedRole:platform==='android'?'observer':'core-candidate'});
const confirm=(queue,r,base)=>queue.decide({id:r.id,requestDigest:r.requestDigest,decision:'confirm-review',currentContext:base});

test('explicit review preserves the proposal, never creates an authorization',()=>{
  const queue=new DceEnrollmentReview(),base=context(),device=candidate();
  const r=queue.request(device,base);assert.equal(r.status,'pending');assert.equal(queue.request(device,base).id,r.id);
  r.device.label='changed copy';device.label='changed input';
  assert.equal(queue.list()[0].device.label,'Fixture device');
  const reviewed=confirm(queue,r,base);assert.equal(reviewed.status,'review-confirmed');assert.equal(reviewed.productionAuthorization,false);assert.equal(reviewed.executionEnabled,false);
  assert.throws(()=>confirm(queue,r,base));assert.equal(queue.withdraw(r).status,'withdrawn');assert.throws(()=>confirm(queue,r,base));
  assert.equal(new DceEnrollmentReview().list().length,0);
});
test('changed revision, tampering, rejection and timeout cannot confirm a proposal',()=>{
  let now=10000;const queue=new DceEnrollmentReview({clock:()=>now,ttlMs:1000}),base=context();
  const r=queue.request(candidate(),base);
  assert.throws(()=>confirm(queue,{...r,requestDigest:fingerprint()},base));
  assert.throws(()=>confirm(queue,r,{...base,revision:2}));assert.equal(queue.list()[0].status,'stale');
  const other=queue.request(candidate(),base);
  assert.equal(queue.decide({id:other.id,requestDigest:other.requestDigest,decision:'reject-review',currentContext:base}).status,'rejected');assert.throws(()=>confirm(queue,other,base));
  const expiring=queue.request(candidate(),base);now+=1000;assert.throws(()=>confirm(queue,expiring,base));assert.equal(queue.list().find(x=>x.id===expiring.id).status,'expired');
});
test('invalid role, conflicting identity, and unexpected credential fields fail closed',()=>{
  const queue=new DceEnrollmentReview(),base=context(),device=candidate();
  queue.request(device,base);
  assert.throws(()=>queue.request({...device,label:'changed'},base));
  assert.throws(()=>queue.request({...candidate(),publicFingerprint:device.publicFingerprint},base));
  assert.throws(()=>queue.request({...device,privateKey:'not accepted'},base));
  assert.throws(()=>queue.request({...candidate('android'),requestedRole:'core'},base));
  assert.throws(()=>queue.request({...candidate(),label:'\u202e disguised'},base));
  assert.equal(queue.request(candidate('android'),base).device.requestedRole,'observer');
});
test('Android may request review as a Core candidate without granting membership or execution',()=>{
  const queue=new DceEnrollmentReview(),base=context();
  const r=queue.request({...candidate('android'),requestedRole:'core-candidate'},base);
  assert.equal(r.device.requestedRole,'core-candidate');
  const reviewed=confirm(queue,r,base);
  assert.equal(reviewed.productionAuthorization,false);
  assert.equal(reviewed.executionEnabled,false);
});
test('bounded pending queue cannot be silently overwritten',()=>{
  const queue=new DceEnrollmentReview(),base=context();
  const first=queue.request(candidate(),base);for(let i=1;i<128;i++)queue.request(candidate(),base);
  assert.throws(()=>queue.request(candidate(),base));queue.withdraw(first);assert.equal(queue.request(candidate(),base).status,'pending');assert.equal(queue.list().length,128);
});
