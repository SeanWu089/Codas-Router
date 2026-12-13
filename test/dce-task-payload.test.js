import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {newNetworkIdentity,newNodeId} from '../src/network-identity.js';
import {dceTaskSubmission} from '../src/dce-task-identity.js';
import {newDceRecoveryKeyPair,sealDceTaskPayload,openDceTaskPayload,validDceTaskPayload} from '../src/dce-recovery-envelope.js';

test('task payload recovers only at the pinned target, never at a replacement Core',()=>{
  const net=newNetworkIdentity(),target=newNodeId(),keys=newDceRecoveryKeyPair(),other=newDceRecoveryKeyPair();
  const task={id:randomUUID(),networkId:net.networkId,targetNodeId:target,expiresAt:Date.now()+60000,payload:'synthetic task \u0000 \ud800'};
  const submission=dceTaskSubmission(task),keyFingerprint=createHash('sha256').update(keys.publicKey).digest('base64url');
  const envelope=sealDceTaskPayload({task,targetPublicKey:keys.publicKey,keyFingerprint});
  assert.equal(validDceTaskPayload(envelope,keyFingerprint),true);
  assert.equal(JSON.stringify(envelope).includes('synthetic task'),false);
  const open=(overrides={})=>openDceTaskPayload({submission,envelope,localPrivateKey:keys.privateKey,nodeId:target,...overrides});
  assert.equal(open(),task.payload);
  assert.throws(()=>open({localPrivateKey:other.privateKey}));
  assert.throws(()=>open({nodeId:newNodeId()}));
  assert.throws(()=>open({submission:{...submission,id:randomUUID()}}));
  assert.throws(()=>open({submission:{...submission,expiresAt:submission.expiresAt+1}}));
  const damaged=Buffer.from(envelope.ciphertext,'base64url');damaged[13]^=1;
  assert.throws(()=>open({envelope:{...envelope,ciphertext:damaged.toString('base64url')}}));
  assert.throws(()=>sealDceTaskPayload({task,targetPublicKey:other.publicKey,keyFingerprint}));
});
