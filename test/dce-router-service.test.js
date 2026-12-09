import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { newNetworkIdentity,newNodeId } from '../src/network-identity.js';
import { startDceRouterService } from '../src/dce-router-service.js';
import { DeviceRegistry } from '../src/device-registry.js';
import { RoutingPolicy } from '../src/routing-policy.js';
import { WorkspaceBindingStore } from '../src/workspace-bindings.js';

test('actual Router MCP dispatch is fenced across Core replacement; backend auth remains enforced',async t=>{
  const net=newNetworkIdentity(),a=net.coreNodeId,b=newNodeId();
  let leader=a,epoch=1,available=true,seen=[];
  const backend=http.createServer(async(req,res)=>{
    if(req.headers.authorization!=='Bearer fixture-owner'){res.writeHead(401).end();return;}
    let body='';for await(const c of req)body+=c;
    const m=JSON.parse(body);seen.push(m);
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{ok:true}}));
  });
  await new Promise(r=>backend.listen(0,'127.0.0.1',r));
  const services=[];
  t.after(async()=>{await Promise.all(services.map(s=>s.stop()));backend.closeAllConnections();await new Promise(r=>backend.close(r));});
  async function start(id){
    const devices=new DeviceRegistry();devices.register({id,platform:'win32',presence:'static',roots:['C:\\Fixture']});
    const bindings=await new WorkspaceBindingStore().load();
    const runtime={localDeviceId:id,devices,bindings,routing:new RoutingPolicy({devices,bindings})};
    const supervisor={async step(){return available&&leader===id?{role:'core',mayServe:true,epoch}:{role:'follower',mayServe:false};},async authorizeRequest(){return available&&leader===id;},stop(){}};
    const service=await startDceRouterService({identity:{networkId:net.networkId,nodeId:id},supervisor,config:{listenHost:'127.0.0.1',listenPort:0,backendHost:'127.0.0.1',backendPort:backend.address().port,backendTimeoutMs:2000},runtime,intervalMs:5000});
    services.push(service);return service;
  }
  const mac=await start(a),wpc=await start(b);
  const call=async(s,token='fixture-owner',body=JSON.stringify({jsonrpc:'2.0',id:1,method:'ping'}))=>{
    try{return (await fetch(s.origin+'/mcp',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json',connection:'close'},body})).status;}catch{return 'closed';}
  };
  assert.equal(await call(mac),200);assert.equal(await call(wpc),503);assert.equal(seen.length,1);
  assert.equal(await call(mac,'invalid'),401);assert.equal(await call(mac,'fixture-owner','not-json'),400);
  assert.equal(seen.length,1);
  leader=b;epoch=2;
  assert.ok([503,'closed'].includes(await call(mac)));
  await wpc.tick();assert.equal(await call(wpc),200);assert.equal(seen.length,2);
  await mac.tick();assert.equal(mac.status().mayServe,false);
  assert.equal((await fetch(wpc.origin+'/_codassol/agent/enroll',{method:'POST',body:'{}'})).status,403);
  available=false;assert.ok([503,'closed'].includes(await call(wpc)));assert.equal(seen.length,2);
});
