import {createDceElectionStateFromManifest,applyDceElectionAction} from './dce-election.js';
import {verifyDceJournalApproval} from './dce-journal-approval.js';

// Shared synchronous transaction boundary. Authentication, time, secrets
// and bootstrap pins come from the trusted host, never from request JSON.
export function applyDceJournalAction({state,action,actor,payload={},packet,config,now,newToken,newTokenHash,presentedTokenHash}={}){
  const unchanged=result=>({state,result,changed:false});
  const approved=p=>verifyDceJournalApproval({packet:p,ownerPublicKey:config.ownerPublicKey,networkId:config.networkId,ownerId:config.ownerId});
  if(!state){
    if(action!=='bootstrap'||actor!==config.bootstrapNodeId||!approved(packet)||packet.manifest.revision!==1||!packet.manifest.eligible.includes(actor))return unchanged(null);
    const election=createDceElectionStateFromManifest({manifest:packet.manifest,domain:config.domain});
    return {state:{ownerPublicKey:config.ownerPublicKey,election,committed:packet,pendingPacket:null},result:true,changed:true};
  }
  const e=state.election,m=e.manifest,p=e.pending;
  if(state.ownerPublicKey!==config.ownerPublicKey||m.networkId!==config.networkId||m.ownerId!==config.ownerId||e.domain!==config.domain||e.durability!=='journal')throw Error('DCE configuration pin mismatch');
  if(action==='bootstrap')return unchanged(false);
  if(action==='fetch-revision')return unchanged((p?p.manifest.eligible:m.eligible).includes(actor)?p?state.pendingPacket:state.committed:null);
  let approvedManifest,journalVerified=false;
  if(action==='begin-revision'){
    if(!approved(packet)||packet.previousDigest!==m.digest)return unchanged(false);
    approvedManifest=packet.manifest;journalVerified=true;
  }
  if(action==='commit-revision'||action==='recover-revision')journalVerified=Boolean(p&&state.pendingPacket&&JSON.stringify(state.pendingPacket.manifest)===JSON.stringify(p.manifest)&&approved(state.pendingPacket));
  const r=applyDceElectionAction({state:e,action,actor,payload,approvedManifest,journalVerified,now,newToken,newTokenHash,presentedTokenHash});
  if(!r.changed)return unchanged(r.result);
  const next={...state,election:r.state};
  if(action==='begin-revision')next.pendingPacket=packet;
  if(action==='commit-revision'||action==='recover-revision'){next.committed=state.pendingPacket;next.pendingPacket=null;}
  return {state:next,result:r.result,changed:true};
}
