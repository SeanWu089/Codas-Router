import test from 'node:test';
import assert from 'node:assert/strict';
import { projectNetworkRoles } from '../src/network-role-preview.js';

const mac = {id:'fixture-mac', platform:'darwin', online:true, coreEligible:true};
const pc = {id:'fixture-pc', platform:'win32', online:true, coreEligible:true};
const phone = {id:'fixture-phone', platform:'android', online:true, coreEligible:false};
const lease = (memberId, epoch, expiresAt) => ({memberId,epoch,expiresAt});
const view = (members, snapshot, now) => projectNetworkRoles({members,lease:snapshot,now});

test('the observed live lease, not device ordering, determines the displayed core', () => {
  const result = view([pc,mac,phone], lease(mac.id,1,30),10);
  assert.equal(result.observedCore,mac.id);
  assert.equal(result.members.filter(m=>m.role==='core').length,1);
  assert.equal(result.previewOnly,true);
  assert.equal(result.productionAuthorization,false);
});

test('expired lease leaves the preview without a core; no implicit promotion', () => {
  assert.equal(view([mac,pc,phone],lease(mac.id,1,30),30).observedCore,null);
  assert.equal(view([{...mac,online:false},pc,phone],null,31).observedCore,null);
});

test('an externally supplied successor snapshot stays selected after predecessor rejoins', () => {
  const successor = lease(pc.id,2,60);
  assert.equal(view([{...mac,online:false},pc,phone],successor,35).observedCore,pc.id);
  assert.equal(view([mac,pc,phone],successor,36).observedCore,pc.id);
});

test('unknown, offline and observer-only lease holders do not appear as core', () => {
  assert.equal(view([mac,pc,phone],lease('unknown',1,30),10).observedCore,null);
  assert.equal(view([{...mac,online:false},pc,phone],lease(mac.id,1,30),10).observedCore,null);
  const result=view([mac,pc,{...phone,coreEligible:true}],lease(phone.id,1,30),10);
  assert.equal(result.observedCore,null);
  assert.equal(result.members[2].coreEligible,false);
});

test('invalid or ambiguous snapshots are rejected', () => {
  assert.throws(()=>view([mac,mac],null,10));
  assert.throws(()=>view([mac],lease(mac.id,0,30),10));
  assert.throws(()=>view([mac],null,NaN));
  assert.throws(()=>view([{...mac,online:'true'}],null,10));
});
