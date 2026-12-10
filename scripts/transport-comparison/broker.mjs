// Experimental bounded RPC broker; no deployment, OAuth issuance or device
// enrollment. The caller supplies already authenticated session identities
// and the exact, current DCE authority snapshot. Never route on presence.
import {randomUUID} from 'node:crypto';
const same=(a,b)=>!!a&&!!b&&['nodeId','epoch','revision','digest'].every(k=>a[k]===b[k]);
const failure=(status,error)=>({status,error});
export function createBroker({route,timeoutMs=1000,maxPending=32}={}){
  const sessions=new Map(),pending=new Map();
  const finish=(id,result)=>{const p=pending.get(id);if(!p)return false;pending.delete(id);clearTimeout(p.timer);p.resolve(result);return true;};
  function close(session){if(sessions.get(session.nodeId)!==session)return false;sessions.delete(session.nodeId);for(const [id,p] of pending)if(p.session===session)finish(id,failure(502,'upstream_outcome_unknown'));return true;}
  return {
    attach(nodeId,send){if(sessions.has(nodeId))return null;const s={nodeId,send};sessions.set(nodeId,s);return s;},
    close,
    reply(session,message){const p=pending.get(message?.id);if(!p||p.session!==session||sessions.get(session.nodeId)!==session)return false;return finish(message.id,same(p.claim,route())&&same(p.claim,message.claim)?message.result:failure(502,'upstream_outcome_unknown'));},
    dispatch(payload){const claim=route(),session=claim&&sessions.get(claim.nodeId);if(!session||pending.size>=maxPending)return Promise.resolve(failure(503,'core_authority_unavailable'));return new Promise(resolve=>{const id=randomUUID();const timer=setTimeout(()=>finish(id,failure(502,'upstream_outcome_unknown')),timeoutMs);pending.set(id,{session,claim,resolve,timer});try{if(!same(claim,route()))finish(id,failure(503,'core_authority_unavailable'));else if(session.send({id,claim,payload})!==true)finish(id,failure(502,'upstream_outcome_unknown'));}catch{finish(id,failure(502,'upstream_outcome_unknown'));}});},
    counts(){return {sessions:sessions.size,pending:pending.size};}
  };
}
