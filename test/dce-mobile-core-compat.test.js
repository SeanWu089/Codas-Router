import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {newNetworkIdentity,newNodeId} from '../src/network-identity.js';
import {newDceOwnerSigningKeys,approveDceJournalRevision,verifyDceJournalApproval} from '../src/dce-journal-approval.js';
import {newDceRecoveryKeyPair,openDceRecoveryEnvelope} from '../src/dce-recovery-envelope.js';
import {validateDceLedgerSuccessor,dceLedgerManifest} from '../src/dce-membership-ledger.js';
import {classifyDceNode} from '../src/dce-node-lifecycle.js';

test('desktop decodes owner-approved three-node successor and Android can contend without OS exclusion',()=>{
  const n=newNetworkIdentity(),mac=n.coreNodeId,windows=newNodeId(),android=newNodeId();
  const identity={networkId:n.networkId,ownerId:n.ownerId};
  const nodes=[mac,windows,android].map((nodeId,i)=>({nodeId,label:['Mac','Windows','Phone'][i],platform:['darwin','win32','android'][i],credentialHash:createHash('sha256').update(nodeId).digest('base64url'),coreAllowed:true,revoked:false}));
  const previous={version:2,...identity,revision:1,nodes:nodes.slice(0,2)};
  const successor={...previous,revision:2,nodes};
  assert.equal(validateDceLedgerSuccessor(previous,successor).nodes.length,3);
  const owner=newDceOwnerSigningKeys(),keys=Object.fromEntries(nodes.map(({nodeId})=>[nodeId,newDceRecoveryKeyPair()]));
  const packet=approveDceJournalRevision({ledger:successor,previous,ownerPrivateKey:owner.privateKey,recipientPublicKeys:Object.fromEntries(nodes.map(({nodeId})=>[nodeId,keys[nodeId].publicKey]))});
  assert.equal(verifyDceJournalApproval({packet,ownerPublicKey:owner.publicKey,...identity}),true);
  for(const nodeId of [mac,windows,android]){
    const ledger=openDceRecoveryEnvelope({envelope:packet.envelope,manifest:packet.manifest,nodeId,localPrivateKey:keys[nodeId].privateKey});
    assert.equal(ledger.nodes.length,3);
    assert.ok(dceLedgerManifest(ledger).eligible.includes(android));
  }
  const manifest=dceLedgerManifest(successor);
  const status={protocol:2,...identity,epoch:70,latest:manifest,acknowledged:[mac,windows,android],leaderNodeId:null,leaseExpiresAt:0,pending:null};
  const options={identity:{...identity,nodeId:android},ledger:successor,status,durableState:true,localConsent:true,runtimeReady:true,now:1000};
  assert.equal(classifyDceNode(options).mayContend,true);
  assert.equal(classifyDceNode({...options,runtimeReady:false}).mayContend,false);
  assert.equal(classifyDceNode({...options,localConsent:false}).mayContend,false);
  assert.equal(classifyDceNode({...options,status:{...status,leaderNodeId:mac,leaseExpiresAt:5000}}).mayContend,false);
  assert.equal(classifyDceNode({...options,status:{...status,leaderNodeId:android,leaseExpiresAt:5000},claimVerified:true}).mayServe,true);
  assert.equal(classifyDceNode({...options,status:{...status,leaderNodeId:android,leaseExpiresAt:5000},claimVerified:false}).mayServe,false);
  assert.throws(()=>dceLedgerManifest({...successor,nodes:[...nodes.slice(0,2),{...nodes[2],revoked:true}]}));
});
