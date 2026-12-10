import {dceLedgerManifest,validateDceLedger} from './dce-membership-ledger.js';
import {isNodeId,isNetworkId} from './network-identity.js';

// Pure local decision policy. `status` must come from authenticated Witness
// transport; durableState and claimVerified are trusted local checks, not
// client-supplied claims on a public API. No service is started here.
export function classifyDceNode({identity,ledger,status,observedEpoch=0,durableState=false,
  localConsent=false,runtimeReady=false,claimVerified=false,now=Date.now()}={}){
  const blocked=reason=>({role:'recovering',reason,mayContend:false,mayServe:false});
  if(!isNodeId(identity?.nodeId)||!isNetworkId(identity?.networkId)||!isNetworkId(identity?.ownerId)||
      !Number.isSafeInteger(observedEpoch)||observedEpoch<0||!Number.isSafeInteger(now))return blocked('invalid-local-identity');
  if(!status||status.protocol!==2||status.networkId!==identity.networkId||status.ownerId!==identity.ownerId||
      !Number.isSafeInteger(status.epoch)||status.epoch<observedEpoch)return blocked('authority-unavailable-or-rollback');
  if(status.pending)return blocked('mutation-pending');
  let manifest,node;
  try{manifest=dceLedgerManifest(ledger);node=validateDceLedger(ledger).nodes.find(n=>n.nodeId===identity.nodeId);}catch{return blocked('state-unavailable');}
  if(manifest.networkId!==identity.networkId||manifest.ownerId!==identity.ownerId||
      status.latest?.revision!==manifest.revision||status.latest?.digest!==manifest.digest||durableState!==true)return blocked('state-not-current');
  if(!node||node.revoked)return {role:'denied',reason:'not-active-member',mayContend:false,mayServe:false};
  const leader=status.leaderNodeId,expires=status.leaseExpiresAt;
  if(leader!==null&&(!isNodeId(leader)||!Number.isSafeInteger(expires)))return blocked('invalid-authority');
  const live=leader!==null&&expires>now;
  const eligible=node.coreAllowed&&localConsent===true&&runtimeReady===true;
  const ack=Array.isArray(status.acknowledged)&&status.acknowledged.includes(identity.nodeId);
  if(live&&leader===identity.nodeId){
    if(!eligible||!ack||claimVerified!==true)return blocked('own-lease-unverified');
    return {role:'core',reason:'verified-live-lease',epoch:status.epoch,mayContend:false,mayServe:true};
  }
  if(!eligible)return {role:'follower',reason:'not-core-eligible',epoch:status.epoch,mayContend:false,mayServe:false};
  if(!ack)return blocked('durable-ack-required');
  return {role:live?'candidate':'contender',reason:live?'healthy-core':'no-live-core',epoch:status.epoch,mayContend:!live,mayServe:false};
}
