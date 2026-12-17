import {setTimeout as sleep} from 'node:timers/promises';
import {issueReviewedNativeRootDecision} from './dce-native-root-review.js';
import {reviewedRootOperation,issueOwnerDecision,ownerDecisionDigest,OWNER_GRANT_UNTIL_REVOKED} from './dce-owner-authorization.js';
import {createDceHttpClient} from './dce-http-client.js';

export async function reviewInChrome({scope,secret,draft,stillValid,signer,confirm,openBrowser,fetchFn,interval=1500}){
  const {identity,issuer,ownerPublicKey}=scope;
  const client=createDceHttpClient({endpoint:issuer,nodeId:identity.nodeId,secret,ownerAuthorizationPreview:true,fetchFn});
  const request=(op,payload)=>client.request(op,payload);
  const requestId=draft?.request.requestId??null;
  if(!await stillValid())throw Error('DCE_ROOT_REVIEW_STALE');
  if(draft)await request('owner-request',{request:draft.request});
  const {id}=await request('owner-pair',{requestId});
  if(!/^[0-9a-f-]{36}$/.test(id))throw Error('OWNER_LOGIN_REQUIRED');
  const deadline=Date.now()+300000;
  await openBrowser(issuer+'/authorize/workspace-owner/v2/browser/'+id);
  async function waitFor(fn){
    while(Date.now()<deadline){
      if(!await stillValid())throw Error('DCE_ROOT_REVIEW_STALE');
      const value=await fn();
      if(value)return value;
      await sleep(interval);
    }
    throw Error('OWNER_LOGIN_REQUIRED');
  }
  const state=()=>request('owner-pair-state',{id});
  const {previous}=await waitFor(async()=>{const s=await state();return s.ready&&s.requestId===requestId&&s;});
  const same=async()=>{
    const s=await state();
    return s.ready&&s.requestId===requestId&&JSON.stringify(s.previous)===JSON.stringify(previous)&&await stillValid();
  };
  const decision=draft?await issueReviewedNativeRootDecision({...scope,draft,readCurrentDraft:async()=>await stillValid()?draft:null,
    signer,previous,operation:reviewedRootOperation(previous,draft.request.roots),
    authorizeRequest:same,confirm,expiresAt:OWNER_GRANT_UNTIL_REVOKED}):
    await issueOwnerDecision({operation:'revoke',previous,ownerPublicKey,signer,confirm,authorizeTarget:same});
  if(!await same())throw Error('DCE_ROOT_REVIEW_STALE');
  const digest=ownerDecisionDigest(decision,ownerPublicKey);
  if((await request('owner-stage',{id,decision})).digest!==digest)throw Error('OWNER_STAGE_FAILED');
  await waitFor(async()=> (await request('owner-current',{}))?.digest===digest);
  return decision;
}
