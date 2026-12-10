import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startMcpProbe, httpsOrigin } from './probe.mjs';
import { createWindowsPrivateDirectoryAdapter } from '../../clients/windows/runtime/network-state-acl.mjs';
import { createDceHttpClient } from '../../src/dce-http-client.js';
import { createDceLocalReplica } from '../../src/dce-local-replica.js';
import { openDceObservationFloor } from '../../src/dce-observation-floor.js';
import { createDceNodeSupervisor } from '../../src/dce-node-supervisor.js';
import { startDceMembershipService } from '../../src/dce-membership-service.js';

const [pinFile, memberDirectory, identityFile, stopMarker, initialize, ...extra] = process.argv.slice(2);
assert.ok(pinFile && memberDirectory && identityFile && stopMarker && !extra.length &&
  (initialize === undefined || initialize === '--init-floor'),
'Usage: node member.mjs <pins.json> <state-directory> <private-identity.json> <unused-stop-file> [--init-floor]');
assert.ok(['darwin', 'win32'].includes(process.platform), 'This probe runs on macOS and Windows');
const directory = path.resolve(memberDirectory);
const localFile = path.resolve(identityFile);
const stopFile = path.resolve(stopMarker);
assert.ok(!existsSync(stopFile), 'Use an unused stop marker');
const windows = process.platform === 'win32';
const label = windows ? 'WPC' : 'Mac';
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const hash = (value, encoding) => createHash('sha256').update(value).digest(encoding);
const pins = read(pinFile);
const endpoint = httpsOrigin(pins.endpoint);
let verifyPrivateDirectory;
if (windows) {
  assert.equal(path.dirname(localFile), directory);
  verifyPrivateDirectory = createWindowsPrivateDirectoryAdapter({ appFolder: 'CodasDceCandidateExport', batchRead: true });
  await verifyPrivateDirectory(directory, { create: false });
}
const stat = lstatSync(localFile);
assert.ok(stat.isFile() && stat.nlink === 1 && (windows || (stat.uid === process.getuid() && (stat.mode & 0o077) === 0)));
const local = read(localFile);
const expected = pins.nodes[label];
assert.equal(local.nodeId, expected.nodeId);
const privateKey = createPrivateKey({ key: Buffer.from(local.privateKey, 'base64url'), format: 'der', type: 'pkcs8' });
const key = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64url');
assert.equal(hash(key, 'base64url'), expected.publicKeyFingerprint);

const identity = { networkId: pins.networkId, ownerId: pins.ownerId, nodeId: local.nodeId };
const localState = { directory, identity, verifyPrivateDirectory };
const floor = await openDceObservationFloor({ ...localState, initialize: initialize === '--init-floor' });
const replica = createDceLocalReplica({ ...localState, ownerPublicKey: pins.ownerPublicKey, localPrivateKey: local.privateKey });
const client = createDceHttpClient({ endpoint, nodeId: local.nodeId, secret: local.authToken });
const first = await client.request('status');
assert.equal(first.latest.digest, pins.revisionDigest);
assert.equal(first.latest.revision, 1);
const supervisor = createDceNodeSupervisor({ identity, client, replica, floor, localConsent: () => true, runtimeReady: () => true, renewWithinMs: 18000 });

const service = await startDceMembershipService({ identity, supervisor, intervalMs: 1200 });
const deadline = Date.now() + 300000;
let stopProbe;
let cancel = false;
process.once('SIGINT', () => { cancel = true; });
process.once('SIGTERM', () => { cancel = true; });
console.log(JSON.stringify({ event: 'member-started', device: label, origin: service.origin }));
try {
  stopProbe = await startMcpProbe({ config: pins.mcpTest, pins, label, membershipOrigin: service.origin, memberToken: local.memberToken });
  let previous;
  let probeEpoch;
  while (!cancel && Date.now() < deadline && !existsSync(stopFile)) {
    const status = service.status();
    const state = JSON.stringify({ event: 'member-role', device: label, role: status.role, epoch: status.epoch, reason: status.reason });
    if (state !== previous) {
      console.log(state);
      previous = state;
    }
    if (status.mayServe && status.epoch !== probeEpoch) {
      try {
        const response = await fetch(service.origin + '/_codassol/network/member', {
          headers: { Authorization: 'Bearer ' + local.memberToken }, redirect: 'error', signal: AbortSignal.timeout(5000),
        });
        if (response.ok) {
          const proof = await response.json();
          assert.equal(proof.coreNodeId, local.nodeId);
          assert.equal(proof.digest, pins.revisionDigest);
          assert.equal(proof.executionEnabled, false);
          probeEpoch = proof.coreEpoch;
          console.log(JSON.stringify({ event: 'membership-probe-passed', device: label, epoch: probeEpoch, revision: proof.revision, executionEnabled: false }));
        }
      } catch (error) {
        if (error instanceof assert.AssertionError) throw error;
      }
    }
    await delay(1000);
  }
} finally {
  await stopProbe?.();
  await service.stop();
  console.log(JSON.stringify({ event: 'member-stopped', device: label, releaseSent: false }));
}
