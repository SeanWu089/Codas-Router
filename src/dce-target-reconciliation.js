import {isNetworkId,isNodeId} from './network-identity.js';

// Build a read-only authority adapter for a target-local receipt store.
// The remote caller/transport must be independently authenticated before
// exposing a result. This module never exposes a network endpoint.
export function createDceTargetReconciliation({identity,client,floor,localConsent=()=>false,clock=Date.now}={}){
  if(!isNetworkId(identity?.networkId)||!isNetworkId(identity?.ownerId)||!isNodeId(identity?.nodeId)||
    client?.nodeId!==identity.nodeId||typeof client.request!=='function'||typeof floor?.observe!=='function'||typeof localConsent!=='function')throw Error('Target reconciliation adapters required');
  const pin={...identity};
  const read=async()=>{const s=await client.request('status');if(!s)throw Error('Authority unavailable');await floor.observe(s);return s;};
  const exact=(s,t)=>s?.protocol===2&&s.networkId===pin.networkId&&s.ownerId===pin.ownerId&&!s.pending&&s.epoch===t.epoch&&s.leaderNodeId===t.coreNodeId&&
    Number.isSafeInteger(s.leaseExpiresAt)&&s.leaseExpiresAt>clock()&&s.latest?.revision===t.revision&&s.latest.digest===t.ledgerDigest;
  return async t=>{
    try{
      if(localConsent()!==true||t.networkId!==pin.networkId||t.targetNodeId!==pin.nodeId||!exact(await read(),t))return null;
      const submission={id:t.id,networkId:t.networkId,targetNodeId:t.targetNodeId,expiresAt:t.expiresAt,digest:t.digest};
      const evidence=await client.request('task-target-start-state',{networkId:pin.networkId,ownerId:pin.ownerId,revision:t.revision,digest:t.ledgerDigest,observedEpoch:t.epoch,coreNodeId:t.coreNodeId,submission});
      if(!exact(await read(),t)||localConsent()!==true)return null;
      return evidence;
    }catch{return null;}
  };
}
