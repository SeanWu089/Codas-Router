import {DurableObject} from 'cloudflare:workers';
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {applyDceJournalAction} from '../../src/dce-journal-transition.js';
import {isNodeId,isNetworkId} from '../../src/network-identity.js';
import {selectDceMcpIngress,createDceMcpIngress} from '../../src/dce-mcp-ingress.js';

const actions=new Set(['bootstrap','status','ack','acquire','verify','renew','release','begin-revision','commit-revision','recover-revision','fetch-revision']);
const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store'}});
const hash=v=>createHash('sha256').update(v).digest('hex');
async function boundedBody(request,limit){
  const reader=request.body?.getReader();if(!reader)return {};
  const chunks=[];let length=0;
  try{for(;;){const {value,done}=await reader.read();if(done)break;length+=value.byteLength;if(length>limit)throw Error('Too large');chunks.push(value);}}
  finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function config(env){
  const c={networkId:env.DCE_NETWORK_ID,ownerId:env.DCE_OWNER_ID,ownerPublicKey:env.DCE_OWNER_PUBLIC_KEY,bootstrapNodeId:env.DCE_BOOTSTRAP_NODE_ID,domain:env.DCE_PUBLIC_DOMAIN};
  if(!isNetworkId(c.networkId)||!isNetworkId(c.ownerId)||c.ownerId===c.networkId||!isNodeId(c.bootstrapNodeId)||typeof c.ownerPublicKey!=='string'||!/^https:\/\/[a-z0-9.-]+(?::443)?$/.test(c.domain??''))throw Error('DCE provisioning required');
  return c;
}
// A separate, versioned Durable Object. Never route a legacy lease request
// into this instance. The SQLite transaction commits encrypted packet and
// authority together, before any response can acknowledge a write.
export class CodasDceJournal extends DurableObject{
  constructor(ctx,env){super(ctx,env);this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS dce_state (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)');}
  async fetch(request){
    try{
      // Internal Durable Object route; only the authenticated Worker code
      // below can call this binding. Do not expose raw journal state.
      if(new URL(request.url).pathname==='/mcp-route'){
        const c=config(this.env);
        if(this.env.DCE_MCP_GATEWAY_MODE!=='shared-issuer-v1')return json({result:null});
        const origins=JSON.parse(this.env.DCE_MCP_NODE_ORIGINS);
        const row=[...this.ctx.storage.sql.exec('SELECT value FROM dce_state WHERE id=1')][0];
        const state=row?JSON.parse(row.value):null;
        const route=state?.ownerPublicKey===c.ownerPublicKey&&state.election.domain===c.domain?selectDceMcpIngress({state,networkId:c.networkId,ownerId:c.ownerId,origins,publicOrigin:this.env.DCE_MCP_GATEWAY_ORIGIN}):null;
        return json({result:route});
      }
      const {actor,action,payload,packet}=await request.json();
      const c=config(this.env),token=randomBytes(32).toString('hex');
      const result=this.ctx.storage.transactionSync(()=>{
        const row=[...this.ctx.storage.sql.exec('SELECT value FROM dce_state WHERE id=1')][0];
        const state=row?JSON.parse(row.value):null;
        const r=applyDceJournalAction({state,actor,action,payload,packet,config:c,now:Date.now(),newToken:token,newTokenHash:hash(token),presentedTokenHash:typeof payload.claim?.fencingToken==='string'?hash(payload.claim.fencingToken):undefined});
        if(r.changed)this.ctx.storage.sql.exec('INSERT INTO dce_state(id,value) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',JSON.stringify(r.state));
        return r.result;
      });
      return json({result});
    }catch{return json({error:'dce_operation_rejected'},400);}
  }
}
export default{async fetch(request,env){
  const u=new URL(request.url),action=u.pathname.startsWith('/v2/')?u.pathname.slice(4):'';
  if(['/mcp','/.well-known/oauth-protected-resource','/.well-known/oauth-protected-resource/mcp'].includes(u.pathname)){
    if(env.DCE_MCP_GATEWAY_MODE!=='shared-issuer-v1')return json({error:'gateway_not_enabled'},503);
    try{
      config(env);
      const gateway=createDceMcpIngress({publicOrigin:env.DCE_MCP_GATEWAY_ORIGIN,sharedIssuerVerified:true,readRoute:async()=>{
        const response=await env.DCE_JOURNAL.getByName('codas-dce-v2-primary').fetch(new Request('https://dce.internal/mcp-route'));
        if(!response.ok)return null;return (await response.json()).result;
      }});
      return await gateway(request);
    }catch{return json({error:'gateway_unavailable'},503);}
  }
  if(request.method!=='POST'||u.search||!actions.has(action))return json({error:'not_found'},404);
  const actor=request.headers.get('x-codassol-installation-id'),auth=request.headers.get('authorization')??'';
  if(!isNodeId(actor)||!/^Bearer [a-f0-9]{64}$/.test(auth))return json({error:'unauthorized'},401);
  // Pin only SHA-256 verifiers of high-entropy device secrets. The device
  // may generate its bearer locally and provision the verifier, never the
  // bearer or private recovery key, to the independent authority.
  let verifiers;try{config(env);verifiers=JSON.parse(env.DCE_NODE_TOKEN_HASHES);}catch{return json({error:'unavailable'},503);}
  const verifier=verifiers?.[actor];if(typeof verifier!=='string'||!/^[a-f0-9]{64}$/.test(verifier)||!timingSafeEqual(Buffer.from(verifier),Buffer.from(hash(auth.slice(7)))))return json({error:'unauthorized'},401);
  let body;try{body=await boundedBody(request,['bootstrap','begin-revision'].includes(action)?330000:4096);}catch{return json({error:'invalid_request'},400);}
  if(!body||typeof body!=='object'||Array.isArray(body))return json({error:'invalid_request'},400);
  const payload=body.payload??{};if(!payload||typeof payload!=='object'||Array.isArray(payload))return json({error:'invalid_request'},400);
  try{return await env.DCE_JOURNAL.getByName('codas-dce-v2-primary').fetch(new Request('https://dce.internal/',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({actor,action,payload,packet:body.packet})}));}
  catch{return json({error:'unavailable'},503);}
}};
