import {isNetworkId,isNodeId} from './network-identity.js';

// Only inspect bounded WSS errors from the Core. Never pass arbitrary
// Core response text into traces or consume the response sent to the client.
const coreFailures = new Set(['authorization_state_unavailable','core_authority_unavailable','local_busy']);
export async function classifyDceCoreFailure(response) {
  if (response.status !== 503) return undefined;
  try {
    if (response.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') return 'other';
    const bytes = await response.clone().arrayBuffer();
    if (bytes.byteLength > 1024) return 'other';
    const code = JSON.parse(new TextDecoder().decode(bytes))?.error;
    return coreFailures.has(code) ? code : 'other';
  } catch {
    return 'other';
  }
}

// Read ONLY the transactionally committed Witness state. A caller-supplied
// host, heartbeat, or cached previous Core can never select an upstream.
export function selectDceCore({state,networkId,ownerId,now=Date.now()}){
  const e=state?.election,m=e?.manifest,a=e?.authority,l=a?.lease;
  if(!isNetworkId(networkId)||!isNetworkId(ownerId)||e?.protocol!==2||m?.networkId!==networkId||m?.ownerId!==ownerId||e.pending||a?.version!==1||!Number.isSafeInteger(a.epoch)||a.epoch<1||!isNodeId(l?.ownerId)||!Number.isSafeInteger(l.expiresAt)||l.expiresAt<=now||!m.eligible?.includes(l.ownerId)||!m.members?.includes(l.ownerId)||m.revoked?.includes(l.ownerId)||!e.acknowledged?.includes(l.ownerId))return null;
  return {nodeId:l.ownerId,epoch:a.epoch,revision:m.revision,digest:m.digest};
}

export function selectDceMcpIngress({state,networkId,ownerId,origins,publicOrigin,now=Date.now()}){
  const core=selectDceCore({state,networkId,ownerId,now});if(!core)return null;
  try {
    const pins=new Map();
    for(const [id,value] of Object.entries(origins??{})){
      const u=new URL(value);
      if(!isNodeId(id)||u.protocol!=='https:'||u.username||u.password||u.pathname!=='/'||u.search||u.hash||u.origin===publicOrigin||[...pins.values()].includes(u.origin))return null;
      pins.set(id,u.origin);
    }
    const origin=pins.get(core.nodeId);if(!origin)return null;
    return {origin,...core};
  }catch{return null;}
}

const unavailable=()=>new Response(JSON.stringify({error:'core_authority_unavailable'}),{status:503,headers:{'content-type':'application/json','cache-control':'no-store'}});
// A transport failure after dispatch is not proof that the operation failed.
// Preserve that distinction for clients; never resend an ambiguous mutation.
const unknownOutcome=()=>new Response(JSON.stringify({error:'upstream_outcome_unknown',message:'The request may have executed. Check its result before submitting another request.'}),{status:502,headers:{'content-type':'application/json','cache-control':'no-store'}});
// Explicit opt-in for separately provisioned upstreams which both validate
// the SAME public OAuth issuer. This does not issue credentials, copy local
// owner tokens, or make the legacy Mac bearer valid on Windows.
export function createDceMcpIngress({publicOrigin,readRoute,fetchFn=fetch,sharedIssuerVerified=false}={}){
  const u=new URL(publicOrigin);
  if(u.protocol!=='https:'||u.username||u.password||u.pathname!=='/'||u.search||u.hash||typeof readRoute!=='function'||sharedIssuerVerified!==true)throw Error('Explicit shared public issuer and route authority required');
  const allowedHeaders=['authorization','content-type','accept','mcp-protocol-version','mcp-session-id','mcp-method','mcp-name'];
  return async request=>{
    const incoming=new URL(request.url);
    if(incoming.origin!==u.origin||incoming.search)return new Response(null,{status:404});
    if(request.method==='GET'&&['/.well-known/oauth-protected-resource','/.well-known/oauth-protected-resource/mcp'].includes(incoming.pathname)){
      // Discovery belongs to the fixed public origin; it does not depend on
      // the current Core or reveal the private upstream address.
      return Response.json({resource:u.origin+'/mcp',authorization_servers:[u.origin],bearer_methods_supported:['header'],scopes_supported:['mcp:invoke']},{headers:{'cache-control':'no-store'}});
    }
    if(incoming.pathname!=='/mcp'||request.method!=='POST')return new Response(null,{status:404});
    if(!/^Bearer [^\s]+$/.test(request.headers.get('authorization')??''))return new Response(null,{status:401,headers:{'cache-control':'no-store','www-authenticate':'Bearer resource_metadata="'+u.origin+'/.well-known/oauth-protected-resource"'}});
    let route;
    try{route=await readRoute();}catch{return unavailable();}
    if(!route||!isNodeId(route.nodeId)||!Number.isSafeInteger(route.epoch)||route.epoch<1)return unavailable();
    // Never retry a request on another Core after an ambiguous response.
    // Strip caller-supplied routing/authority headers and pin HTTPS origin.
    let target;
    try{target=new URL(route.origin);if(target.protocol!=='https:'||target.origin===u.origin||target.username||target.password||target.pathname!=='/'||target.search||target.hash)return unavailable();}catch{return unavailable();}
    const headers=new Headers();for(const k of allowedHeaders){const v=request.headers.get(k);if(v!==null)headers.set(k,v);}
    try{
      const upstream=await fetchFn(target.origin+'/mcp',{method:'POST',headers,body:request.body,redirect:'manual',duplex:'half',signal:request.signal});
      if(upstream.status>=300&&upstream.status<400){await upstream.body?.cancel();return unknownOutcome();}
      // Backend must validate both OAuth and its own live lease. Do not
      // expose Set-Cookie, redirect locations or node-specific host headers.
      const out=new Headers({'cache-control':'no-store'});for(const k of ['content-type','mcp-session-id','mcp-protocol-version','www-authenticate','retry-after']){const v=upstream.headers.get(k);if(v!==null)out.set(k,v);}
      return new Response(upstream.body,{status:upstream.status,headers:out});
    }catch{return unknownOutcome();}
  };
}
