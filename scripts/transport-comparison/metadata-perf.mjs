// Local A/B benchmark: actual Router HTTP handler and synthetic delays.
// No live issuer, credentials, service restart or filesystem workspace access.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {newNetworkIdentity} from '../../src/network-identity.js';
import {DeviceRegistry} from '../../src/device-registry.js';
import {startDceRouterService as candidate} from '../../src/dce-router-service.js';
const baselinePath=process.argv[2];
if(!baselinePath)throw Error('Pass an isolated baseline source directory');
const {startDceRouterService:baseline}=await import(pathToFileURL(path.join(path.resolve(baselinePath),'src/dce-router-service.js')));
const backend=createServer((req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.end('{"ok":true}');});
await new Promise(r=>backend.listen(0,'127.0.0.1',r));
const services=[];
const issuer='https://fixture.example.test',samples=20;
async function start(impl){
  const n=newNetworkIdentity(),id=n.coreNodeId,devices=new DeviceRegistry();let guard=0,oauth=0;
  devices.register({id,platform:'darwin',presence:'static',roots:['/Fixture']});
  const service=await impl({identity:{networkId:n.networkId,nodeId:id},supervisor:{async step(){return {role:'core',epoch:1,mayServe:true};},async authorizeRequest(){guard++;await delay(40);return true;},stop(){}},runtime:{localDeviceId:id,devices,catalog:{list:()=>[{id,name:'Fixture',platform:'darwin',kind:'router'}]}},config:{listenHost:'127.0.0.1',listenPort:0,backendHost:'127.0.0.1',backendPort:backend.address().port,backendTimeoutMs:1000,dcePublicAccess:{issuer,async authorize(token){assert.equal(token,'fixture');oauth++;await delay(10);},unauthorizedHeaders(){return {'www-authenticate':'Bearer'};}},dceLocalAccessToken:async()=>{throw Error('metadata cannot access local token');},dceAuthorizePayload:async()=>true},acceptance:{label:'Fixture',issuer,transport:'WSS'},checkBackend:async()=>{await delay(10);return true;},intervalMs:5000});
  services.push(service);
  return {async call(name){const before={guard,oauth},start=performance.now();const r=await fetch(service.origin+'/mcp',{method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json',connection:'close'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{}}})});assert.equal(r.status,200);const data=(await r.json()).result.structuredContent;assert.ok(data);return {ms:performance.now()-start,guard:guard-before.guard,oauth:oauth-before.oauth};}};
}
const stats=rows=>{const sorted=rows.map(x=>x.ms).sort((a,b)=>a-b);return {n:rows.length,mean_ms:Math.round(sorted.reduce((a,b)=>a+b,0)/sorted.length*100)/100,p50_ms:Math.round(sorted[Math.ceil(sorted.length*.5)-1]*100)/100,p95_ms:Math.round(sorted[Math.ceil(sorted.length*.95)-1]*100)/100,guards:[...new Set(rows.map(x=>x.guard))],oauth:[...new Set(rows.map(x=>x.oauth))]};};
try{
  const a=await start(baseline),b=await start(candidate),results={};
  for(const name of ['codas_dce_status','codassol_list_devices']){
    await a.call(name);await b.call(name);const before=[],after=[];
    for(let i=0;i<samples;i++){if(i%2===0){before.push(await a.call(name));after.push(await b.call(name));}else{after.push(await b.call(name));before.push(await a.call(name));}}
    results[name]={baseline:stats(before),candidate:stats(after)};
    assert.deepEqual(results[name].baseline.guards,[2]);assert.deepEqual(results[name].candidate.guards,[1]);assert.deepEqual(results[name].baseline.oauth,results[name].candidate.oauth);
  }
  console.log(JSON.stringify({benchmark:'local-synthetic-metadata',injected:{guard_ms:40,backend_check_ms:10,oauth_ms:10},results}));
}finally{await Promise.all(services.map(s=>s.stop()));backend.closeAllConnections();await new Promise(r=>backend.close(r));}
