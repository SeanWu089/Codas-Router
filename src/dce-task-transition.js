import {applyDceElectionAction} from './dce-election.js';
import {isNodeId} from './network-identity.js';
import {validDceTaskPayload} from './dce-recovery-envelope.js';
import {dceRemoteTaskIssuedAt,validDceRemoteTaskTime} from './dce-task-identity.js';

export const DCE_TASK_ACTIONS=Object.freeze(['task-list','task-submit','task-get','task-attest','task-start','task-start-state','task-target-start-state','task-payload','task-recovery-view']);
// Caller authenticates actor and supplies one synchronous transaction containing
// both membership authority and durable task tables. No remote execution.
export function applyDceTaskAction({state,actor,action,payload={},now,presentedTokenHash,store}){
  if(!state?.election||!DCE_TASK_ACTIONS.includes(action))return null;
  const e=state.election,m=e.manifest,p=e.pending;
  if(action==='task-list'||action==='task-recovery-view'){
    if(p||applyDceElectionAction({state:e,action:'verify-state',actor,payload,now,presentedTokenHash}).result!==true)return null;
    const rows=store.list();
    if(action==='task-list')return rows;
    // Read all immutable submissions and start records in the same Witness
    // transaction. This is evidence, never a new dispatch authorization.
    return {epoch:e.authority.epoch,revision:m.revision,digest:m.digest,observedAt:now,tasks:rows.map(submission=>{
      const start=store.getStart(submission.id);
      const targetActive=m.members.includes(submission.targetNodeId);
      const expired=submission.expiresAt<=now;
      const disposition=start?'reconcile-only':!targetActive?'target-revoked':expired?'expired':'check-target';
      return {submission,start:start??null,targetActive,expired,disposition};
    })};
  }
  if(['task-submit','task-get','task-attest','task-start','task-start-state','task-target-start-state','task-payload'].includes(action)){
    const s=payload.submission;
    if(!s||! /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(s.id??'')||s.networkId!==m.networkId||!isNodeId(s.targetNodeId)||!m.members.includes(s.targetNodeId)||!Number.isSafeInteger(s.expiresAt)||! /^[a-f0-9]{64}$/.test(s.digest??'')||p)return null;
    const record={id:s.id,networkId:s.networkId,targetNodeId:s.targetNodeId,expiresAt:s.expiresAt,digest:s.digest};
    const live=applyDceElectionAction({state:e,action:'verify-state',actor,payload,now,presentedTokenHash:presentedTokenHash}).result===true;
    if(['task-attest','task-start','task-payload','task-target-start-state'].includes(action)){
      // The authenticated target independently observes the current
      // Core, not a forwarded fencing token or asserted caller role.
      if(actor!==record.targetNodeId||!m.members.includes(actor)||payload.coreNodeId!==e.authority.lease?.ownerId||payload.observedEpoch!==e.authority.epoch||!(e.authority.lease?.expiresAt>now)||payload.revision!==m.revision||payload.digest!==m.digest)return null;
    }else if(!live)return null;
    if(action==='task-submit'&&typeof store.retire==='function'){
      if(!validDceRemoteTaskTime(record,now)||dceRemoteTaskIssuedAt(record.id)<=store.retire(now))return null;
    }
    const row=store.get(record.id);
    // Use only the target's fingerprint from the owner-approved current
    // membership packet. A key supplied by a Core is not an authority pin.
    const pin=state.committed?.envelope?.wraps?.find(w=>w.nodeId===record.targetNodeId)?.keyFingerprint;
    if(action==='task-submit'&&payload.envelope!==undefined&&!validDceTaskPayload(payload.envelope,pin))return null;
    if(row){
      const stored=row;if(JSON.stringify(stored)!==JSON.stringify(record))return null;
      if(action==='task-payload'){const envelope=store.getPayload(record.id);return validDceTaskPayload(envelope,pin)?envelope:null;}
      if(action==='task-submit'&&payload.envelope!==undefined&&JSON.stringify(store.getPayload(record.id))!==JSON.stringify(payload.envelope))return null;
      const start=store.getStart(record.id);
      if(action==='task-start-state'||action==='task-target-start-state')return start?{state:'start-recorded',...start}:{state:'not-started'};
      if(action==='task-start'){
        // A successful return can be lost. Never reissue a start
        // authorization, even to the original target/epoch.
        if(start||record.expiresAt<=now)return false;
        store.insertStart(record.id,{targetNodeId:actor,epoch:e.authority.epoch,recordedAt:now});return true;
      }
      return stored;
    }
    if(action!=='task-submit'||record.expiresAt<=now||store.count()>=(store.capacity??256))return null;
    store.insert(record.id,record);if(payload.envelope!==undefined)store.insertPayload(record.id,payload.envelope);return record;
  }
  return null;
}
