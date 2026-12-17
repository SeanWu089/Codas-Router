import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {newNetworkIdentity, newNodeId} from '../src/network-identity.js';
import {newDceRecoveryKeyPair} from '../src/dce-recovery-envelope.js';
import {newDceOwnerSigningKeys, approveDceJournalRevision} from '../src/dce-journal-approval.js';
import {ownerPlatformBindings} from '../scripts/shared/dce-owner-platforms.mjs';

test('one verified roster supplies all eligible owner platforms including signed-file targets', () => {
  const {ownerId, networkId} = newNetworkIdentity();
  const owner = newDceOwnerSigningKeys();
  const nodes = ['darwin','win32','android','win32'].map((platform, i) => ({
    platform, nodeId:newNodeId(), label:'Fixture '+i, revoked:i===3, coreAllowed:i!==3,
    credentialHash:randomBytes(32).toString('base64url')
  }));
  const ledger = {version:2, networkId, ownerId, revision:1, nodes};
  const recipientPublicKeys = Object.fromEntries(nodes.slice(0,3).map(n => [n.nodeId,newDceRecoveryKeyPair().publicKey]));
  const packet = approveDceJournalRevision({ledger, recipientPublicKeys, ownerPrivateKey:owner.privateKey});
  const identity = {networkId, ownerId, nodeId:nodes[0].nodeId};
  const floor = {...identity, version:1, revision:1, digest:packet.manifest.digest};
  const profile = {...identity, ownerPublicKey:owner.publicKey};
  const params = {profile, floor, packet, ledger, signedPins:{[nodes[1].nodeId]:{}}};
  assert.deepEqual(ownerPlatformBindings(params), Object.fromEntries(nodes.slice(0,3).map(n => [n.nodeId,n.platform])));
  for (const change of [
    {floor:{...floor, revision:2}}, {floor:{...floor, digest:'stale'}},
    {packet:{...packet, signature:'invalid'}},
    {ledger:{...ledger, nodes:nodes.map(n => ({...n, platform:'darwin'}))}},
    {signedPins:{[nodes[3].nodeId]:{}}}, {signedPins:{[newNodeId()]:{}}}
  ]) assert.throws(() => ownerPlatformBindings({...params, ...change}));
});
