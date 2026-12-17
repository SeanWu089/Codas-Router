import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {tpnTarget} from '../src/tpn-target.js';
import {tpnBroker} from '../src/tpn-broker.js';

const payload={jsonrpc:'2.0',id:9,method:'tools/call',params:{name:'exec_command',arguments:{workspace_id:'fixture',cmd:'echo hello'}}};
test('direct target rejects replay, other sessions, wrong device, disconnected and expired work',async()=>{
  let count=0,now=1000,active=true;
  const target=tpnTarget({node:'A',clock:()=>now,live:()=>active,authorize:async()=>true,
    prepare:async()=>async()=>{count++;return {id:9};},observe:async()=>{}});
  const frame={type:'tpn-call',session:JSON.parse(target.join).session,node:'A',id:randomUUID(),digest:'digest',issued:now,payload};
  await target.receive({...frame,node:'B'});
  await target.receive({...frame,session:randomUUID()});
  assert.equal(count,0);
  await Promise.all([target.receive(frame),target.receive(frame)]);
  assert.equal(count,1);
  active=false;
  await target.receive({...frame,id:randomUUID()});
  active=true;now+=2001;
  await target.receive({...frame,id:randomUUID()});
  assert.equal(count,1);
});
test('consent lost during local token acquisition prevents execution',async()=>{
  let allowed=true,count=0;
  const t=tpnTarget({node:'A',live:()=>true,authorize:async()=>allowed,prepare:async()=>{
    allowed=false;return async()=>count++;
  },observe:async()=>{}});
  const result=await t.receive({type:'tpn-call',session:JSON.parse(t.join).session,node:'A',id:randomUUID(),digest:'digest',issued:Date.now(),payload});
  assert.equal(JSON.parse(result).denied,true);
  assert.equal(count,0);
});
test('only matching socket can answer, bearer affinity and grant changes fail closed',async()=>{
  let digest='one',sends=0;
  const session=randomUUID(),socket={deserializeAttachment:()=>({nodeId:'A'}),send(raw){
    sends++;
    assert.ok(!raw.includes('Bearer'));
    const {id}=JSON.parse(raw);
    const msg={id,session,reply:{id:9,jsonrpc:'2.0',result:{structuredContent:{workspace_id:'fixture'}}}};
    broker.receive({...socket},{...msg,denied:true});
    broker.receive(socket,msg);
  }};
  const broker=tpnBroker({socketFor:n=>n==='A'?socket:null,core:()=>true,grantFor:()=>digest});
  broker.receive(socket,{type:'tpn-join',session});
  const rpc=(params,token='alpha')=>broker.dispatch(new Request('https://fixture.test',{method:'POST',
    headers:{authorization:'Bearer '+token},body:JSON.stringify({...payload,params})}));
  assert.equal((await rpc({name:'open_workspace',arguments:{path:'/fixture',device_id:'A'}})).status,200);
  assert.equal((await rpc(payload.params,'other')).status,403);
  assert.equal((await rpc(payload.params)).status,200);
  digest='two';
  assert.equal((await rpc(payload.params)).status,403);
  broker.close(socket);
  assert.equal((await rpc(payload.params)).status,403);
  assert.equal(sends,2);
});
test('disconnect after dispatch reports uncertain outcome and never replays on another socket',async()=>{
  let sends=0;
  const ws={deserializeAttachment:()=>({nodeId:'A'}),send(){sends++;broker.close(ws);}};
  const broker=tpnBroker({socketFor:()=>ws,core:()=>true,grantFor:()=> 'one'});
  broker.receive(ws,{type:'tpn-join',session:randomUUID()});
  const response=await broker.dispatch(new Request('https://fixture.test',{method:'POST',headers:{authorization:'Bearer test'},
    body:JSON.stringify({...payload,params:{name:'open_workspace',arguments:{path:'/fixture',device_id:'A'}}})}));
  assert.equal(response.status,502);
  assert.equal((await response.json()).error,'upstream_outcome_unknown');
  assert.equal(sends,1);
});
test('Beta fallback cannot borrow a workspace from another grant family',async()=>{
  let sends=0,attachment={nodeId:'A'};
  const ws={deserializeAttachment:()=>attachment,serializeAttachment:a=>attachment=a,
    send(){sends++;broker.close(ws);}};
  const broker=tpnBroker({socketFor:()=>ws,core:()=>({nodeId:'A'}),grantFor:()=> 'one'});
  broker.receive(ws,{type:'tpn-join',session:randomUUID()});
  const rpc=(params,family,token)=>broker.probe(new Request('https://fixture.test',{method:'POST',
    headers:{authorization:'Bearer '+token,'x-tpn-affinity':family.repeat(64)},body:JSON.stringify({...payload,params})}),
    ()=>Response.json({jsonrpc:'2.0',id:9,result:{structuredContent:{workspace_id:'fixture'}}}));
  const probe={name:'exec_command',arguments:{workspace_id:'fixture',cmd:'printf TPN_OK'}};
  const route=async r=>(await (await r).json()).result.structuredContent.tpn_route;
  assert.equal(await route(rpc({name:'open_workspace',arguments:{path:'/fixture',device_id:'A'}},'a','old')),'standard_bound');
  assert.equal(await route(rpc(probe,'b','other')),'standard_other_grant');
  assert.equal(sends,0);
  assert.equal((await rpc(probe,'a','new')).status,502);
  assert.equal(sends,1);
});
