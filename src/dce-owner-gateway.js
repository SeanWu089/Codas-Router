import {createDceHttpClient} from './dce-http-client.js';
import {acceptOwnerDecision, ownerDecisionDigest} from './dce-owner-authorization.js';

// Native member only. Owner credentials never go to the enrolled client.
export function createOwnerGateway({identity,issuer,platform,ownerPublicKey,store,secret,fetchFn,clock=Date.now}){
  const client=createDceHttpClient({endpoint:issuer,nodeId:identity.nodeId,secret,fetchFn,ownerAuthorizationPreview:true});
  const latestDigest=async()=> (await client.request('owner-current'))?.digest??null;
  async function sync(localRoots){
    const packet=await store.load();
    const after=packet?packet.decision.sequence:0;
    const history=await client.request('owner-history',{after});
    if(!Array.isArray(history)||history.length>64)throw Error('Invalid Owner history');
    for(const decision of history){
      await acceptOwnerDecision({identity,issuer,platform,ownerPublicKey,store,localRoots,clock,packet:decision});
    }
    const current=await store.load();
    if(!current||ownerDecisionDigest(current,ownerPublicKey)!==await latestDigest())throw Error('Owner synchronization incomplete');
    return current;
  }
  return Object.freeze({store,latestDigest,sync,submit:request=>client.request('owner-request',{request})});
}
