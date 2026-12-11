import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createPublicKey,randomBytes} from 'node:crypto';
import {newNetworkIdentity} from '../src/network-identity.js';
import {newDceOwnerSigningKeys,approveDceJournalRevision} from '../src/dce-journal-approval.js';
import {newDceRecoveryKeyPair} from '../src/dce-recovery-envelope.js';
import {applyDceJournalAction} from '../src/dce-journal-transition.js';
import {issueExistingDeviceProfile} from '../src/dce-production-issuer.js';

const hash=(v,e='hex')=>createHash('sha256').update(v).digest(e);
function fixture(){
  const owner=newDceOwnerSigningKeys(),net=newNetworkIdentity(),key=newDceRecoveryKeyPair();
  const nodeId=net.coreNodeId,issuer='https://example.test';
  const trust={version:1,networkId:net.networkId,ownerId:net.ownerId,ownerPublicKey:owner.publicKey,issuer};
  const ledger={version:2,networkId:net.networkId,ownerId:net.ownerId,revision:1,nodes:[{nodeId,label:'Synthetic',platform:'win32',credentialHash:hash(randomBytes(32),'base64url'),coreAllowed:true,revoked:false}]};
  const packet=approveDceJournalRevision({ledger,recipientPublicKeys:{[nodeId]:key.publicKey},ownerPrivateKey:owner.privateKey});
  const config={networkId:net.networkId,ownerId:net.ownerId,ownerPublicKey:owner.publicKey,domain:issuer,bootstrapNodeId:nodeId};
  const journal=applyDceJournalAction({action:'bootstrap',actor:nodeId,packet,config,now:1000}).state;
  const approvedDevice={version:1,approved:true,platform:'win32',nodeId,legacyDeviceId:'synthetic-legacy',
    publicKey:key.publicKey,authVerifier:hash(randomBytes(32)),port:18765,executionRoots:['C:\\Demo\\Fixture']};
  const publicKeyPem=createPublicKey({key:Buffer.from(owner.publicKey,'base64url'),type:'spki',format:'der'}).export({format:'pem',type:'spki'});
  const publicAuth={version:1,issuer,keys:[{id:'fixture-key',publicKeyPem}],allowedSubjects:['fixture-user'],revocationMode:'online-v1'};
  return {trust,journal,verifiers:{[nodeId]:approvedDevice.authVerifier},approvedDevice,publicAuth,ownerPrivateKey:owner.privateKey,clock:()=>1000000};
}
test('owner signs a committed existing eligible device without altering authority',()=>{
  const input=fixture(),before=JSON.stringify(input.journal);
  const bundle=issueExistingDeviceProfile(input);
  assert.equal(bundle.payload.nodeId,input.approvedDevice.nodeId);
  assert.deepEqual(bundle.payload.packet,input.journal.committed);
  assert.equal(bundle.payload.epoch,input.journal.election.authority.epoch);
  assert.equal(bundle.payload.expiresAt,4600000);
  assert.equal(JSON.stringify(input.journal),before);
  assert.equal(Object.hasOwn(bundle.payload,'privateKey'),false);
});
test('owner issuance refuses pending journal, unregistered device, changed verifier or recovery key',()=>{
  const f=fixture();
  assert.throws(()=>issueExistingDeviceProfile({...f,journal:{...f.journal,pendingPacket:{}}}));
  assert.throws(()=>issueExistingDeviceProfile({...f,verifiers:{}}));
  assert.throws(()=>issueExistingDeviceProfile({...f,approvedDevice:{...f.approvedDevice,authVerifier:'a'.repeat(64)}}));
  assert.throws(()=>issueExistingDeviceProfile({...f,approvedDevice:{...f.approvedDevice,publicKey:newDceRecoveryKeyPair().publicKey}}));
  assert.throws(()=>issueExistingDeviceProfile({...f,approvedDevice:{...f.approvedDevice,approved:false}}));
  assert.throws(()=>issueExistingDeviceProfile({...f,approvedDevice:{...f.approvedDevice,executionRoots:['C:\\Demo\\..\\Elsewhere']}}));
  assert.throws(()=>issueExistingDeviceProfile({...f,ownerPrivateKey:newDceOwnerSigningKeys().privateKey}));
  assert.throws(()=>issueExistingDeviceProfile({...f,journal:{...f.journal,committed:{...f.journal.committed,signature:'bad'}}}));
});
