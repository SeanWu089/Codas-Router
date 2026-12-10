import {createHash,randomUUID} from 'node:crypto';
import {isNodeId,isNetworkId} from './network-identity.js';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('base64url');
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
const platforms=new Set(['darwin','win32','linux','android']);
const labelPattern=/[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u;
const hashPattern=/^[A-Za-z0-9_-]{43}$/;

// Device review is a UI/state-machine boundary, NOT a membership authority.
// Fingerprints describe a proposed public identity; they do not prove its
// possession or grant access. This module cannot sign a ledger, mint tokens,
// activate a device, or dispatch commands. The real enrollment transport and
// owner signing authority must be separately supported and verified.
function normalizeCandidate(candidate){
  if(!exact(candidate,['nodeId','label','platform','publicFingerprint','requestedRole'])||!isNodeId(candidate.nodeId)||typeof candidate.label!=='string'||candidate.label!==candidate.label.trim()||!candidate.label||candidate.label.length>80||labelPattern.test(candidate.label)||!platforms.has(candidate.platform)||!hashPattern.test(candidate.publicFingerprint??'')||!['observer','core-candidate'].includes(candidate.requestedRole)||(candidate.platform==='android'&&candidate.requestedRole!=='observer'))throw Error('Invalid device review candidate');
  return {nodeId:candidate.nodeId,label:candidate.label,platform:candidate.platform,publicFingerprint:candidate.publicFingerprint,requestedRole:candidate.requestedRole};
}
function normalizeContext(context){
  if(!exact(context,['networkId','revision','manifestDigest'])||!isNetworkId(context.networkId)||!Number.isSafeInteger(context.revision)||context.revision<1||!hashPattern.test(context.manifestDigest??''))throw Error('Invalid review context');
  return {networkId:context.networkId,revision:context.revision,manifestDigest:context.manifestDigest};
}

export class DceEnrollmentReview {
  #records=new Map();
  #clock;
  #ttlMs;
  constructor({clock=Date.now,ttlMs=300000}={}){
    if(typeof clock!=='function'||!Number.isSafeInteger(ttlMs)||ttlMs<1000||ttlMs>600000)throw Error('Invalid review lifetime');
    this.#clock=clock;this.#ttlMs=ttlMs;
  }
  #now(){const now=this.#clock();if(!Number.isSafeInteger(now)||now<0)throw Error('Invalid review clock');return now;}
  #expire(now){for(const record of this.#records.values())if(record.status==='pending'&&record.expiresAt<=now)record.status='expired';}
  #view(record){return structuredClone({...record,productionAuthorization:false,executionEnabled:false});}
  request(candidate,context){
    const device=normalizeCandidate(candidate),base=normalizeContext(context),now=this.#now();this.#expire(now);
    const requestDigest=digest({protocol:'codas-device-review-v1',device,base});
    for(const record of this.#records.values()){
      if(record.status==='pending'&&record.requestDigest===requestDigest)return this.#view(record);
      if(record.status==='pending'&&record.base.networkId===base.networkId&&(record.device.nodeId===device.nodeId||record.device.publicFingerprint===device.publicFingerprint))throw Error('Conflicting device review');
    }
    // Bounded, volatile review queue. Losing a review on restart cannot grant
    // access. Terminal records are kept only within the bounded preview.
    if(this.#records.size>=128){for(const [id,r] of this.#records){if(r.status!=='pending'){this.#records.delete(id);if(this.#records.size<128)break;}}}
    if(this.#records.size>=128)throw Error('Device review queue full');
    const record={id:randomUUID(),device,base,requestDigest,createdAt:now,expiresAt:now+this.#ttlMs,status:'pending'};
    this.#records.set(record.id,record);return this.#view(record);
  }
  list(){this.#expire(this.#now());return [...this.#records.values()].map(r=>this.#view(r));}
  // A UI review decision is bound to the exact displayed proposal and base
  // revision. Even a confirmed review is never a signed authorization.
  decide({id,requestDigest,decision,currentContext}={}){
    const base=normalizeContext(currentContext),now=this.#now();this.#expire(now);
    if(!['confirm-review','reject-review'].includes(decision))throw Error('Explicit review decision required');
    const record=this.#records.get(id);
    if(!record||record.status!=='pending'||record.requestDigest!==requestDigest)throw Error('Review unavailable or changed');
    if(digest(record.base)!==digest(base)){record.status='stale';throw Error('Review context changed');}
    record.status=decision==='confirm-review'?'review-confirmed':'rejected';record.decidedAt=now;
    return this.#view(record);
  }
  withdraw({id,requestDigest}={}){
    const now=this.#now();this.#expire(now);const record=this.#records.get(id);
    if(!record||record.requestDigest!==requestDigest||!['pending','review-confirmed'].includes(record.status))throw Error('Review unavailable or changed');
    record.status='withdrawn';record.withdrawnAt=now;return this.#view(record);
  }
}
