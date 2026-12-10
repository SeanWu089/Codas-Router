import assert from 'node:assert/strict';
import http from 'node:http';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocket,WebSocketServer} from 'ws';
import {newNetworkIdentity,newNodeId} from '../../src/network-identity.js';
import {createDceElectionState,applyDceElectionAction} from '../../src/dce-election.js';
import {selectDceCore} from '../../src/dce-mcp-ingress.js';
import {createBroker} from './broker.mjs';

// All networking is loopback; only ephemeral synthetic identities and
// disposable files. No DevSpace, production configuration or cloud access.
const orders=[['http','sse','wss'],['sse','wss','http'],['wss','http','sse']];
const order=Number(process.argv[2]??0);assert.ok(Number.isInteger(order)&&order>=0&&order<orders.length);
const modes=orders[order];
const n=newNetworkIdentity(),a=n.coreNodeId,b=newNodeId(),ids=[a,b];
const hash=x=>createHash('sha256').update(x).digest('hex');
const ledger={version:2,networkId:n.networkId,ownerId:n.ownerId,revision:1,nodes:ids.map((nodeId,i)=>({nodeId,label:'Fixture '+i,platform:i?'win32':'darwin',credentialHash:randomBytes(32).toString('base64url'),coreAllowed:true,revoked:false}))};
const domain='https://mcp.example.test';
const matches=(x,y)=>x&&y&&['nodeId','epoch','revision','digest'].every(k=>x[k]===y[k]);
const makeAuthority=()=>{
 let now=1000000,state=createDceElectionState({ledger,domain,durability:'journal'});
 const coord={networkId:n.networkId,ownerId:n.ownerId,revision:1,digest:state.manifest.digest};
 const act=(actor,action,payload={})=>{const token=randomBytes(32).toString('hex'),r=applyDceElectionAction({state,actor,action,payload,now,newToken:token,newTokenHash:hash(token)});state=r.state;return r.result;};
 for(const id of ids)assert.equal(act(id,'ack',{...coord,durable:true}),true);
 const route=()=>selectDceCore({state:{election:state},networkId:n.networkId,ownerId:n.ownerId,now});
 const elect=id=>{const r=act(id,'acquire',{...coord,observedEpoch:state.authority.epoch});return r?.epoch??null;};
 return {route,elect,expire(){now+=31000},block(){state={...state,pending:{manifest:state.manifest}}}};
};
const json=(res,status,value)=>{if(res.destroyed||res.writableEnded)return;res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(value));};
const bounded=async req=>{let size=0,parts=[];for await(const v of req){size+=v.length;if(size>65536)throw Error('too large');parts.push(v);}return JSON.parse(Buffer.concat(parts).toString());};
const post=async(url,body,auth)=>{const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json',...(auth?{authorization:'Bearer '+auth}:{})},body:JSON.stringify(body),signal:AbortSignal.timeout(4000)});return {status:r.status,body:await r.json()};};
const listen=async server=>{server.listen(0,'127.0.0.1');await once(server,'listening');return 'http://127.0.0.1:'+server.address().port;};
const stopServer=async server=>{server.closeAllConnections();await new Promise(r=>server.close(r));};
const wait=async pred=>{for(let i=0;i<100;i++){if(pred())return;await delay(10);}throw Error('session registration timed out');};
const percent=(values,p)=>{const a=[...values].sort((x,y)=>x-y);return +a[Math.max(0,Math.ceil(a.length*p)-1)].toFixed(3);};
const fixture=await mkdtemp(path.join(tmpdir(),'codas-transport-'));
try {
 const expected=new Map();for(const id of ids){const marker=randomUUID();expected.set(id,marker);await writeFile(path.join(fixture,id),marker);}
 const rows=[];
 for(const mode of modes){
  const authority=makeAuthority(),broker=createBroker({route:authority.route,timeoutMs:300,maxPending:32});
  const secrets=new Map(ids.map(id=>[id,randomBytes(32).toString('hex')]));
  const publicToken=randomBytes(32).toString('hex');
  const authenticate=req=>ids.find(id=>req.headers.authorization==='Bearer '+secrets.get(id));
  const sseSessions=new Map(),clients=new Map(),servers=[],origins=new Map(),allSockets=new Set();
  let dispatches=0,postReplies=0,wireMessages=0,requestBytes=0,responseBytes=0,late=0;
  async function execute(nodeId,msg){
   const {claim,payload}=msg;
   if(!matches(claim,authority.route())||claim.nodeId!==nodeId)return {status:503,error:'core_authority_unavailable'};
   if(payload?.method!=='read_fixture'||payload.auth!==publicToken)return {status:403,error:'fixture_denied'};
   dispatches++;
   const marker=await readFile(path.join(fixture,nodeId),'utf8');
   if(payload.delay)await delay(payload.delay);
   if(payload.drop)return null;
   return {status:200,nodeId,epoch:claim.epoch,marker};
  }
  const record=(obj,direction)=>{const size=Buffer.byteLength(JSON.stringify(obj));if(direction==='request')requestBytes+=size;else responseBytes+=size;wireMessages++;};
  const resultMessage=async(id,msg)=>{record(msg,'request');const result=await execute(id,msg);if(result===null)return null;const value={id:msg.id,claim:msg.claim,result};record(value,'response');return value;};
  const server=http.createServer(async(req,res)=>{
   try{
    const id=authenticate(req);
    if(!id){json(res,401,{error:'not_authenticated'});return;}
    if(req.method==='GET'&&req.url==='/events'&&mode==='sse'){
     const sessionId=randomUUID();
     const session=broker.attach(id,msg=>{if(res.destroyed||res.writableEnded||res.writableLength>65536)return false;res.write('data: '+JSON.stringify(msg)+'\n\n');return true;});
     if(!session){json(res,409,{error:'duplicate_session'});return;}
     sseSessions.set(id,{sessionId,session});
     res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache, no-transform'});res.flushHeaders();res.write('data: '+JSON.stringify({ready:sessionId})+'\n\n');
     res.once('close',()=>{if(sseSessions.get(id)?.session===session)sseSessions.delete(id);broker.close(session);});return;
    }
    if(req.method==='POST'&&req.url==='/result'&&mode==='sse'){
     const body=await bounded(req),entry=sseSessions.get(id);
     if(!entry||entry.sessionId!==body.sessionId){json(res,403,{error:'wrong_session'});return;}
     postReplies++;const ok=broker.reply(entry.session,body.message);if(!ok)late++;json(res,ok?200:409,{ok});return;
    }
    json(res,404,{error:'not_found'});
   }catch{json(res,400,{error:'invalid_request'});}
  });
  servers.push(server);
  const wsServer=new WebSocketServer({noServer:true,maxPayload:65536});
  server.on('upgrade',(req,socket,head)=>{
   const id=authenticate(req);if(mode!=='wss'||req.url!=='/connect'||!id){socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');return;}
   wsServer.handleUpgrade(req,socket,head,ws=>{
    allSockets.add(ws);const session=broker.attach(id,msg=>{if(ws.readyState!==WebSocket.OPEN||ws.bufferedAmount>65536)return false;ws.send(JSON.stringify(msg));return true;});
    if(!session){ws.close(1008,'duplicate');return;}
    ws.on('message',v=>{try{if(!broker.reply(session,JSON.parse(v.toString())))late++;}catch{ws.close(1008,'invalid');}});
    ws.once('close',()=>{allSockets.delete(ws);broker.close(session);});ws.on('error',()=>{});ws.send(JSON.stringify({ready:true}));
   });
  });
  const origin=await listen(server);
  const disconnect=async id=>{const c=clients.get(id);if(!c)return;clients.delete(id);c.close();await wait(()=>broker.counts().sessions===clients.size);};
  async function connect(id){
   if(mode==='http')return 0;
   const start=performance.now();
   if(mode==='sse'){
    let req,ready;
    const p=new Promise((resolve,reject)=>{
     req=http.get(origin+'/events',{headers:{authorization:'Bearer '+secrets.get(id)}},res=>{
      if(res.statusCode!==200){res.resume();reject(Error('SSE '+res.statusCode));return;}
      res.setEncoding('utf8');let buffer='';
      res.on('data',chunk=>{buffer+=chunk;let at;while((at=buffer.indexOf('\n\n'))>=0){const frame=buffer.slice(0,at);buffer=buffer.slice(at+2);const msg=JSON.parse(frame.slice(6));if(msg.ready){ready=msg.ready;resolve();}else void resultMessage(id,msg).then(value=>value&&post(origin+'/result',{sessionId:ready,message:value},secrets.get(id))).catch(()=>{});}});
      res.on('error',()=>{});
     });req.on('error',reject);
    });await p;clients.set(id,{close:()=>req.destroy()});
   }else{
    const ws=new WebSocket(origin.replace('http:','ws:')+'/connect',{headers:{authorization:'Bearer '+secrets.get(id)}});
    await new Promise((resolve,reject)=>{ws.on('error',reject);ws.on('message',raw=>{const msg=JSON.parse(raw.toString());if(msg.ready)resolve();else void resultMessage(id,msg).then(value=>{if(value&&ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify(value));}).catch(()=>{});});});
    clients.set(id,{close:()=>ws.terminate()});
   }
   return performance.now()-start;
  }
  if(mode==='http'){
   for(const id of ids){
    const s=http.createServer(async(req,res)=>{try{
     if(req.method!=='POST'||req.url!=='/mcp'){json(res,404,{error:'not_found'});return;}
     const msg=await bounded(req);record(msg,'request');const value=await execute(id,msg);
     if(value===null){res.destroy();return;}record(value,'response');json(res,value.status,value);
    }catch{json(res,400,{error:'invalid_request'});}});
    servers.push(s);origins.set(id,await listen(s));
   }
  }
  const invoke=async (extra={})=>{
   const payload={method:'read_fixture',auth:publicToken,...extra};
   if(mode!=='http')return broker.dispatch(payload);
   const claim=authority.route();if(!claim)return {status:503,error:'core_authority_unavailable'};
   try{const {body}=await post(origins.get(claim.nodeId)+'/mcp',{claim,payload});return matches(claim,authority.route())?body:{status:502,error:'upstream_outcome_unknown'};}
   catch{return {status:502,error:'upstream_outcome_unknown'};}
  };
  try{
   const connectA=await connect(a),connectB=await connect(b);
   assert.equal((await invoke()).status,503);
   assert.equal(authority.elect(a),1);
   for(let i=0;i<12;i++)assert.equal((await invoke()).status,200);
   const latency=[];const before={dispatches,postReplies,wireMessages,requestBytes,responseBytes};
   for(let i=0;i<120;i++){const start=performance.now(),r=await invoke();latency.push(performance.now()-start);assert.equal(r.status,200);assert.equal(r.nodeId,a);assert.equal(r.marker,expected.get(a));}
   const sequential={samples:latency.length,p50Ms:percent(latency,.5),p95Ms:percent(latency,.95),p99Ms:percent(latency,.99),resultPosts:postReplies-before.postReplies,applicationMessages:wireMessages-before.wireMessages,applicationJsonBytes:requestBytes+responseBytes-before.requestBytes-before.responseBytes};
   const concurrent=[];for(let batch=0;batch<8;batch++)await Promise.all(Array.from({length:8},async()=>{const start=performance.now(),r=await invoke();concurrent.push(performance.now()-start);assert.equal(r.status,200);assert.equal(r.nodeId,a);assert.equal(r.marker,expected.get(a));}));
   // Advance the synthetic clock instead of sleeping 31 seconds: this tests
   // authority transition semantics, not real election recovery latency.
   authority.expire();assert.equal((await invoke()).status,503);assert.equal(authority.elect(b),2);assert.equal((await invoke()).nodeId,b);assert.equal(authority.elect(a),null);
   const initial=dispatches;const lost=await invoke({drop:true});assert.equal(lost.status,502);assert.equal(dispatches,initial+1);
   const pending=invoke({delay:180});await wait(()=>dispatches===initial+2);authority.expire();assert.equal(authority.elect(a),3);assert.equal((await pending).status,502);assert.equal((await invoke()).nodeId,a);
   let reconnect=null;
   if(mode!=='http'){
    // Connected but non-elected B cannot submit A's result; duplicate and
    // unauthenticated sessions are not admitted.
    const forged=await post(origin+'/result',{sessionId:'invalid',message:{id:randomUUID()}},secrets.get(b));assert.equal(forged.status,mode==='sse'?403:404);
    if(mode==='sse'){
     const duplicate=await fetch(origin+'/events',{headers:{authorization:'Bearer '+secrets.get(a)}});assert.equal(duplicate.status,409);await duplicate.text();
     const unauthorized=await fetch(origin+'/events');assert.equal(unauthorized.status,401);await unauthorized.text();
    }else{
     await new Promise((resolve,reject)=>{const dup=new WebSocket(origin.replace('http:','ws:')+'/connect',{headers:{authorization:'Bearer '+secrets.get(a)}});dup.on('error',reject);dup.once('close',code=>{assert.equal(code,1008);resolve();});});
     await new Promise(resolve=>{const bad=new WebSocket(origin.replace('http:','ws:')+'/connect');bad.on('error',()=>resolve());});
    }
    await disconnect(a);assert.equal((await invoke()).status,503);reconnect=await connect(a);assert.equal((await invoke()).nodeId,a);
   }
   assert.equal((await invoke({method:'write_fixture'})).status,403);
   authority.block();assert.equal((await invoke()).status,503);
   assert.equal(broker.counts().pending,0);
   rows.push({mode,sequential,concurrent:{samples:concurrent.length,p50Ms:percent(concurrent,.5),p95Ms:percent(concurrent,.95)},connectMs:mode==='http'?null:[+connectA.toFixed(3),+connectB.toFixed(3)],reconnectMs:reconnect===null?null:+reconnect.toFixed(3),checks:['no-leader-denied','same-leader-read','a-to-b-to-a','nonpreempt','lost-reply-no-retry','stale-response-fenced','wrong-operation-denied','pending-revision-denied',...(mode==='http'?[]:['wrong-session-denied','duplicate-and-unauthenticated-denied','disconnect-fail-closed','reconnect-restored'])]});
  }finally{
   for(const c of clients.values())c.close();
   for(const ws of allSockets)ws.terminate();
   wsServer.close();
   for(const s of servers)await stopServer(s);
  }
 }
 console.log(JSON.stringify({environment:{node:process.version,platform:process.platform,order,transport:'loopback cleartext HTTP/WS; not TLS, WAN or Cloudflare',fixture:'synthetic membership, auth and file reads; real DCE election implementation'},rows},null,2));
}finally{await rm(fixture,{recursive:true,force:true});}
