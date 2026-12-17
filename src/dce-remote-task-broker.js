import {randomUUID} from 'node:crypto';
import {dceTaskSubmission,dcePublicGrantHash} from './dce-task-identity.js';
import {isNetworkId,isNodeId} from './network-identity.js';
import {validRoute,sameDceRoute,validMessageId,encodeWssMessage,parseWssMessage,decodeWssBody,WSS_MAX_RESPONSE_BODY,WSS_TIMEOUT_MS} from './dce-wss-protocol.js';

// Opt-in transport composition. The gateway supplies authenticated socket
// identities and an atomic submission adapter; never trust a frame's actor.
// No endpoint registration or public grant expansion happens here.
export function createDceRemoteTaskBroker({networkId,readRoute,findSocket,authorizeSubmission,clock=Date.now,timeoutMs=WSS_TIMEOUT_MS,maxPending=16}={}){
  if(!isNetworkId(networkId)||typeof readRoute!=='function'||typeof findSocket!=='function'||typeof authorizeSubmission!=='function'||!Number.isInteger(timeoutMs)||timeoutMs<10||timeoutMs>WSS_TIMEOUT_MS||!Number.isInteger(maxPending)||maxPending<1||maxPending>32)throw Error('Explicit remote transport adapters required');
  const pending=new Map(),busyTargets=new Set();
  const uncertain=()=>({state:'uncertain'}),denied=()=>({state:'denied'});
  function finish(id,result){const p=pending.get(id);if(!p)return false;pending.delete(id);busyTargets.delete(p.target);clearTimeout(p.timer);p.resolve(result);return true;}
  function close(socket){for(const [id,p] of pending)if(p.source===socket||p.socket===socket)finish(id,uncertain());}
  function receive(socket,raw){
    let m;try{m=parseWssMessage(raw);}catch{return false;}
    if(m.type!=='target-result'||!validMessageId(m.id))return false;
    const p=pending.get(m.id);if(!p||p.socket!==socket)return false;
    try{
      if(clock()>=p.deadline||!sameDceRoute(p.route,readRoute())||findSocket(p.route.nodeId)!==p.source||findSocket(p.target)!==socket||m.taskId!==p.taskId||m.digest!==p.digest)return finish(m.id,uncertain());
      const r=m.result;
      if(r?.state==='completed')return finish(m.id,{state:'completed',result:new TextDecoder('utf-8',{fatal:true}).decode(decodeWssBody(r.body,WSS_MAX_RESPONSE_BODY))});
      if(['denied','unavailable','uncertain','running','expired'].includes(r?.state))return finish(m.id,{state:r.state});
      return finish(m.id,uncertain());
    }catch{return finish(m.id,uncertain());}
  }
  async function dispatch(source,task,publicToken){
    let route,submission,socket;
    try{
      task=Object.freeze(structuredClone(task));route=Object.freeze({...readRoute()});submission=dceTaskSubmission(task);
      if((task.publicGrantHash!==undefined||publicToken!==undefined)&&dcePublicGrantHash(publicToken)!==task.publicGrantHash)return denied();
      if(!source||!validRoute(route)||task.networkId!==networkId||task.coreNodeId!==route.nodeId||task.epoch!==route.epoch||task.revision!==route.revision||task.ledgerDigest!==route.digest||task.targetNodeId===route.nodeId||task.expiresAt<=clock()||task.expiresAt-clock()>timeoutMs||findSocket(route.nodeId)!==source)return denied();
      socket=findSocket(task.targetNodeId);if(!socket||pending.size>=maxPending||busyTargets.has(task.targetNodeId))return {state:'unavailable'};
      const result=await authorizeSubmission({source,route,submission});
      if(result!==true)return denied();
      if(!sameDceRoute(route,readRoute())||findSocket(route.nodeId)!==source||findSocket(task.targetNodeId)!==socket||task.expiresAt<=clock()||pending.size>=maxPending||busyTargets.has(task.targetNodeId))return {state:'unavailable'};
    }catch{return denied();}
    const id=randomUUID(),deadline=Math.min(task.expiresAt,clock()+timeoutMs),target=task.targetNodeId;
    let frame;try{frame=encodeWssMessage({type:'target-task',id,task,deadline,...(publicToken!==undefined?{publicToken}:{})});}catch{return denied();}
    return new Promise(resolve=>{
      const timer=setTimeout(()=>finish(id,uncertain()),Math.max(1,deadline-clock()));
      busyTargets.add(target);pending.set(id,{source,socket,target,taskId:task.id,digest:submission.digest,route,deadline,resolve,timer});
      try{socket.send(frame);}catch{finish(id,uncertain());}
    });
  }
  return Object.freeze({dispatch,receive,close,pendingCount:()=>pending.size});
}

// Only call on a gateway-authenticated, pinned transport. The executor
// separately verifies the original submission and the atomic target start.
export function createDceRemoteTaskReceiver({identity,executor,active,clock=Date.now}={}){
  if(!isNodeId(identity?.nodeId)||!isNetworkId(identity?.networkId)||typeof executor?.execute!=='function'||typeof active!=='function')throw Error('Explicit target transport adapters required');
  let busy=false;
  return async raw=>{
    let m,submission;try{m=parseWssMessage(raw);submission=dceTaskSubmission(m.task);}catch{return null;}
    const t=m.task;if(m.type!=='target-task'||!validMessageId(m.id)||t.networkId!==identity.networkId||t.targetNodeId!==identity.nodeId||!Number.isSafeInteger(m.deadline)||m.deadline<=clock()||m.deadline!==t.expiresAt||m.deadline-clock()>WSS_TIMEOUT_MS||!active())return null;
    const reply=result=>{
      if(result?.state==='completed'){
        if(typeof result.result!=='string'||Buffer.byteLength(result.result)>WSS_MAX_RESPONSE_BODY)result={state:'uncertain'};
        else result={state:'completed',body:Buffer.from(result.result).toString('base64')};
      }
      return encodeWssMessage({type:'target-result',id:m.id,taskId:t.id,digest:submission.digest,result});
    };
    if(busy)return reply({state:'unavailable'});
    busy=true;
    try{if((t.publicGrantHash!==undefined||m.publicToken!==undefined)&&dcePublicGrantHash(m.publicToken)!==t.publicGrantHash)return reply({state:'denied'});const result=await executor.execute(t,Object.freeze({networkId:t.networkId,nodeId:t.coreNodeId,epoch:t.epoch}),()=>active()&&clock()<m.deadline,m.publicToken);return active()&&clock()<m.deadline?reply(result):null;}catch{return active()&&clock()<m.deadline?reply({state:'uncertain'}):null;}finally{busy=false;}
  };
}
