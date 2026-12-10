import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {newNetworkIdentity,newNodeId} from '../../src/network-identity.js';
import {newDceRecoveryKeyPair} from '../../src/dce-recovery-envelope.js';
import {newDceOwnerSigningKeys,approveDceJournalRevision} from '../../src/dce-journal-approval.js';
import {parseWssMessage,decodeWssBody,encodeWssMessage} from '../../src/dce-wss-protocol.js';

const root=fileURLToPath(new URL('../../',import.meta.url)),net=newNetworkIdentity(),a=net.coreNodeId,b=newNodeId(),ids=[a,b],owner=newDceOwnerSigningKeys(),keys=Object.fromEntries(ids.map(id=>[id,newDceRecoveryKeyPair()]));
const hash=v=>createHash('sha256').update(v).digest('hex'),secrets=Object.fromEntries(ids.map(id=>[id,randomBytes(32).toString('hex')])),publicToken=randomBytes(32).toString('hex');
const ledger={version:2,networkId:net.networkId,ownerId:net.ownerId,revision:1,nodes:ids.map((nodeId,i)=>({nodeId,label:'Fixture '+i,platform:i?'win32':'darwin',credentialHash:createHash('sha256').update(nodeId).digest('base64url'),coreAllowed:true,revoked:false}))};
const packet=approveDceJournalRevision({ledger,ownerPrivateKey:owner.privateKey,recipientPublicKeys:Object.fromEntries(ids.map(id=>[id,keys[id].publicKey]))});
const domain='https://dce.example.test',bindings={DCE_NETWORK_ID:net.networkId,DCE_OWNER_ID:net.ownerId,DCE_OWNER_PUBLIC_KEY:owner.publicKey,DCE_BOOTSTRAP_NODE_ID:a,DCE_PUBLIC_DOMAIN:domain,DCE_MCP_GATEWAY_ORIGIN:domain,DCE_MCP_GATEWAY_MODE:'shared-wss-v1',DCE_OAUTH_MODE:'independent-v1',DCE_OWNER_CONSENT_MODE:'cloudflare-access-v1',DCE_NODE_TOKEN_HASHES:JSON.stringify(Object.fromEntries(ids.map(id=>[id,hash(secrets[id])]))),FIXTURE_PUBLIC_TOKEN:publicToken};
for(const k of ['DCE_OAUTH_SIGNING_KEY','DCE_OAUTH_KEY_ID','DCE_OAUTH_OWNER_SUBJECT','DCE_OWNER_ACCESS_TEAM','DCE_OWNER_ACCESS_AUDIENCE','DCE_OWNER_ACCESS_IDENTITY','DCE_OAUTH_REDIRECT_ORIGINS'])bindings[k]='synthetic-fixture';
// Miniflare v5 accepts an explicit module manifest. Include only the static
// local dependency closure of the fixture Worker, not the entire repository.
const modules=[],visited=new Set();function addModule(file){if(visited.has(file))return;visited.add(file);const contents=readFileSync(file,'utf8');modules.push({type:'ESModule',path:file,contents});for(const match of contents.matchAll(/(?:\bfrom\s*|\bimport\s*)['"](\.[^'"\n]+)['"]/g))addModule(path.resolve(path.dirname(file),match[1]));}
addModule(path.join(root,'scripts/transport-comparison/runtime-fixture-worker.mjs'));
const options={name:'dce-wss-fixture',modules,modulesRoot:root,compatibilityDate:'2026-10-12',compatibilityFlags:['nodejs_compat'],bindings,durableObjects:{DCE_JOURNAL:{className:'CodasDceJournal',useSQLite:true},DCE_OAUTH_AUTHORITY:'FixtureOAuth'},cf:false,host:'127.0.0.1'};
const mf=new Miniflare(convertV4MiniflareOptions(options)),sockets=[],hits=[];
const deviceHeaders=id=>({authorization:'Bearer '+secrets[id],'x-codassol-installation-id':id});
const action=async(id,name,payload={},p)=>{const r=await mf.dispatchFetch(domain+'/v2/'+name,{method:'POST',headers:{...deviceHeaders(id),'content-type':'application/json'},body:JSON.stringify({payload,...(p?{packet:p}:{})})});assert.equal(r.status,200,name+' '+await r.clone().text());return (await r.json()).result;};
const call=(token=publicToken,body='{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"codas_dce_status","arguments":{}}}')=>mf.dispatchFetch(domain+'/mcp',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json','x-untrusted':'no'},body});
const modern=(method,params={},token=publicToken,overrides={})=>mf.dispatchFetch(domain+'/mcp',{method:'POST',headers:{...(token?{authorization:'Bearer '+token}:{}),'content-type':'application/json','accept':'application/json, text/event-stream','mcp-protocol-version':'2026-07-28','mcp-method':method,...(method==='tools/call'?{'mcp-name':params.name}:{}),...overrides},body:JSON.stringify({jsonrpc:'2.0',id:99,method,params:{...params,_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{}}}})});
const upgrade=(id,headers=deviceHeaders(id))=>mf.dispatchFetch(domain+'/v2/connect',{headers:{...headers,upgrade:'websocket'}});
async function connect(id){
  const response=await upgrade(id);assert.equal(response.status,101,`upgrade ${response.status}`);const ws=response.webSocket;assert.ok(ws);sockets.push(ws);
  const ready=new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('ready timed out')),5000);ws.addEventListener('message',event=>{const m=parseWssMessage(event.data);if(m.type==='ready'){clearTimeout(timer);resolve();return;}if(m.type!=='request')return;hits.push({node:id,epoch:m.route.epoch});assert.equal(m.route.nodeId,id);assert.equal(m.headers['x-untrusted'],undefined);const rpc=JSON.parse(decodeWssBody(m.body));assert.equal(rpc.method,'tools/call');assert.equal(rpc.params.name,'codas_dce_status');const data={node:id,epoch:m.route.epoch};const translated=rpc.id===99;if(translated){assert.equal(m.headers['mcp-protocol-version'],'2025-11-25');assert.equal(rpc.params._meta,undefined);assert.equal(m.headers['mcp-name'],undefined);}const result=translated?{jsonrpc:'2.0',id:rpc.id,result:{content:[{type:'text',text:'x'.repeat(77075)}],structuredContent:data}}:data;const sse=translated&&m.route.epoch===2;ws.send(encodeWssMessage({type:'result',id:m.id,route:m.route,response:{status:200,headers:{'content-type':sse?'text/event-stream':'application/json','set-cookie':'not-forwarded'},body:Buffer.from(sse?'data: '+JSON.stringify(result)+'\n\n':JSON.stringify(result)).toString('base64')}}));});});
  ws.accept();await ready;return ws;
}
try{
  await mf.ready;
  const discover=await modern('server/discover',{},null);assert.equal(discover.status,200);const modernInfo=(await discover.json()).result;assert.deepEqual(modernInfo.supportedVersions,['2026-07-28']);assert.equal(modernInfo.resultType,'complete');assert.equal(modernInfo._meta['io.modelcontextprotocol/serverInfo'].name,'codas-dce');
  const modernList=await modern('tools/list',{},null);assert.equal(modernList.status,200);const modernCatalog=(await modernList.json()).result;assert.equal(modernCatalog.resultType,'complete');assert.equal(modernCatalog.tools.length,4);assert.equal(modernCatalog.cacheScope,'private');
  for(const method of ['events/list','ping']){const r=await modern(method,{},null);assert.equal(r.status,404);assert.equal((await r.json()).error.code,-32601);}
  const args={name:'codas_dce_status',arguments:{}};const denied=await modern('tools/call',args,null);assert.equal(denied.status,200);const denial=(await denied.json()).result;assert.equal(denial.resultType,'complete');assert.equal(denial.isError,true);assert.ok(denial._meta['mcp/www_authenticate']);
  assert.equal((await modern('tools/call',args,'bad')).status,401);const wrong=await modern('tools/call',args,publicToken,{'mcp-name':'read'});assert.equal(wrong.status,400);assert.equal((await wrong.json()).error.code,-32020);assert.equal((await modern('tools/call',args)).status,503);assert.equal(hits.length,0);
  const rpc=(method,params={},token=publicToken,id=99)=>call(token,JSON.stringify({jsonrpc:'2.0',...(id===null?{}:{id}),method,params}));
  // Discover before there are any devices, committed leases, or sockets.
  assert.equal((await rpc('tools/list',{},'bad')).status,200); // static metadata is not account data
  const anon=(method,params={},id=99)=>mf.dispatchFetch(domain+'/mcp',{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',...(id===null?{}:{id}),method,params})});
  const anonInit=await anon('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'fixture',version:'1'}});assert.equal(anonInit.status,200);assert.equal((await anonInit.json()).result.serverInfo.name,'codas-dce');
  assert.equal((await anon('notifications/initialized',{},null)).status,202);
  const anonList=await anon('tools/list');assert.equal(anonList.status,200);const catalog=(await anonList.json()).result.tools;assert.equal(catalog.length,4);assert.ok(catalog.every(t=>t.securitySchemes[0].type==='oauth2'&&t.securitySchemes[0].scopes[0]==='mcp:invoke'));
  for(const name of catalog.map(t=>t.name)){const response=await anon('tools/call',{name,arguments:{}});assert.equal(response.status,200);const denied=await response.json();assert.equal(denied.result.isError,true);assert.match(denied.result._meta['mcp/www_authenticate'][0],/resource_metadata=/);}
  assert.equal(hits.length,0);
  for(const version of ['2025-03-26','2025-06-18','2025-11-25']){const result=await (await rpc('initialize',{protocolVersion:version,capabilities:{},clientInfo:{name:'fixture',version:'1'}})).json();assert.equal(result.result.protocolVersion,version);assert.equal(result.result.serverInfo.name,'codas-dce');}
  assert.equal((await rpc('notifications/initialized',{},publicToken,null)).status,202);
  const tools=(await (await rpc('tools/list')).json()).result.tools;assert.deepEqual(tools.map(t=>t.name),['codas_dce_status','codassol_list_devices','open_workspace','read']);
  assert.equal((await rpc('ping')).status,200);assert.equal((await call()).status,503);assert.equal(hits.length,0);
  assert.equal((await upgrade(a,{authorization:'Bearer invalid','x-codassol-installation-id':a})).status,401);
  assert.equal(await action(a,'bootstrap',{},packet),true);
  const state=await action(a,'status');const coord={networkId:net.networkId,ownerId:net.ownerId,revision:1,digest:state.latest.digest};
  assert.equal((await upgrade(b)).status,403);for(const id of ids)assert.equal(await action(id,'ack',{...coord,durable:true}),true);
  let sa=await connect(a),sb=await connect(b);
  assert.equal((await upgrade(a)).status,409);const invalid=await call('bad');assert.equal(invalid.status,401);assert.match(invalid.headers.get('www-authenticate'),/error="invalid_token"/);assert.ok(invalid.headers.get('www-authenticate').includes(domain+'/.well-known/oauth-protected-resource'));assert.equal(hits.length,0);assert.equal((await call()).status,503);
  for(const method of ['GET','DELETE']){const unsupported=await mf.dispatchFetch(domain+'/mcp',{method});assert.equal(unsupported.status,405);assert.equal(unsupported.headers.get('allow'),'POST');}
  const acquire=async(id,epoch)=>action(id,'acquire',{...coord,observedEpoch:epoch});
  const release=async(id,claim)=>action(id,'release',{claim});
  const read=async(id,epoch)=>{const r=await call();assert.equal(r.status,200,await r.clone().text());assert.equal(r.headers.has('set-cookie'),false);assert.deepEqual(await r.json(),{node:id,epoch});};
  const readModern=async(id,epoch)=>{const r=await modern('tools/call',args);assert.equal(r.status,200);assert.match(r.headers.get('content-type'),/application\/json/);const result=(await r.json()).result;assert.equal(result.resultType,'complete');assert.equal(result.content[0].text.length,77075);assert.deepEqual(result.structuredContent,{node:id,epoch});assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].name,'codas-dce');};
  const ca=await acquire(a,0);assert.equal(ca.epoch,1);await read(a,1);await readModern(a,1);assert.equal((await call(publicToken,'x'.repeat(65537))).status,413);
  await mf.unsafeEvictDurableObject('dce-wss-fixture','CodasDceJournal',{name:'codas-dce-v2-primary',webSockets:'hibernate'});await read(a,1);
  assert.equal(await release(a,ca),true);const cb=await acquire(b,1);assert.equal(cb.epoch,2);await read(b,2);await readModern(b,2);assert.equal(await acquire(a,2),null);
  assert.equal(await release(b,cb),true);const ca2=await acquire(a,2);assert.equal(ca2.epoch,3);await read(a,3);
  sa.close(1000,'fixture disconnect');await delay(100);assert.equal((await call()).status,503);sa=await connect(a);await read(a,3);
  assert.deepEqual(hits.map(x=>x.epoch),[1,1,1,2,2,3,3]);assert.equal((await mf.dispatchFetch(domain+'/wss-dispatch',{method:'POST'})).status,404);assert.equal((await mf.dispatchFetch(domain+'/.well-known/oauth-protected-resource')).status,200);
  console.log(JSON.stringify({result:'PASS',runtime:'local workerd with SQLite Durable Object and hibernatable WebSockets',epochs:hits.map(x=>x.epoch),checks:['signed-bootstrap','unacknowledged-device-denied','invalid-credential-denied','duplicate-session-denied','invalid-public-token-denied','no-leader-denied','forced-hibernation-socket-survival','bidirectional-core-routing','no-preemption','oversize-denied','socket-close-fail-closed','same-core-reconnect','internal-dispatch-not-public','fixed-discovery'],limitations:'synthetic OAuth, explicit release rather than failure timeout; no WAN or DevSpace'}));
}finally{for(const ws of sockets)try{ws.close(1000,'done');}catch{}await mf.dispose();}
