import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {newNodeId} from '../src/network-identity.js';
import {startDceWssMember} from '../src/dce-wss-member.js';

function socket(){
  const ws=new EventEmitter();
  ws.readyState=1;
  ws.terminate=()=>{if(ws.readyState!==3){ws.readyState=3;ws.emit('close');}};
  ws.send=()=>{};
  return ws;
}
const config=()=>({issuer:'https://fixture.example',nodeId:newNodeId(),secret:'a'.repeat(64),service:{origin:'http://127.0.0.1:23456'},active:()=>true});
const ready=ws=>ws.emit('message','{"type":"ready","version":1}',false);
test('pongs cannot replace ready, and stale ready cannot revive an abandoned session',async t=>{
  const sockets=[],states=[];
  const member=startDceWssMember({...config(),readyTimeoutMs:50,onState:s=>states.push(s),openSocket(){
    const ws=socket();sockets.push(ws);
    queueMicrotask(()=>sockets.length===1?ws.emit('message','pong',false):ready(ws));
    return ws;
  }});
  t.after(()=>member.stop());
  for(let i=0;i<100&&sockets.length<2;i++)await sleep(15);
  assert.equal(sockets.length,2);
  assert.equal(sockets[0].readyState,3);
  ready(sockets[0]);
  await sleep(90);
  assert.deepEqual(states,['disconnected','connected']);
});
test('socket construction failure retries and shutdown cancels pending reconnect',async()=>{
  let attempts=0;
  const member=startDceWssMember({...config(),openSocket(){
    if(++attempts===1)throw Error('fixture offline');
    return socket();
  }});
  try{
    for(let i=0;i<100&&attempts<2;i++)await sleep(15);
    assert.equal(attempts,2);
  }finally{await member.stop();}
  await sleep(500);
  assert.equal(attempts,2);
});

test('only negotiated sockets send control reads and close cancels all outstanding reads',async t=>{
  const ws=socket(),sent=[],events=[];
  ws.send=data=>{if(data!=='ping')sent.push(JSON.parse(data));};
  const member=startDceWssMember({...config(),openSocket:()=>ws,onChange:event=>events.push(event.kind)});
  t.after(()=>member.stop());
  assert.equal(member.controlRead('status'),undefined);
  const emit=msg=>ws.emit('message',JSON.stringify(msg),false);
  emit({type:'ready',version:1,controlReads:1});
  const one=member.controlRead('status'),two=member.controlRead('snapshot');
  assert.equal(sent.length,2);
  emit({type:'control-result',id:sent[1].id,ok:true,result:{epoch:4}});
  assert.deepEqual(await two,{epoch:4});
  emit({type:'control-change',kind:'presence'});
  ws.terminate();
  emit({type:'control-change',kind:'authority'});
  emit({type:'control-result',id:sent[0].id,ok:true,result:true});
  await assert.rejects(one,/Control unavailable/);
  assert.deepEqual(events,['presence']);
  assert.equal(member.controlRead('status'),undefined);
});

test('HTTP 429 cools down authority reads without replaying writes',async t=>{
  const {createDceHttpClient}=await import('../src/dce-http-client.js');
  const {issuer:endpoint,nodeId,secret}=config();
  let requests=0,now=100000;
  t.mock.method(Date,'now',()=>now);
  const client=createDceHttpClient({endpoint,nodeId,secret,fetchFn:async()=>{
    if(++requests===1)return new Response('limited',{status:429,headers:{'retry-after':'90'}});
    return Response.json({result:true});
  }});
  await assert.rejects(client.request('status'));
  now+=89000;
  await assert.rejects(client.request('renew'),/rate limited/);
  await assert.rejects(client.request('status'),/rate limited/);
  assert.equal(requests,1);
  now+=1000;
  assert.equal(await client.request('status'),true);
  assert.equal(requests,2);
});

test('WSS 429 avoids the immediate reconnect loop and remains cancellable',async()=>{
  let attempts=0;
  const ws=socket();
  const member=startDceWssMember({...config(),openSocket:()=>{attempts++;return ws;}});
  try{
    ws.emit('error',Error('Unexpected server response: 429'));
    ws.terminate();
    await sleep(600);
    assert.equal(attempts,1);
  }finally{await member.stop();}
});
