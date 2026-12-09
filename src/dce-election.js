import {applyWitnessAction,emptyWitnessState} from './ingress/cloudflare-witness-core.js';
import {dceLedgerManifest} from './dce-membership-ledger.js';
import {isNodeId,isNetworkId} from './network-identity.js';

// Isolated DCE v2 prototype. The provisioning adapter is trusted to provide
// the owner-approved canonical ledger. Do not expose this factory as an
// unauthenticated bootstrap endpoint. Owner-approved revisions enter only
// via the trusted provisioning adapter, not a public request payload.
export function createDceElectionState({ledger,domain,durability='peer'}={}){
  return createDceElectionStateFromManifest({manifest:dceLedgerManifest(ledger),domain,durability});
}

// Only invoke with a separately authenticated, owner-approved manifest.
export function createDceElectionStateFromManifest({manifest,domain,durability='journal'}={}){
  if(typeof domain!=='string'||!/^https:\/\/[a-z0-9.-]+(?::443)?$/.test(domain))throw new Error('Pinned DCE domain required');
  if(!['peer','journal'].includes(durability))throw new Error('Invalid DCE durability policy');
  if(!validManifest(manifest)||manifest.revision!==1)throw new Error('Invalid initial DCE manifest');
  return {protocol:2,manifest:structuredClone(manifest),domain,durability,acknowledged:[],pending:null,authority:emptyWitnessState()};
}

function validManifest(n){
  const list=a=>Array.isArray(a)&&a.length<=500&&a.every(isNodeId)&&new Set(a).size===a.length;
  return n&&Object.keys(n).length===7&&isNetworkId(n.networkId)&&isNetworkId(n.ownerId)&&n.networkId!==n.ownerId&&Number.isSafeInteger(n.revision)&&n.revision>0&&
    /^[A-Za-z0-9_-]{43}$/.test(n.digest??'')&&list(n.members)&&list(n.eligible)&&list(n.revoked)&&
    n.members.length+n.revoked.length<=500&&n.eligible.every(id=>n.members.includes(id))&&
    n.revoked.every(id=>!n.members.includes(id));
}
function validSuccessor(m,n){
  return validManifest(n)&&n.networkId===m.networkId&&n.ownerId===m.ownerId&&n.revision===m.revision+1&&
    m.revoked.every(id=>n.revoked.includes(id))&&
    m.members.every(id=>n.members.includes(id)||n.revoked.includes(id));
}

// Caller authenticates actor independently, serializes transitions and
// atomically persists state. Reuse tested v1 lease primitives internally;
// never expose the inner generic acquire to a DCE client. An ACK denotes a
// trusted node's report of durable exact-state storage, not a proof of disk.
export function applyDceElectionAction({state,action,actor,payload={},approvedManifest,journalVerified=false,now,ttlMs=30000,newToken,newTokenHash,presentedTokenHash}={}){
  if(state?.protocol!==2||!state.manifest||state.authority?.version!==1||!isNodeId(actor)||
      !Number.isSafeInteger(now)||!['status','ack','acquire','verify','verify-state','renew','release','begin-revision','commit-revision','recover-revision'].includes(action))throw new Error('Invalid DCE operation');
  const unchanged=result=>({state,result,changed:false});
  const m=state.manifest,a=state.authority;
  const active=m.members.includes(actor),eligible=active&&m.eligible.includes(actor),p=state.pending;
  const pendingEligible=p?.manifest.eligible.includes(actor)===true;
  if(!active&&!(['ack','recover-revision'].includes(action)&&pendingEligible))return unchanged(null);
  if(action==='status')return unchanged({protocol:2,networkId:m.networkId,ownerId:m.ownerId,epoch:a.epoch,
    leaderNodeId:a.lease?.ownerId??null,leaseExpiresAt:a.lease?.expiresAt??null,
    latest:{revision:m.revision,digest:m.digest},acknowledged:[...state.acknowledged],pending:p?{revision:p.manifest.revision,digest:p.manifest.digest,acknowledged:[...p.acknowledged]}:null});
  const exact=payload.networkId===m.networkId&&payload.ownerId===m.ownerId&&payload.revision===m.revision&&payload.digest===m.digest;
  if(action==='ack'){
    if(p){
      const next=p.manifest;
      if(!pendingEligible||payload.networkId!==next.networkId||payload.ownerId!==next.ownerId||payload.revision!==next.revision||payload.digest!==next.digest||payload.durable!==true)return unchanged(false);
      if(p.acknowledged.includes(actor))return unchanged(true);
      return {state:{...state,pending:{...p,acknowledged:[...p.acknowledged,actor].sort()}},result:true,changed:true};
    }
    if(!eligible||!exact||payload.durable!==true)return unchanged(false);
    if(state.acknowledged.includes(actor))return unchanged(true);
    return {state:{...state,acknowledged:[...state.acknowledged,actor].sort()},result:true,changed:true};
  }
  if(action==='recover-revision'){
    // A journal-backed pending revision may be recovered by ANY eligible
    // recipient who durably loaded it. Never roll back to the prior ledger.
    if(state.durability!=='journal'||journalVerified!==true||!p||!pendingEligible||!p.acknowledged.includes(actor)||
        a.epoch!==p.epoch||payload.observedEpoch!==a.epoch||a.lease?.expiresAt>now||
        payload.networkId!==m.networkId||payload.ownerId!==m.ownerId||payload.revision!==p.manifest.revision||payload.digest!==p.manifest.digest)return unchanged(null);
    const transition=applyWitnessAction({state:a,action:'acquire',actor,payload:{ownerId:actor,domain:state.domain},now,ttlMs,newToken,newTokenHash});
    if(!transition.changed)return unchanged(null);
    return {state:{...state,manifest:p.manifest,acknowledged:p.acknowledged,pending:null,authority:transition.state},result:transition.result,changed:true};
  }
  if(!eligible||!state.acknowledged.includes(actor))return unchanged(action==='acquire'||action==='renew'?null:false);
  const liveClaim=()=>applyWitnessAction({state:a,action:'verify',actor,payload:{claim:payload.claim},now,ttlMs,presentedTokenHash}).result===true;
  // Admission must check the committed revision and lease in ONE atomic
  // transition. A lease alone survives a same-epoch membership revision.
  if(action==='verify-state')return unchanged(!p&&exact&&payload.observedEpoch===a.epoch&&liveClaim());
  if(action==='begin-revision'){
    if(p||!exact||!liveClaim()||!validSuccessor(m,approvedManifest)||!approvedManifest.eligible.includes(actor)||
        (state.durability==='journal'&&journalVerified!==true))return unchanged(false);
    // Persist this barrier before any authority change becomes visible.
    // Keep owner-approved metadata only, never member credential hashes.
    const manifest={networkId:m.networkId,ownerId:m.ownerId,revision:approvedManifest.revision,digest:approvedManifest.digest,
      members:[...approvedManifest.members].sort(),eligible:[...approvedManifest.eligible].sort(),revoked:[...approvedManifest.revoked].sort()};
    return {state:{...state,pending:{manifest,sourceNodeId:actor,epoch:a.epoch,acknowledged:[]}},result:true,changed:true};
  }
  if(action==='commit-revision'){
    // Peer mode needs source + any eligible peer. Journal mode substitutes
    // independently persisted, owner-approved ciphertext for the peer ACK.
    if(!p||p.sourceNodeId!==actor||p.epoch!==a.epoch||!liveClaim()||
        payload.networkId!==m.networkId||payload.ownerId!==m.ownerId||payload.revision!==p.manifest.revision||payload.digest!==p.manifest.digest||
        !p.acknowledged.includes(actor)||(state.durability==='journal'?journalVerified!==true:
          !p.acknowledged.some(id=>id!==actor&&p.manifest.eligible.includes(id))))return unchanged(false);
    return {state:{...state,manifest:p.manifest,acknowledged:p.acknowledged,pending:null},result:true,changed:true};
  }
  if(p&&action!=='renew')return unchanged(action==='acquire'?null:false);
  if(action==='acquire'&&(!exact||payload.observedEpoch!==a.epoch||payload.ownerId!==m.ownerId))return unchanged(null);
  const innerPayload=action==='acquire'?{ownerId:actor,domain:state.domain}:{claim:payload.claim};
  const transition=applyWitnessAction({state:a,action,actor,payload:innerPayload,now,ttlMs,newToken,newTokenHash,presentedTokenHash});
  return transition.changed?{state:{...state,authority:transition.state},result:transition.result,changed:true}:unchanged(transition.result);
}
