import {isDeepStrictEqual} from 'node:util';
import {verifyDceJournalApproval} from '../../src/dce-journal-approval.js';
import {dceLedgerManifest, validateDceLedger} from '../../src/dce-membership-ledger.js';

// Offline provisioning only. The profile and observation floor must come
// from the trusted local installation. Never infer a platform from WSS.
// Supply the returned map as DCE_OWNER_NODE_PLATFORMS alongside TPN pins.
export function ownerPlatformBindings({profile, floor, ledger, packet, signedPins = {}}) {
  const {networkId, ownerId, ownerPublicKey, nodeId} = profile;
  const manifest = dceLedgerManifest(ledger);
  if (!verifyDceJournalApproval({networkId, ownerId, ownerPublicKey, packet}) ||
      !isDeepStrictEqual(packet.manifest, manifest) ||
      floor?.version !== 1 || floor.networkId !== networkId ||
      floor.ownerId !== ownerId || floor.nodeId !== nodeId ||
      floor.revision !== manifest.revision || floor.digest !== manifest.digest ||
      !manifest.eligible.includes(nodeId)) {
    throw Error('Current owner-approved membership required');
  }
  const entries = validateDceLedger(ledger).nodes.filter(n => manifest.eligible.includes(n.nodeId));
  if (entries.some(n => !['darwin', 'win32', 'android'].includes(n.platform))) {
    throw Error('Platform unsupported by owner transport');
  }
  const map = Object.fromEntries(entries.map(n => [n.nodeId, n.platform]));
  if (!signedPins || typeof signedPins !== 'object' || Array.isArray(signedPins) ||
      Object.keys(signedPins).some(id => !Object.hasOwn(map, id))) {
    throw Error('Signed TPN target missing from eligible member platforms');
  }
  return Object.freeze(map);
}
