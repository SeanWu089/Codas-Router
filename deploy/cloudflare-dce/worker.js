import {tpnJournal} from '../../src/tpn-journal.js';
import {probeName} from '../../src/tpn-probe.js';
import {resolveTpnGrant} from '../../src/tpn-grant.js';
import {tpnBroker} from '../../src/tpn-broker.js';
import {browserPage} from '../../src/dce-owner-browser.js';
import {DurableObject} from 'cloudflare:workers';
import {createHash,randomBytes,timingSafeEqual,createPrivateKey} from 'node:crypto';
import {applyDceJournalAction} from '../../src/dce-journal-transition.js';
import {readDceMemberPresence} from '../../src/dce-member-presence.js';
import {isNodeId,isNetworkId} from '../../src/network-identity.js';
import {classifyDceCoreFailure,selectDceCore,selectDceMcpIngress,createDceMcpIngress} from '../../src/dce-mcp-ingress.js';
import {createDceWssBroker} from '../../src/dce-wss-broker.js';
import {readWssBody,decodeWssBody,parseWssMessage,encodeWssMessage,validMessageId} from '../../src/dce-wss-protocol.js';
import {dceDiscoveryResponse,dceToolAuthResponse,isModernMcp,prepareModernMcp,modernMcpResponse} from '../../src/dce-mcp-discovery.js';
import {createDceOAuthService} from '../../src/dce-oauth-service.js';
import {createDceOAuthSqlStore} from '../../src/dce-oauth-sql-store.js';
import {DCE_TASK_ACTIONS,applyDceTaskAction} from '../../src/dce-task-transition.js';
import {createDceTaskSqlStore} from '../../src/dce-task-sql-store.js';
import {createDceRemoteTaskBroker} from '../../src/dce-remote-task-broker.js';
import {dcePublicGrantHash} from '../../src/dce-task-identity.js';
import {parseWorkspaceLiteCall,workspaceLiteTools} from '../../src/dce-workspace-tools.js';
import {createDceOwnerAccess,createDceOwnerCheck,checkDceAccessContext,checkDcePublicKeys} from '../../src/dce-owner-access.js';
import {createDceOwnerTransport,OWNER_MEMBER_ACTIONS,OWNER_ADMIN_ACTIONS} from '../../src/dce-owner-transport.js';

const actions=new Set(['bootstrap','status','ack','acquire','verify','verify-state','renew','release','begin-revision','commit-revision','recover-revision','fetch-revision','network-view']);
const workspaceNames=new Set(workspaceLiteTools().map(t=>t.name));
const connectorEnabled=env=>desktopEnabled(env)&&env.DCE_TPN_CONNECTOR==='plugin-v1'&&env.DCE_WORKSPACE_TOOL_PROFILE==='workspace-lite-v1';
const desktopEnabled=env=>ownerEnabled(env)&&env.DCE_TPN_CLIENT==='desktop-v1'&&env.DCE_MCP_GATEWAY_ORIGIN==='https://'+env.DCE_TPN_PROBE_HOST;
const ownerEnabled=env=>env.DCE_MCP_GATEWAY_MODE==='shared-wss-v1'&&env.DCE_WORKSPACE_OWNER_MODE==='owner-v2';
const remoteEnabled=env=>env.DCE_MCP_GATEWAY_MODE==='shared-wss-v1'&&env.DCE_REMOTE_TASK_MODE==='remote-workspace-v1';
const remoteActions=new Set(['task-submit','task-attest','task-start','task-target-start-state']);
const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store'}});
// Fixed diagnostic categories only. Never log URLs, request headers, query
// parameters, RPC IDs, OAuth claims, authorization codes, or request bodies.
function trace(stage,response,coreFailure,elapsedMs){
  console.log(JSON.stringify({event:'dce_mcp_stage',stage,http:response.status,
    core_failure:coreFailure,gateway_ms:elapsedMs}));
  return response;
}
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
  constructor(ctx,env){super(ctx,env);this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS dce_state (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)');
    if(remoteEnabled(env))this.tasks=createDceTaskSqlStore(ctx.storage);
    if(ownerEnabled(env)&&env.DCE_MCP_GATEWAY_ORIGIN==='https://'+env.DCE_TPN_PROBE_HOST)
      this.probes=tpnBroker({
        journal:desktopEnabled(env)?tpnJournal(ctx.storage):null,
        findBinding:key=>{
          const matches=this.ctx.getWebSockets().filter(ws=>ws.readyState===1&&ws.deserializeAttachment()?.probeBinding?.key===key);
          return matches.length===1?matches[0].deserializeAttachment().nodeId:null;
        },socketFor:id=>this.memberSocket(id),core:()=>this.coreRoute(),
        grantFor:ws=>resolveTpnGrant(ws.deserializeAttachment(),
          attachment=>this.ownerTransport().dispatchMember(attachment,'owner-current',{}),
          this.env.DCE_TPN_SIGNED_GRANT_PINS)});
    this.wss=createDceWssBroker({readRoute:()=>this.coreRoute(),findSocket:id=>this.memberSocket(id)});
    if(this.tasks)this.remote=createDceRemoteTaskBroker({networkId:config(env).networkId,readRoute:()=>this.coreRoute(),findSocket:id=>this.memberSocket(id),authorizeSubmission:async({submission})=>this.ctx.storage.transactionSync(()=>JSON.stringify(this.tasks.get(submission.id))===JSON.stringify(submission))});
    if(env.DCE_MCP_GATEWAY_MODE==='shared-wss-v1')this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping','pong'));
  }
  currentState(){const c=config(this.env),row=[...this.ctx.storage.sql.exec('SELECT value FROM dce_state WHERE id=1')][0],state=row?JSON.parse(row.value):null;return state?.ownerPublicKey===c.ownerPublicKey&&state.election?.domain===c.domain?state:null;}
  ownerTransport(){
    if(!ownerEnabled(this.env))throw Error('Owner authority disabled');
    const c=config(this.env);
    return this.workspaceOwner??=createDceOwnerTransport({storage:this.ctx.storage,networkId:c.networkId,ownerId:c.ownerId,issuer:c.domain,ownerPublicKey:c.ownerPublicKey,
      platforms:JSON.parse(this.env.DCE_OWNER_NODE_PLATFORMS),memberAllowed:(id,verifier)=>this.memberAllowed(id,verifier),verifierFor:id=>JSON.parse(this.env.DCE_NODE_TOKEN_HASHES)[id]});
  }
  coreRoute(){const c=config(this.env);return selectDceCore({state:this.currentState(),networkId:c.networkId,ownerId:c.ownerId});}
  memberAllowed(id,verifier,state=this.currentState()){const c=config(this.env),e=state?.election,m=e?.manifest;return isNodeId(id)&&typeof verifier==='string'&&/^[a-f0-9]{64}$/.test(verifier)&&JSON.parse(this.env.DCE_NODE_TOKEN_HASHES)[id]===verifier&&e?.protocol===2&&!e.pending&&m?.networkId===c.networkId&&m.ownerId===c.ownerId&&m.eligible.includes(id)&&m.members.includes(id)&&!m.revoked.includes(id)&&e.acknowledged.includes(id);}
  memberSocket(id,state){const sockets=this.ctx.getWebSockets(id).filter(s=>s.readyState===1);if(sockets.length!==1)return null;const a=sockets[0].deserializeAttachment();return a?.nodeId===id&&this.memberAllowed(id,a.verifier,state)?sockets[0]:null;}
  presence(actor,state=this.currentState(),observations){
    return readDceMemberPresence({state,actor,observe:id=>{
          if(observations?.has(id))return observations.get(id);
          const sockets=this.ctx.getWebSockets(id).filter(ws=>ws.readyState===1);
          const ws=this.memberSocket(id,state);
          const lastPing=ws?this.ctx.getWebSocketAutoResponseTimestamp?.(ws)?.getTime():undefined;
          const observation={socketCount:sockets.length,admitted:!!ws,lastPing};
          observations?.set(id,observation);
          return observation;
        }});
  }
  // Save only what the subscriber actually saw. A newly joined peer can
  // send its first ping after the join notification. Auto-pong does not
  // wake the object, so compare at the next existing renewal.
  presenceDigest(view){
    return view ? hash(JSON.stringify(view.devices.map(d=>[d.id,d.presence]))) : null;
  }
  notify(kind,lease){
    // Only opted-in clients receive events. No secrets, grants or proof
    // material are included. The actual journal is always authoritative.
    const data=encodeWssMessage({type:'control-change',kind,...(lease?{
      epoch:lease.epoch,leader:lease.ownerId,expiresAt:lease.expiresAt}:{})});
    const state=lease?this.currentState():null;
    const observations=new Map();
    for(const peer of this.ctx.getWebSockets()){
      try{
        const a=peer.deserializeAttachment();
        if(peer.readyState!==1||a?.watch!==1)continue;
        if(lease&&!this.memberAllowed(a.nodeId,a.verifier,state))continue;
        peer.send(data);
        if(lease && a.presenceDigest!==null &&
            a.presenceDigest!==this.presenceDigest(this.presence(a.nodeId,state,observations))){
          // Invalidate once, including pre-upgrade cached views. A new
          // snapshot re-arms this check. No timer or new HTTP polling.
          peer.serializeAttachment({...a,presenceDigest:null});
          peer.send(encodeWssMessage({type:'control-change',kind:'presence'}));
        }
      }catch{try{peer.close(1011,'resync');}catch{}}
    }
  }
  // Only the authenticated attachment identifies the actor. No writes,
  // token forwarding or grant inheritance from the caller's frame.
  controlRead(ws,m){
    if(!validMessageId(m.id))return;
    const reply={type:'control-result',id:m.id,ok:false};
    try{
      const a=ws.deserializeAttachment(),actor=a.nodeId,state=this.currentState();
      if(this.memberSocket(actor,state)!==ws||!m.payload||Array.isArray(m.payload)||
         typeof m.payload!=='object'||JSON.stringify(m.payload).length>4096)throw Error();
      if(m.action!=='verify-state'&&Object.keys(m.payload).length)throw Error();
      if(m.action==='owner-current'){
        reply.result=this.ownerTransport().dispatchMember(a,'owner-current',{});
      }else{
        if(!['status','snapshot','verify-state'].includes(m.action))throw Error();
        const token=m.payload.claim?.fencingToken;
        const r=applyDceJournalAction({state,actor,config:config(this.env),now:Date.now(),
          action:m.action==='snapshot'?'status':m.action,payload:m.payload,
          presentedTokenHash:typeof token==='string'?hash(token):undefined});
        if(r.changed||r.result==null)throw Error();
        reply.result=m.action==='snapshot'?{state:r.result,presence:this.presence(actor,state)}:r.result;
      }
      if(m.action==='snapshot'){
        ws.serializeAttachment({...a,watch:1,presenceDigest:this.presenceDigest(reply.result.presence)});
      }else if(a.watch!==1)ws.serializeAttachment({...a,watch:1,presenceDigest:null});
      reply.ok=true;
    }catch{/* Pending revisions require a new membership handshake. */}
    ws.send(encodeWssMessage(reply));
    if(!reply.ok&&m.action==='status')ws.close(1008,'refresh membership');
  }
  async webSocketMessage(ws,message){
    if(this.env.DCE_MCP_GATEWAY_MODE!=='shared-wss-v1'){this.webSocketClose(ws);ws.close(1008,'disabled');return;}
    let m;try{m=parseWssMessage(message);}catch{this.webSocketClose(ws);ws.close(1008,'invalid frame');return;}
    if(m.type==='control-read'){this.controlRead(ws,m);return;}
    if(this.probes&&['tpn-join','tpn-result'].includes(m.type)){this.probes.receive(ws,m);return;}
    if(m.type==='target-result'){this.remote?.receive(ws,message);return;}
    if(m.type!=='remote-dispatch'){this.wss.receive(ws,message);return;}
    if(!this.remote||!validMessageId(m.id)||!validMessageId(m.parentId))return;
    let result={state:'denied'};
    try{
      // Resolve the original authenticated, still-pending public request.
      // The Core cannot supply a replacement bearer or tool payload.
      const p=this.wss.remoteContext(ws,m.parentId,true),task=m.task;
      if(p&&task&&task.expiresAt<=p.deadline&&task.publicGrantHash===dcePublicGrantHash(p.token)&&task.payload===JSON.stringify(p.payload)&&parseWorkspaceLiteCall(p.payload)){
        const explicit=p.payload.params.arguments?.device_id;
        if(explicit===undefined||explicit===task.targetNodeId){
          const status=await this.env.DCE_OAUTH_AUTHORITY.getByName('codas-dce-oauth-primary').fetch(new Request(this.env.DCE_MCP_GATEWAY_ORIGIN+'/oauth/token-status',{method:'POST',headers:{authorization:'Bearer '+p.token}}));
          if(status.ok&&(await status.json()).active===true&&this.wss.remoteContext(ws,m.parentId))result=await this.remote.dispatch(ws,task,p.token);
        }
      }
    }catch{result={state:'uncertain'};}
    try{
      if(result.state==='completed')result={state:'completed',body:Buffer.from(result.result).toString('base64')};
      if(ws.readyState===1&&this.wss.remoteContext(ws,m.parentId))ws.send(encodeWssMessage({type:'remote-result',id:m.id,result}));
    }catch{/* No retry after a possibly executed task. */}
  }
  webSocketClose(ws){this.probes?.close(ws);this.wss.close(ws);this.remote?.close(ws);this.notify('presence');}
  webSocketError(ws){this.webSocketClose(ws);}
  async fetch(request){
    try{
      const pathname=new URL(request.url).pathname;
      // These two routes are binding-internal only. The public Worker
      // constructs the request, never forwards client-provided trust fields.
      if(pathname==='/workspace-owner-member'||pathname==='/workspace-owner-admin'){
        if(!ownerEnabled(this.env)||request.method!=='POST')return json({error:'not_found'},404);
        const body=await boundedBody(request,131072);
        let transport;
        try{transport=this.ownerTransport();}
        catch(e){return json({error:e instanceof SyntaxError?'owner_config_invalid':e.message==='DCE_OWNER_TRANSPORT_REFUSED'?'owner_platforms_invalid':'owner_storage_unavailable'},503);}
        try{
        const result=pathname==='/workspace-owner-member'
          ?transport.dispatchMember({nodeId:body.actor,verifier:body.verifier},body.action,body.payload)
          :transport.dispatchVerifiedOwner(body.action,body.payload);
        if(!['owner-current','owner-history','owner-pair-state','current','pending'].includes(body.action))this.notify('owner');
        return json({result});
        }catch(e){
          if(e.message==='DCE_OWNER_TRANSPORT_REFUSED')return json({error:'owner_member_or_payload_refused'},403);
          if(e.message==='DCE_OWNER_AUTHORITY_REFUSED')return json({error:'owner_authority_refused'},403);
          return json({error:'owner_operation_rejected'},400);
        }
      }
      if(pathname==='/wss-connect'){
        if(this.env.DCE_MCP_GATEWAY_MODE!=='shared-wss-v1'||request.method!=='GET'||request.headers.get('upgrade')?.toLowerCase()!=='websocket')return json({error:'not_found'},404);
        const id=request.headers.get('x-dce-internal-node'),verifier=request.headers.get('x-dce-internal-verifier');
        if(!this.memberAllowed(id,verifier))return json({error:'not_admitted'},403);
        // Do not replace an existing authenticated socket. Reconnect only
        // once its predecessor has closed. No authority is granted here.
        if(this.ctx.getWebSockets(id).some(s=>s.readyState===1))return json({error:'duplicate_session'},409);
        if(this.ctx.getWebSockets().length>=128)return json({error:'connection_limit'},503);
        const [client,server]=Object.values(new WebSocketPair());this.ctx.acceptWebSocket(server,[id]);server.serializeAttachment({nodeId:id,verifier});server.send(JSON.stringify({type:'ready',version:1,controlReads:1}));this.notify('presence');return new Response(null,{status:101,webSocket:client});
      }
      if(pathname==='/wss-dispatch'||pathname==='/tpn-checked-dispatch'){
        if(this.env.DCE_MCP_GATEWAY_MODE!=='shared-wss-v1'||request.method!=='POST')return json({error:'not_found'},404);
        if(this.probes&&pathname==='/tpn-checked-dispatch'){
          // Only this internal route accepts probes. No socket lookup or
          // workspace dispatch until the authority confirms a live grant.
          const began=Date.now();
          const auth=request.headers.get('authorization');
          const checkAccess=()=>this.env.DCE_OAUTH_AUTHORITY.getByName('codas-dce-oauth-primary').fetch(
            new Request(this.env.DCE_MCP_GATEWAY_ORIGIN+'/internal/tpn-status',{method:'POST',headers:{authorization:auth}}));
          const status=await checkAccess();
          if(status.status===401)return json({error:'invalid_token'},401);
          const verified=status.ok?await status.json():null;
          if(verified?.active!==true||!/^[a-f0-9]{64}$/.test(verified.affinity))return json({error:'authorization_unavailable'},503);
          let elapsed=Date.now()-began;
          const checked=new Request(request);
          checked.headers.set('x-tpn-affinity',verified.affinity);
          const operation=request.headers.get('x-codas-operation');
          if(operation!==null&&(!desktopEnabled(this.env)||verified.desktopClient!==true))return json({error:'desktop_grant_required'},403);
          const plugin=connectorEnabled(this.env)&&verified.connectorClient===true&&verified.desktopClient===false&&operation===null;
          if(connectorEnabled(this.env)&&operation===null&&!plugin)return json({error:'tpn_client_required'},403);
          // A group can spend more time in flight. Recheck the original
          // connector grant immediately before releasing any collected text.
          const beforeRelease=async()=>{
            const start=Date.now();
            const response=await checkAccess();
            if(response.status===401)return json({error:'invalid_token'},401);
            const next=response.ok?await response.json():null;
            if(next?.active!==true||next.affinity!==verified.affinity||
               next.connectorClient!==true||next.desktopClient!==false)return json({error:'authorization_unavailable'},503);
            elapsed+=Date.now()-start;
            return null;
          };
          const result=await this.probes.probe(checked,()=>this.wss.dispatch(checked),plugin,beforeRelease);
          if(result.headers.get('x-tpn-direct')==='1'){
            result.headers.set('x-tpn-oauth-ms',String(elapsed));
            result.headers.set('x-tpn-journal-ms',String(Date.now()-began));
          }
          return result;
        }
        if(pathname==='/tpn-checked-dispatch')return json({error:'authorization_unavailable'},503);
        if(this.probes)return await this.probes.probe(request,()=>this.wss.dispatch(request));
        return await this.wss.dispatch(request);
      }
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
      if(action==='network-view'){
        if(this.env.DCE_MCP_GATEWAY_MODE!=='shared-wss-v1')return json({error:'not_found'},404);
        if(Object.keys(payload??{}).length||packet!==undefined)return json({error:'invalid_request'},400);
        const result=this.presence(actor);
        return result?json({result}):json({error:'not_admitted'},403);
      }
      let changed=false;
      const result=this.ctx.storage.transactionSync(()=>{
        const row=[...this.ctx.storage.sql.exec('SELECT value FROM dce_state WHERE id=1')][0];
        const state=row?JSON.parse(row.value):null;
        if(DCE_TASK_ACTIONS.includes(action)){
          if(!remoteEnabled(this.env)||!this.tasks||!remoteActions.has(action)||!state||state.ownerPublicKey!==c.ownerPublicKey||state.election?.domain!==c.domain||state.election?.manifest?.networkId!==c.networkId||state.election?.manifest?.ownerId!==c.ownerId)return null;
          return applyDceTaskAction({state,actor,action,payload,now:Date.now(),presentedTokenHash:typeof payload.claim?.fencingToken==='string'?hash(payload.claim.fencingToken):undefined,store:this.tasks});
        }
        const r=applyDceJournalAction({state,actor,action,payload,packet,config:c,now:Date.now(),newToken:token,newTokenHash:hash(token),presentedTokenHash:typeof payload.claim?.fencingToken==='string'?hash(payload.claim.fencingToken):undefined});
        changed=r.changed;
        if(changed)this.ctx.storage.sql.exec('INSERT INTO dce_state(id,value) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',JSON.stringify(r.state));
        return r.result;
      });
      if(changed){
        if(action==='renew')this.notify('lease',result);
        else this.notify(action==='ack'?'presence':'authority');
      }
      return json({result});
    }catch{return json({error:'dce_operation_rejected'},400);}
  }
}
const oauthPaths=new Set(['/.well-known/oauth-authorization-server','/authorize','/register','/token','/revoke','/oauth/token-status']);
const oauthReady=env=>env.DCE_OAUTH_MODE==='independent-v1'&&env.DCE_OWNER_CONSENT_MODE==='cloudflare-access-v1'&&!!env.DCE_OAUTH_AUTHORITY&&['DCE_OAUTH_SIGNING_KEY','DCE_OAUTH_KEY_ID','DCE_OAUTH_OWNER_SUBJECT','DCE_OWNER_ACCESS_TEAM','DCE_OWNER_ACCESS_AUDIENCE','DCE_OWNER_ACCESS_IDENTITY','DCE_OAUTH_REDIRECT_ORIGINS'].every(key=>typeof env[key]==='string'&&env[key].length>0);
// Separate independent authorization storage. A Core election, restart or
// journal outage cannot change these grant records. No default enablement.
export class CodasDceOAuthAuthority extends DurableObject{
  constructor(ctx,env){super(ctx,env);this.authority=createDceOAuthSqlStore(ctx.storage);}
  async fetch(request){
    try{
      if(!oauthReady(this.env))return json({error:'oauth_not_provisioned'},503);
      const authenticateOwner=createDceOwnerAccess({teamDomain:this.env.DCE_OWNER_ACCESS_TEAM,audience:this.env.DCE_OWNER_ACCESS_AUDIENCE,ownerIdentity:this.env.DCE_OWNER_ACCESS_IDENTITY});
      // Only the explicitly configured issuer changes lifetime. Other issuers
      // and the shared PKCE library retain their 600 second default.
      const ttl = this.env.DCE_OAUTH_ACCESS_TTL_SECONDS ?? '600';
      if (ttl !== '600' && ttl !== '3600') throw Error('Invalid access lifetime');
      const service=createDceOAuthService({accessTtlSeconds:Number(ttl),desktop:desktopEnabled(this.env),issuer:this.env.DCE_MCP_GATEWAY_ORIGIN,keyId:this.env.DCE_OAUTH_KEY_ID,privateKey:createPrivateKey(this.env.DCE_OAUTH_SIGNING_KEY),ownerSubject:this.env.DCE_OAUTH_OWNER_SUBJECT,redirectOrigins:JSON.parse(this.env.DCE_OAUTH_REDIRECT_ORIGINS),authenticateOwner,authority:this.authority});
      return await service(request);
    }catch{return json({error:'oauth_unavailable'},503);}
  }
}
export default{async fetch(request,env,ctx){
  const entered=Date.now();
  const u=new URL(request.url),action=u.pathname.startsWith('/v2/')?u.pathname.slice(4):'';
  if(request.method==='GET'&&u.pathname==='/health/owner-verifier'&&!u.search&&env.DCE_OWNER_CHECK_MODE==='read-only-v1'&&env.DCE_OAUTH_MODE==='disabled'&&env.DCE_MCP_GATEWAY_MODE==='disabled'&&u.origin===env.DCE_MCP_GATEWAY_ORIGIN){const result=await checkDcePublicKeys(env.DCE_OWNER_ACCESS_TEAM);return json(result,result.public_keys_ready?200:503);}
  if(u.pathname==='/authorize'&&env.DCE_OWNER_CHECK_MODE==='read-only-v1'&&env.DCE_OAUTH_MODE==='disabled'&&env.DCE_MCP_GATEWAY_MODE==='disabled'){
    if(u.origin!==env.DCE_MCP_GATEWAY_ORIGIN)return json({owner_verified:false,error:'origin_mismatch',check_version:3},403);
    try{const accessConfig={teamDomain:env.DCE_OWNER_ACCESS_TEAM,audience:env.DCE_OWNER_ACCESS_AUDIENCE,ownerIdentity:env.DCE_OWNER_ACCESS_IDENTITY};return await createDceOwnerCheck({authenticateOwner:createDceOwnerAccess(accessConfig),checkProviderIdentity:()=>checkDceAccessContext(ctx?.access,accessConfig)})(request);}catch{return json({owner_verified:false,error:'verification_unavailable',check_version:3},503);}
  }
  if(oauthPaths.has(u.pathname)){
    if(!oauthReady(env)||u.origin!==env.DCE_MCP_GATEWAY_ORIGIN)return json({error:'oauth_not_provisioned'},503);
    try{return trace('oauth:'+u.pathname,await env.DCE_OAUTH_AUTHORITY.getByName('codas-dce-oauth-primary').fetch(request));}catch{return trace('oauth_unavailable',json({error:'oauth_unavailable'},503));}
  }
  if(['/mcp','/.well-known/oauth-protected-resource','/.well-known/oauth-protected-resource/mcp'].includes(u.pathname)){
    if(!['shared-issuer-v1','shared-wss-v1'].includes(env.DCE_MCP_GATEWAY_MODE)||!oauthReady(env))return json({error:'gateway_not_enabled'},503);
    try{
      config(env);
      if(env.DCE_MCP_GATEWAY_MODE==='shared-wss-v1'){
        if(u.origin!==env.DCE_MCP_GATEWAY_ORIGIN||u.search)return json({error:'not_found'},404);
        if(u.pathname==='/mcp'&&['GET','DELETE'].includes(request.method))return new Response(null,{status:405,headers:{allow:'POST','cache-control':'no-store'}});
        if(u.pathname==='/mcp'&&request.method==='POST'){
          const auth=request.headers.get('authorization')??'';
          const challenge='Bearer resource_metadata="'+u.origin+'/.well-known/oauth-protected-resource", scope="mcp:invoke"';
          let bytes;try{bytes=decodeWssBody(await readWssBody(request));}catch{return trace('body_limit',json({error:'request_too_large_or_unreadable'},413));}
          let payload;try{payload=JSON.parse(bytes.toString('utf8'));}catch{return trace('invalid_json',json({error:'invalid_request'},400));}
          // Discovery is a static public schema, not a Core or account data
          // operation. Every actual tool invocation remains OAuth fenced.
          // Schema rollout is explicit and independent of node authorization.
          const toolProfile=env.DCE_WORKSPACE_TOOL_PROFILE;
          const options={multipleReads:connectorEnabled(env)&&!request.headers.has('x-codas-operation')};
          const modern=isModernMcp(payload,request.headers),prepared=modern?prepareModernMcp(payload,request.headers,toolProfile,connectorEnabled(env),options):null;
          if(prepared?.response)return trace('modern_discovery',prepared.response);
          const discovery=modern?null:dceDiscoveryResponse(payload,toolProfile,options);if(discovery)return trace('discovery:'+payload.method,discovery);
          const unauthorized=(invalid=false)=>{const header=challenge+', error="'+(invalid?'invalid_token':'insufficient_scope')+'", error_description="Connect Codas DCE to invoke this tool"';return trace(invalid?'invalid_token':'missing_token',dceToolAuthResponse(payload,header,invalid,modern,toolProfile)??new Response(null,{status:401,headers:{'cache-control':'no-store','www-authenticate':header}}));};
          if(!/^Bearer [^\s]+$/.test(auth)||auth.length>8200)return unauthorized(Boolean(auth));
          // Verify independent OAuth before routing. The local Router also
          // independently validates live OAuth and DCE admission at execution.
          const tpn=ownerEnabled(env)&&env.DCE_MCP_GATEWAY_ORIGIN==='https://'+env.DCE_TPN_PROBE_HOST;
          const operation=request.headers.has('x-codas-operation');
          const rpc=prepared?.legacy??payload;
          const call=parseWorkspaceLiteCall(rpc,options);
          if(toolProfile==='workspace-lite-v1'&&rpc?.method==='tools/call'&&workspaceNames.has(rpc.params?.name)){
            if(!call)return json({error:'invalid_workspace_call'},400);
            // Workspace Lite never falls back to a relay when TPN is disabled.
            if(!desktopEnabled(env)||!operation&&!connectorEnabled(env))return json({error:'tpn_unavailable'},503);
          }
          if(operation&&(!desktopEnabled(env)||!call))return json({error:'desktop_unavailable'},403);
          const localCheck=tpn&&(operation||connectorEnabled(env)&&call||probeName(prepared?.legacy??payload)||call?.name==='read');
          const headers=new Headers(prepared?.headers??request.headers);
          headers.delete('x-tpn-affinity');
          if(operation)headers.set('x-codas-operation',request.headers.get('x-codas-operation'));
          if(localCheck){
            headers.set('authorization',auth);
          }else{
            const status=await env.DCE_OAUTH_AUTHORITY.getByName('codas-dce-oauth-primary').fetch(new Request(u.origin+(tpn?'/internal/tpn-status':'/oauth/token-status'),{method:'POST',headers:{authorization:auth}}));
            if(status.status===401)return unauthorized(true);
            const verified=status.ok?await status.json():null;
            if(verified?.active!==true)return trace('authorization_unavailable',json({error:'authorization_unavailable'},503));
            if(tpn&&/^[a-f0-9]{64}$/.test(verified.affinity))headers.set('x-tpn-affinity',verified.affinity);
          }
          try{let response=await env.DCE_JOURNAL.getByName('codas-dce-v2-primary').fetch(new Request(localCheck?'https://dce.internal/tpn-checked-dispatch':'https://dce.internal/wss-dispatch',{method:'POST',headers,body:prepared?JSON.stringify(prepared.legacy):bytes,duplex:'half'}));
            if(localCheck&&response.status===401)return unauthorized(true);
            const direct=localCheck&&response.headers.get('x-tpn-direct')==='1';
            if(direct){
              const reply=await response.json();
              const sc=reply.result?.structuredContent;
              if(sc?.tpn_route==='direct'){
                sc.tpn_gateway_ms=Date.now()-entered;
                if(connectorEnabled(env))sc.tpn_entered_ms=entered;
                sc.tpn_oauth_ms=Number(response.headers.get('x-tpn-oauth-ms'));
                if(response.headers.has('x-tpn-journal-ms'))sc.tpn_journal_ms=Number(response.headers.get('x-tpn-journal-ms'));
              }
              response=Response.json(reply,{headers:{'cache-control':'no-store'}});
            }
            const output=modern?await modernMcpResponse(payload,response):response;
            if (!localCheck && output.status === 503 && rpc?.method==='tools/call' &&
                ['codas_list_devices','codas_dce_status'].includes(rpc?.params?.name)) {
              const elapsed = Date.now()-entered;
              return trace('core_dispatch',output,await classifyDceCoreFailure(output),elapsed);
            }
            return trace(direct?'tpn_direct':localCheck?'tpn_rejected':'core_dispatch',output);}catch{return trace('core_dispatch_unknown',json({error:'upstream_outcome_unknown',message:'The request may have executed. Check its result before submitting another request.'},502));}
        }
        // Reuse the existing stable discovery metadata, without an upstream.
        return await createDceMcpIngress({publicOrigin:env.DCE_MCP_GATEWAY_ORIGIN,sharedIssuerVerified:true,readRoute:async()=>null})(request);
      }
      const gateway=createDceMcpIngress({publicOrigin:env.DCE_MCP_GATEWAY_ORIGIN,sharedIssuerVerified:true,readRoute:async()=>{
        const response=await env.DCE_JOURNAL.getByName('codas-dce-v2-primary').fetch(new Request('https://dce.internal/mcp-route'));
        if(!response.ok)return null;return (await response.json()).result;
      }});
      return await gateway(request);
    }catch{return json({error:'gateway_unavailable'},503);}
  }
  // Owner review is a separate, opt-in administration surface. OAuth MCP
  // access and ordinary enrolled-member credentials never authorize it.
  if(u.pathname.startsWith('/authorize/workspace-owner/v2/')){
    const op=u.pathname.slice('/authorize/workspace-owner/v2/'.length);
    const browser=/^browser\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(op);
    if((browser||op==='session')&&request.method==='GET'&&ownerEnabled(env)&&oauthReady(env)&&u.origin===env.DCE_MCP_GATEWAY_ORIGIN&&!u.search){
      try{
        const authenticate=createDceOwnerAccess({teamDomain:env.DCE_OWNER_ACCESS_TEAM,audience:env.DCE_OWNER_ACCESS_AUDIENCE,ownerIdentity:env.DCE_OWNER_ACCESS_IDENTITY});
        if((await authenticate(request))?.identity!==env.DCE_OWNER_ACCESS_IDENTITY)return json({error:'owner_login_required'},403);
        if(browser)return browserPage();
        return new Response('Codas Owner session verified',{headers:{'content-type':'text/plain;charset=utf-8','cache-control':'no-store','content-security-policy':"default-src 'none'; connect-src 'self'; frame-ancestors 'none'"}});
      }catch{return json({error:'owner_authority_unavailable'},503);}
    }
    if(!ownerEnabled(env)||!oauthReady(env)||u.origin!==env.DCE_MCP_GATEWAY_ORIGIN||u.search||
       request.method!=='POST'||!OWNER_ADMIN_ACTIONS.includes(op))return json({error:'not_found'},404);
    const origin=request.headers.get('origin');
    if(op==='visit'&&origin!==u.origin)return json({error:'invalid_origin'},403);
    if((origin&&origin!==u.origin)||!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type')??''))return json({error:'invalid_request'},400);
    try{
      const authenticate=createDceOwnerAccess({teamDomain:env.DCE_OWNER_ACCESS_TEAM,audience:env.DCE_OWNER_ACCESS_AUDIENCE,ownerIdentity:env.DCE_OWNER_ACCESS_IDENTITY});
      if((await authenticate(request))?.identity!==env.DCE_OWNER_ACCESS_IDENTITY)return json({error:'owner_login_required'},403);
      const payload=await boundedBody(request,65536);
      return await env.DCE_JOURNAL.getByName('codas-dce-v2-primary').fetch(new Request('https://dce.internal/workspace-owner-admin',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:op,payload})}));
    }catch{return json({error:'owner_authority_unavailable'},503);}
  }
  const ownerMember=ownerEnabled(env)&&OWNER_MEMBER_ACTIONS.includes(action);
  const connect=u.pathname==='/v2/connect'&&request.method==='GET'&&u.origin===env.DCE_MCP_GATEWAY_ORIGIN&&env.DCE_MCP_GATEWAY_MODE==='shared-wss-v1'&&oauthReady(env)&&request.headers.get('upgrade')?.toLowerCase()==='websocket';
  if(u.search||!connect&&(request.method!=='POST'||!actions.has(action)&&!ownerMember&&!(remoteEnabled(env)&&remoteActions.has(action))))return json({error:'not_found'},404);
  const actor=request.headers.get('x-codassol-installation-id'),auth=request.headers.get('authorization')??'';
  if(!isNodeId(actor)||!/^Bearer [a-f0-9]{64}$/.test(auth))return json({error:'unauthorized'},401);
  // Pin only SHA-256 verifiers of high-entropy device secrets. The device
  // may generate its bearer locally and provision the verifier, never the
  // bearer or private recovery key, to the independent authority.
  let verifiers;try{config(env);verifiers=JSON.parse(env.DCE_NODE_TOKEN_HASHES);}catch{return json({error:'unavailable'},503);}
  const verifier=verifiers?.[actor];if(typeof verifier!=='string'||!/^[a-f0-9]{64}$/.test(verifier)||!timingSafeEqual(Buffer.from(verifier),Buffer.from(hash(auth.slice(7)))))return json({error:'unauthorized'},401);
  if(ownerMember){
    if(u.origin!==env.DCE_MCP_GATEWAY_ORIGIN)return json({error:'not_found'},404);
    let body;try{body=await boundedBody(request,65536);}catch{return json({error:'invalid_request'},400);}
    if(!body||Array.isArray(body)||Object.keys(body).length!==1||!Object.hasOwn(body,'payload'))return json({error:'invalid_request'},400);
    try{return await env.DCE_JOURNAL.getByName('codas-dce-v2-primary').fetch(new Request('https://dce.internal/workspace-owner-member',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({actor,verifier,action,payload:body.payload})}));}
    catch{return json({error:'owner_authority_unavailable'},503);}
  }
  if(connect){try{return await env.DCE_JOURNAL.getByName('codas-dce-v2-primary').fetch(new Request('https://dce.internal/wss-connect',{headers:{upgrade:'websocket','x-dce-internal-node':actor,'x-dce-internal-verifier':verifier}}));}catch{return json({error:'connection_unavailable'},503);}}
  let body;try{body=await boundedBody(request,['bootstrap','begin-revision'].includes(action)?330000:4096);}catch{return json({error:'invalid_request'},400);}
  if(!body||typeof body!=='object'||Array.isArray(body))return json({error:'invalid_request'},400);
  const payload=body.payload??{};if(!payload||typeof payload!=='object'||Array.isArray(payload))return json({error:'invalid_request'},400);
  try{return await env.DCE_JOURNAL.getByName('codas-dce-v2-primary').fetch(new Request('https://dce.internal/',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({actor,action,payload,packet:body.packet})}));}
  catch{return json({error:'unavailable'},503);}
}};
