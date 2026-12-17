import {issueReviewedNativeRootDecision} from './dce-native-root-review.js';
import {reviewedRootOperation,ownerDecisionDigest,issueOwnerDecision} from './dce-owner-authorization.js';
import {isDeepStrictEqual} from 'node:util';

// Use a native, authenticated Access session on the pinned issuer only.
// No Access JWT, owner key, or approval callback is passed to the member.
export function createNativeOwnerGateway({issuer,ownerPublicKey,authenticatedFetch,signer,confirm,clock=Date.now}){
  const origin=new URL(issuer);
  if(origin.protocol!=='https:'||origin.origin!==issuer||typeof authenticatedFetch!=='function'||typeof confirm!=='function')throw Error('Owner session required');
  async function admin(op,payload){
    const response=await authenticatedFetch(issuer+'/authorize/workspace-owner/v2/'+op,{
      method:'POST',redirect:'error',headers:{'content-type':'application/json'},
      body:JSON.stringify(payload),signal:AbortSignal.timeout(12000)
    });
    if(!response.ok||response.redirected||!response.headers.get('content-type')?.includes('application/json'))throw Error('Owner session unavailable');
    const data=await response.json();
    if(!data||!Object.hasOwn(data,'result'))throw Error('Invalid Owner response');
    return data.result;
  }
  async function publish(decision){
    const result=await admin('publish',{decision});
    if(result?.accepted!==true||result.digest!==ownerDecisionDigest(decision,ownerPublicKey))throw Error('Owner publication unverified');
    return decision;
  }
  async function approve({draft,readCurrentDraft,identity,platform,home,protectedRoots,expiresAt}){
    const previous=(await admin('current',{nodeId:identity.nodeId}))?.packet??null;
    const decision=await issueReviewedNativeRootDecision({
      draft,readCurrentDraft,identity,issuer,platform,home,protectedRoots,clock,confirm,signer,ownerPublicKey,expiresAt,previous,
      operation:reviewedRootOperation(previous,draft.request.roots),
      authorizeRequest:async request=>(await admin('pending',{})).some(row=>isDeepStrictEqual(row,request))
    });
    return publish(decision);
  }
  async function revoke(nodeId){
    const previous=(await admin('current',{nodeId}))?.packet;
    if(previous?.decision?.request?.nodeId!==nodeId)throw Error('Owner target unavailable');
    return publish(await issueOwnerDecision({operation:'revoke',previous,ownerPublicKey,signer,clock,confirm,
      authorizeTarget:async(_,digest)=>(await admin('current',{nodeId}))?.digest===digest}));
  }
  return Object.freeze({approve,revoke});
}
