import {randomUUID} from 'node:crypto';
import {encodeWssMessage,parseWssMessage,validMessageId,validRoute,sameDceRoute,safeHeaders,readWssBody,decodeWssBody,responseFromWss,unavailable,unknownOutcome,WSS_TIMEOUT_MS} from './dce-wss-protocol.js';

// Injected adapters read committed authority and authenticated sockets from
// the same DO. Socket attachments contain identity metadata, never tokens.
// Pending requests are volatile: on eviction they are never reconstructed or
// resent. The requester gets an ambiguous failure, not a fresh execution.
export function createDceWssBroker({readRoute,findSocket,timeoutMs=WSS_TIMEOUT_MS,maxPending=16,clock=Date.now}={}){
  if(typeof readRoute!=='function'||typeof findSocket!=='function'||!Number.isInteger(timeoutMs)||timeoutMs<10||timeoutMs>WSS_TIMEOUT_MS||!Number.isInteger(maxPending)||maxPending<1||maxPending>32)throw Error('invalid broker');
  const pending=new Map();
  function finish(id,value){const p=pending.get(id);if(!p)return false;pending.delete(id);clearTimeout(p.timer);p.resolve(value);return true;}
  function close(socket){for(const [id,p] of pending)if(p.socket===socket)finish(id,unknownOutcome());}
  function receive(socket,raw){
    let msg;try{msg=parseWssMessage(raw);}catch{close(socket);try{socket.close(1008,'invalid frame');}catch{}return false;}
    if(msg.type!=='result'||!validMessageId(msg.id))return false;
    const p=pending.get(msg.id);if(!p||p.socket!==socket)return false;
    try{if(clock()>=p.deadline||!sameDceRoute(p.route,readRoute())||findSocket(p.route.nodeId)!==socket||!sameDceRoute(p.route,msg.route))return finish(msg.id,unknownOutcome());
      return finish(msg.id,responseFromWss(msg.response));}catch{return finish(msg.id,unknownOutcome());}
  }
  async function dispatch(request){
    let headers,body;try{headers=safeHeaders(request.headers,'request');body=await readWssBody(request);}catch{return Response.json({error:'request_too_large'},{status:413});}
    let route,socket;try{route=readRoute();socket=validRoute(route)&&findSocket(route.nodeId);}catch{return unavailable();}
    if(!socket||pending.size>=maxPending||request.signal.aborted)return unavailable();
    const id=randomUUID(),deadline=clock()+timeoutMs;
    let frame;try{frame=encodeWssMessage({type:'request',id,route,deadline,headers,body});}catch{return Response.json({error:'request_too_large'},{status:413});}
    return new Promise(resolve=>{
      const timer=setTimeout(()=>finish(id,unknownOutcome()),timeoutMs);
      pending.set(id,{socket,route,deadline,resolve,timer,headers,body});
      try{if(!sameDceRoute(route,readRoute())||findSocket(route.nodeId)!==socket)return finish(id,unavailable());socket.send(frame);}catch{finish(id,unknownOutcome());}
    });
  }
  function remoteContext(socket,id,consume=false){
    const p=pending.get(id);
    if(!p||p.socket!==socket||clock()>=p.deadline||!sameDceRoute(p.route,readRoute())||findSocket(p.route.nodeId)!==socket||consume&&p.remoteUsed)return null;
    const auth=p.headers.authorization;
    if(typeof auth!=='string'||!/^Bearer [^\s]+$/.test(auth))return null;
    try{const context={token:auth.slice(7),payload:JSON.parse(decodeWssBody(p.body).toString('utf8')),deadline:p.deadline,route:p.route};if(consume)p.remoteUsed=true;return context;}catch{return null;}
  }
  return {dispatch,receive,close,remoteContext,pendingCount:()=>pending.size};
}
