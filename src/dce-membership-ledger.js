import {createHash} from 'node:crypto';
import {isNetworkId,isNodeId} from './network-identity.js';

const HASH=/^[A-Za-z0-9_-]{43}$/;
const platforms=new Set(['darwin','win32','linux','android']);
function exactKeys(value,keys){return value!==null && typeof value==='object' && !Array.isArray(value) &&
  Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k));}

// DCE v2 is intentionally not interchangeable with the recipient-bound v1
// handoff checkpoint. Neither current leader nor local role belongs here.
// Credential hashes are private authorization state, never public metadata.
// Core eligibility is owner-approved, not inferred from the operating system.
// Consent, runtime readiness, and live authority are still mandatory.
export function validateDceLedger(value){
  if(!exactKeys(value,['version','networkId','ownerId','revision','nodes']) || value.version!==2 ||
      !isNetworkId(value.networkId)||!isNetworkId(value.ownerId)||value.networkId===value.ownerId||
      !Number.isSafeInteger(value.revision)||value.revision<1||!Array.isArray(value.nodes)||
      value.nodes.length<1||value.nodes.length>500)throw new Error('Invalid DCE ledger');
  const ids=new Set(),hashes=new Set();
  const nodes=value.nodes.map(n=>{
    if(!exactKeys(n,['nodeId','label','platform','credentialHash','coreAllowed','revoked'])||!isNodeId(n.nodeId)||
        ids.has(n.nodeId)||typeof n.label!=='string'||n.label!==n.label.trim()||!n.label||n.label.length>80||
        /[\x00-\x1f\x7f]/.test(n.label)||!platforms.has(n.platform)||!HASH.test(n.credentialHash??'')||hashes.has(n.credentialHash)||
        typeof n.coreAllowed!=='boolean'||typeof n.revoked!=='boolean'||
        (n.coreAllowed&&n.revoked))throw new Error('Invalid DCE node');
    ids.add(n.nodeId);hashes.add(n.credentialHash);
    return {nodeId:n.nodeId,label:n.label,platform:n.platform,credentialHash:n.credentialHash,coreAllowed:n.coreAllowed,revoked:n.revoked};
  }).sort((a,b)=>a.nodeId<b.nodeId?-1:a.nodeId>b.nodeId?1:0);
  return {version:2,networkId:value.networkId,ownerId:value.ownerId,revision:value.revision,nodes};
}

export function dceLedgerDigest(value){return createHash('sha256').update(JSON.stringify(validateDceLedger(value))).digest('base64url');}

// Only coordinates and authorization metadata are exposed to the Witness.
// The manifest must be bound to a verified owner-approved ledger by the
// trusted bootstrap/commit adapter, never taken from an arbitrary client.
export function dceLedgerManifest(value){
  const ledger=validateDceLedger(value);
  return {networkId:ledger.networkId,ownerId:ledger.ownerId,revision:ledger.revision,digest:dceLedgerDigest(ledger),
    members:ledger.nodes.filter(n=>!n.revoked).map(n=>n.nodeId),eligible:ledger.nodes.filter(n=>!n.revoked&&n.coreAllowed).map(n=>n.nodeId),
    revoked:ledger.nodes.filter(n=>n.revoked).map(n=>n.nodeId)};
}

// No silent identity replacement or resurrection of a revoked node. New
// devices/credentials require a separately authorized ledger mutation.
export function validateDceLedgerSuccessor(previous,value){
  const a=validateDceLedger(previous),b=validateDceLedger(value);
  if(a.networkId!==b.networkId||a.ownerId!==b.ownerId||b.revision!==a.revision+1)throw new Error('DCE ledger continuity mismatch');
  const next=new Map(b.nodes.map(n=>[n.nodeId,n]));
  for(const n of a.nodes){const m=next.get(n.nodeId);if(!m||n.platform!==m.platform||n.credentialHash!==m.credentialHash||(n.revoked&&!m.revoked))throw new Error('DCE device identity or revocation continuity mismatch');}
  return b;
}
