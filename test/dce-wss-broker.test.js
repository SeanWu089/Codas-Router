import test from 'node:test';
import assert from 'node:assert/strict';
import {newNodeId} from '../src/network-identity.js';
import {createDceWssBroker} from '../src/dce-wss-broker.js';
import {encodeWssMessage,decodeWssBody,readWssBody,WSS_MAX_BODY,WSS_MAX_RESPONSE_BODY} from '../src/dce-wss-protocol.js';

const a=newNodeId(),b=newNodeId(),claim=(nodeId,epoch=1)=>({nodeId,epoch,revision:1,digest:'a'.repeat(43)});
const request=(body='{}')=>new Request('https://example.test/mcp',{method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json','x-untrusted':'do not forward'},body});
const receipt=(m,extra={})=>encodeWssMessage({type:'result',id:m.id,route:m.route,response:{status:200,headers:{'content-type':'application/json','set-cookie':'private=fixture'},body:Buffer.from('{"ok":true}').toString('base64')},...extra});
function harness(options={}){
  let route=claim(a);const sent=[],sockets=new Map();
  const attach=id=>{const socket={send(raw){sent.push({socket,message:JSON.parse(raw)});},close(){sockets.delete(id);}};sockets.set(id,socket);return socket;};
  const broker=createDceWssBroker({readRoute:()=>route,findSocket:id=>sockets.get(id),timeoutMs:150,...options});
  return {broker,sent,attach,sockets,route:next=>{route=next;}};
}
const untilSent=async(h,n)=>{for(let i=0;i<100;i++){if(h.sent.length===n)return h.sent.at(-1);await new Promise(r=>setTimeout(r,1));}throw Error('dispatch not observed');};

test('WSS routes only to elected authenticated session, filters headers, and supports both handoffs',async()=>{
  const h=harness(),sa=h.attach(a),sb=h.attach(b);
  for(const [node,socket,epoch] of [[a,sa,1],[b,sb,2],[a,sa,3]]){
    h.route(claim(node,epoch));const p=h.broker.dispatch(request()),{message:m,socket:actual}=await untilSent(h,epoch);
    assert.equal(actual,socket);assert.equal(m.route.epoch,epoch);assert.equal(m.headers['x-untrusted'],undefined);assert.equal(decodeWssBody(m.body).toString(),'{}');
    assert.equal(h.broker.receive(socket===sa?sb:sa,receipt(m)),false);assert.equal(h.broker.receive(socket,receipt(m)),true);
    const r=await p;assert.equal(r.status,200);assert.equal(r.headers.has('set-cookie'),false);assert.deepEqual(await r.json(),{ok:true});assert.equal(h.broker.receive(socket,receipt(m)),false);
  }
  h.route(null);assert.equal((await h.broker.dispatch(request())).status,503);assert.equal(h.sent.length,3);
});
test('lost socket, timeout, stale epoch, replaced session, and malformed replies never redispatch',async()=>{
  const h=harness(),sa=h.attach(a),sb=h.attach(b);
  let p=h.broker.dispatch(request()),m=(await untilSent(h,1)).message;h.route(claim(b,2));assert.equal(h.broker.receive(sa,receipt(m)),true);assert.equal((await p).status,502);
  p=h.broker.dispatch(request());m=(await untilSent(h,2)).message;const newSb=h.attach(b);assert.equal(h.broker.receive(sb,receipt(m)),true);assert.equal((await p).status,502);
  p=h.broker.dispatch(request());m=(await untilSent(h,3)).message;h.broker.close(newSb);assert.equal((await p).status,502);assert.equal(h.broker.receive(newSb,receipt(m)),false);
  p=h.broker.dispatch(request());m=(await untilSent(h,4)).message;assert.equal((await p).status,502);assert.equal(h.broker.receive(newSb,receipt(m)),false);
  p=h.broker.dispatch(request());m=(await untilSent(h,5)).message;assert.equal(h.broker.receive(newSb,receipt(m,{response:{status:302,headers:{location:'https://elsewhere.test'},body:''}})),true);assert.equal((await p).status,502);
  assert.equal(h.sent.length,5);assert.equal(h.broker.pendingCount(),0);
});
test('no elected socket, oversized request, backpressure, and invalid frame fail closed',async()=>{
  const h=harness({maxPending:1});assert.equal((await h.broker.dispatch(request())).status,503);
  const sa=h.attach(a);assert.equal((await h.broker.dispatch(request('x'.repeat(WSS_MAX_BODY+1)))).status,413);
  const p=h.broker.dispatch(request());await untilSent(h,1);assert.equal((await h.broker.dispatch(request())).status,503);assert.equal(h.broker.receive(sa,'{'),false);assert.equal((await p).status,502);assert.equal(h.broker.pendingCount(),0);assert.equal(h.sent.length,1);
});
test('an evicted/reconstructed broker does not replay or accept an old request result',async()=>{
  const h=harness({timeoutMs:25}),sa=h.attach(a);const p=h.broker.dispatch(request()),m=(await untilSent(h,1)).message;
  const replacement=createDceWssBroker({readRoute:()=>claim(a),findSocket:()=>sa});assert.equal(replacement.receive(sa,receipt(m)),false);assert.equal(replacement.pendingCount(),0);assert.equal((await p).status,502);assert.equal(h.sent.length,1);
});
test('large workspace responses survive bounded WSS without increasing request limit',async()=>{
  const h=harness(),sa=h.attach(a);
  for(const [i,size] of [77075,WSS_MAX_RESPONSE_BODY].entries()){
    const body=Buffer.alloc(size,65),p=h.broker.dispatch(request()),m=(await untilSent(h,i+1)).message;
    const encoded=await readWssBody(new Response(body),WSS_MAX_RESPONSE_BODY);assert.throws(()=>decodeWssBody(encoded));
    assert.equal(h.broker.receive(sa,receipt(m,{response:{status:200,headers:{'content-type':'text/plain'},body:encoded}})),true);
    const r=await p;assert.equal(r.status,200);assert.deepEqual(Buffer.from(await r.arrayBuffer()),body);
  }
  await assert.rejects(readWssBody(new Response(Buffer.alloc(WSS_MAX_RESPONSE_BODY+1)),WSS_MAX_RESPONSE_BODY),{code:'wss_body_limit'});
  const p=h.broker.dispatch(request()),m=(await untilSent(h,3)).message;
  assert.equal(h.broker.receive(sa,receipt(m,{response:{status:200,headers:{'content-type':'text/plain'},body:Buffer.alloc(WSS_MAX_RESPONSE_BODY+1).toString('base64')}})),true);assert.equal((await p).status,502);
  assert.equal((await h.broker.dispatch(request('x'.repeat(WSS_MAX_BODY+1)))).status,413);assert.equal(h.sent.length,3);
});
