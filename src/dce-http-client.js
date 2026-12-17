import {isNodeId} from './network-identity.js';
import {setTimeout as sleep} from 'node:timers/promises';
import {OWNER_MEMBER_ACTIONS} from './dce-owner-transport-actions.js';

// Only side-effect-free authority reads may retry. Never replay a lease,
// acknowledgement, revision mutation or task start after an ambiguous reply.
const reads=new Set(['status','fetch-revision','verify','verify-state','task-list','task-get','task-attest','task-start-state','task-payload','network-view','owner-current','owner-history']);
const transientCodes=new Set(['UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','UND_ERR_SOCKET','ECONNRESET','ECONNREFUSED','ETIMEDOUT','EPIPE','EAI_AGAIN','ENETUNREACH','EHOSTUNREACH']);
function transient(error){return error?.name==='TimeoutError'||error?.cause?.name==='TimeoutError'||transientCodes.has(error?.code)||transientCodes.has(error?.cause?.code);}

export function createDceHttpClient({endpoint,nodeId,secret,allowLoopbackHttp=false,taskMetadataPreview=false,networkViewPreview=false,ownerAuthorizationPreview=false,fetchFn=fetch,timeoutMs=12000,readAttempts=2}={}){
  const u=new URL(endpoint),loopback=allowLoopbackHttp===true&&u.protocol==='http:'&&['127.0.0.1','[::1]'].includes(u.hostname);
  if((u.protocol!=='https:'&&!loopback)||u.pathname!=='/'||u.search||u.hash||u.username||u.password||!isNodeId(nodeId)||! /^[a-f0-9]{64}$/.test(secret??'')||!Number.isSafeInteger(timeoutMs)||timeoutMs<500||timeoutMs>30000||!Number.isSafeInteger(readAttempts)||readAttempts<1||readAttempts>3)throw Error('Pinned DCE endpoint and device identity required');
  const actions=new Set(['bootstrap','status','ack','acquire','verify','verify-state','renew','release','begin-revision','commit-revision','recover-revision','fetch-revision']);
  if(taskMetadataPreview===true)for(const action of ['task-list','task-submit','task-get','task-attest','task-start','task-start-state','task-payload'])actions.add(action);
  if(ownerAuthorizationPreview===true)for(const action of OWNER_MEMBER_ACTIONS)actions.add(action);
  if(networkViewPreview===true)for(const action of ['network-view','network-presence'])actions.add(action);
  let limitedUntil=0;
  return Object.freeze({nodeId,async request(action,payload={},packet){
    if(!actions.has(action))throw Error('Unknown DCE operation');
    if(Date.now()<limitedUntil)throw Error('DCE authority rate limited');
    const attempts=reads.has(action)?readAttempts:1;
    const body=JSON.stringify({payload,...(packet?{packet}:{})});
    const deadline=performance.now()+timeoutMs;
    for(let i=0;i<attempts;i++){
      const remaining=Math.floor(deadline-performance.now());
      if(remaining<1)throw Error('DCE request deadline exceeded');
      const delay=100*(i+1),last=i===attempts-1;
      const budget=last?remaining:Math.max(1,Math.floor((remaining-delay)/(attempts-i)));
      let response;
      try{
        response=await fetchFn(u.origin+'/v2/'+action,{method:'POST',redirect:'error',headers:{'content-type':'application/json','authorization':'Bearer '+secret,'x-codassol-installation-id':nodeId},body,signal:AbortSignal.timeout(budget)});
        if(response.ok&&response.headers.get('content-type')?.includes('application/json')){
          const result=await response.json();if(!result||typeof result!=='object'||!Object.hasOwn(result,'result'))throw Error('Invalid DCE authority response');return result.result;
        }
        // No retry on authentication/authorization, redirects, malformed
        // responses or application refusals. Drain/cancel unused bodies.
        if(response.status===429){
          const seconds=Number(response.headers.get('retry-after'));
          limitedUntil=Date.now()+1000*Math.max(60,Math.min(3600,seconds||0));
        }
        await response.body?.cancel().catch(()=>{});
        if(last||![502,503,504].includes(response.status))throw Error('DCE authority unavailable or request refused');
      }catch(error){if(last||!transient(error))throw error;}
      if(deadline-performance.now()<=delay)throw Error('DCE request deadline exceeded');
      await sleep(delay);
    }
    throw Error('DCE authority unavailable');
  }});
}
