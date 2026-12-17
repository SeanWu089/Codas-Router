// Shared WSS transport, with bounded readiness and cancellable reconnect.
// The native owner supplies existing enrolled identity and local consent.
import {WebSocket} from 'ws';
import {randomUUID} from 'node:crypto';
import {HttpsProxyAgent} from 'https-proxy-agent';
import {setTimeout as delay} from 'node:timers/promises';
import {isNodeId} from './network-identity.js';
import {validRoute,validMessageId,parseWssMessage,encodeWssMessage,decodeWssBody,readWssBody,safeHeaders,WSS_MAX_RESPONSE_BODY,WSS_MAX_FRAME,WSS_TIMEOUT_MS} from './dce-wss-protocol.js';

export function startDceWssMember({issuer,nodeId,secret,service,client,active,proxy,onState=()=>{},onChange=()=>{},fetchFn=fetch,clock=Date.now,readyTimeoutMs=8000,targetReceiverFactory,tpnReceiverFactory,openSocket=(url,options)=>new WebSocket(url,options)}={}){
  const endpoint=new URL(issuer),origin=new URL(service.origin);
  if(endpoint.protocol!=='https:'||endpoint.origin!==issuer||endpoint.username||endpoint.password||origin.protocol!=='http:'||origin.hostname!=='127.0.0.1'||origin.pathname!=='/'||origin.search||origin.hash||!isNodeId(nodeId)||! /^[a-f0-9]{64}$/.test(secret??'')||typeof active!=='function')throw Error('explicit DCE member configuration required');
  let agent;if(proxy){const p=new URL(proxy);if(!['http:','https:'].includes(p.protocol)||p.username||p.password||p.search||p.hash||p.pathname!=='/')throw Error('invalid proxy');agent=new HttpsProxyAgent(p);}
  const url=new URL('/v2/connect',issuer);url.protocol='wss:';
  if(!Number.isSafeInteger(readyTimeoutMs)||readyTimeoutMs<1||readyTimeoutMs>60000)throw Error('Invalid readiness timeout');
  const shutdown=new AbortController();
  let stopped=false,socket=null,job=null,remotePending=null;const isActive=()=>!stopped&&active();
  let reader=null,limitedUntil=0;
  const reads=new Map();
  // undefined means no negotiated channel. Once sent, never retry over HTTP.
  function controlRead(action,payload={}){
    const ws=reader;
    if(!ws)return undefined;
    return new Promise((resolve,reject)=>{
      if(!isActive()||socket!==ws||ws.readyState!==WebSocket.OPEN||reads.size>=12||
          ws.bufferedAmount>WSS_MAX_FRAME)throw Error('Control unavailable');
      const id=randomUUID();
      const finish=msg=>{
        if(!reads.delete(id))return;
        clearTimeout(timer);
        if(reader===ws&&isActive()&&msg?.ok===true&&Object.hasOwn(msg,'result'))resolve(msg.result);
        else reject(Error('Control unavailable'));
      };
      const timer=setTimeout(()=>{finish();if(reader===ws)ws.terminate();},4000);
      reads.set(id,finish);
      try{ws.send(encodeWssMessage({type:'control-read',id,action,payload}));}catch{finish();}
    });
  }
  function finishRemote(value){const p=remotePending;if(!p)return;remotePending=null;clearTimeout(p.timer);p.signal?.removeEventListener('abort',p.abort);p.resolve(value);}
  function dispatchRemote(task,context){
    const ws=socket,signal=context?.signal;
    if(!isActive()||!job||job.ws!==ws||job.id!==context?.parentId||!ws||ws.readyState!==WebSocket.OPEN||remotePending||signal?.aborted||task.expiresAt>job.deadline||task.expiresAt<=clock())return Promise.resolve({state:'unavailable'});
    return new Promise(resolve=>{
      const id=randomUUID(),abort=()=>finishRemote({state:'uncertain'});
      const timer=setTimeout(abort,Math.max(1,task.expiresAt-clock()));remotePending={id,ws,resolve,timer,signal,abort};signal?.addEventListener('abort',abort,{once:true});
      try{if(signal?.aborted){abort();return;}ws.send(encodeWssMessage({type:'remote-dispatch',id,parentId:job.id,task}));}catch{abort();}
    });
  }
  async function handle(ws,msg,seen){
    if(!isActive()||ws!==socket||msg.type!=='request'||!validMessageId(msg.id)||!validRoute(msg.route)||msg.route.nodeId!==nodeId||!Number.isSafeInteger(msg.deadline)||msg.deadline<=clock()||msg.deadline-clock()>WSS_TIMEOUT_MS+5000||seen.has(msg.id))return;
    // A bounded, per-session replay floor; close rather than evict IDs.
    if(seen.size>=4096){ws.close(1008,'session limit');return;}seen.add(msg.id);
    const reply=(status,error)=>({status,headers:{'content-type':'application/json'},body:Buffer.from(JSON.stringify({error})).toString('base64')});
    let response;
    const started=performance.now();let statusMs=null,routerMs=null,bodyMs=null;
    if(job)response=reply(503,'local_busy');
    else{
      const controller=new AbortController();job={ws,controller,id:msg.id,deadline:msg.deadline};const timer=setTimeout(()=>controller.abort(),Math.max(1,msg.deadline-clock()));
      try{
        const body=decodeWssBody(msg.body),headers=safeHeaders(msg.headers,'request');
        const boundDispatch=typeof service.dispatchRouted==='function';
        let state;
        if(!boundDispatch){const statusStarted=performance.now();try{state=await client.request('status');}finally{statusMs=Math.round(performance.now()-statusStarted);}}
        const status=service.status();
        if(!isActive()||socket!==ws||controller.signal.aborted||!boundDispatch&&(state?.pending||state?.leaderNodeId!==nodeId||state.epoch!==msg.route.epoch||state.leaseExpiresAt<=clock()||state.latest?.revision!==msg.route.revision||state.latest?.digest!==msg.route.digest)||status.role!=='core'||status.epoch!==msg.route.epoch)response=reply(503,'core_authority_unavailable');
        else{
          // Fixed loopback path only. Existing local Router checks live
          // authority, OAuth revocation, allowed root and exact tool policy.
          const routerStarted=performance.now();
          let r;try{r=boundDispatch?await service.dispatchRouted({route:msg.route,deadline:msg.deadline,parentId:msg.id,headers,body,signal:controller.signal,fetchFn}):await fetchFn(origin.origin+'/mcp',{method:'POST',headers,body,redirect:'error',signal:controller.signal});}finally{routerMs=Math.round(performance.now()-routerStarted);}
          const bodyStarted=performance.now();
          try{response={status:r.status,headers:safeHeaders(r.headers,'response'),body:await readWssBody(r,WSS_MAX_RESPONSE_BODY)};}finally{bodyMs=Math.round(performance.now()-bodyStarted);}
          // Scoped acceptance diagnostics: fixed tool names, status, and
          // allowlisted error categories only; never log arguments/results.
          try{const req=JSON.parse(body.toString('utf8'));const name=req.params?.name;if(['codas_dce_status','codas_list_devices','open_workspace','read'].includes(name)){
            let code='none';if(r.status>=400){try{const e=JSON.parse(decodeWssBody(response.body).toString('utf8')).error;code=['DEVICE_OFFLINE','DEVICE_NOT_FOUND','PATH_NOT_ON_DEVICE','WORKSPACE_NOT_FOUND','WORKSPACE_BINDING_CONFLICT','dce_local_scope_denied','dce_remote_unavailable','core_authority_unavailable','authorization_state_unavailable','local_authorization_unavailable','mcp_routing_failed','invalid_token'].includes(e)?e:'other';}catch{code='unparsed';}}
            console.log(JSON.stringify({event:'dce-wss-call',tool:name,http:r.status,error:code,epoch:msg.route.epoch,correlation_id:msg.id,format:(r.headers.get('content-type')??'').includes('text/event-stream')?'sse':'other'}));
          }}catch{}
          // Log only the diagnostic receipt and broker correlation, never
          // the public bearer, request payload, or arbitrary tool output.
          if(r.status===200){try{const request=JSON.parse(body.toString('utf8'));if(request.method==='tools/call'&&request.params?.name==='codas_dce_status'){const data=JSON.parse(decodeWssBody(response.body).toString('utf8')).result?.structuredContent;if(validMessageId(data?.receipt_id)&&data.epoch===msg.route.epoch&&data.architecture==='DCE')console.log(JSON.stringify({event:'dce-wss-receipt',receipt_id:data.receipt_id,epoch:msg.route.epoch,correlation_id:msg.id}));}}catch{}}
        }
      }catch(e){const code=e?.code==='wss_body_limit'?'upstream_response_too_large':'upstream_outcome_unknown';console.log(JSON.stringify({event:'dce-wss-failure',error:code,epoch:msg.route.epoch,correlation_id:msg.id}));response=reply(502,code);}
      finally{clearTimeout(timer);if(job?.controller===controller)job=null;}
    }
    // Only numeric durations and existing opaque correlation metadata; no
    // bearer, arguments, results or file paths enter performance logs.
    console.log(JSON.stringify({event:'dce-wss-timing',correlation_id:msg.id,epoch:msg.route.epoch,http:response.status,status_ms:statusMs,router_ms:routerMs,body_ms:bodyMs,total_ms:Math.round(performance.now()-started)}));
    if(!isActive()||socket!==ws||ws.readyState!==WebSocket.OPEN||clock()>=msg.deadline)return;
    try{if(ws.bufferedAmount>WSS_MAX_FRAME)throw Error('backpressure');ws.send(encodeWssMessage({type:'result',id:msg.id,route:msg.route,response}));}catch{ws.close(1011,'response unavailable');}
  }
  const done=(async()=>{
    let attempt=0;
    while(isActive()){
      await new Promise(resolve=>{
        let ws;
        try{ws=openSocket(url,{headers:{authorization:'Bearer '+secret,'x-codassol-installation-id':nodeId},agent,handshakeTimeout:8000,maxPayload:WSS_MAX_FRAME,perMessageDeflate:false,followRedirects:false});}
        catch{onState('disconnected');resolve();return;}
        socket=ws;let ready=false,lastPong=clock();const seen=new Set();
        // The HTTP upgrade and the application-level ready frame are distinct.
        // Pongs alone cannot admit work or extend the readiness deadline.
        const deadline=setTimeout(()=>{if(socket===ws&&!ready)ws.terminate();},8000+readyTimeoutMs);
        let afterOpen;
        const arm=()=>{
          if(socket!==ws||ready||afterOpen)return;
          clearTimeout(deadline);
          afterOpen=setTimeout(()=>{if(socket===ws&&!ready)ws.terminate();},readyTimeoutMs);
        };
        if(ws.readyState===WebSocket.OPEN)arm();else ws.once('open',arm);
        const keepalive=setInterval(()=>{
          if(!isActive()||clock()-lastPong>45000){ws.terminate();return;}
          if(ws.readyState===WebSocket.OPEN)try{ws.send('ping');}catch{ws.terminate();}
        },15000);keepalive.unref?.();
        const sessionLive=()=>ready&&isActive()&&socket===ws&&ws.readyState===WebSocket.OPEN;
        const direct=tpnReceiverFactory?.(sessionLive);
        const receiveTarget=targetReceiverFactory?.(()=>ready&&isActive()&&socket===ws&&ws.readyState===WebSocket.OPEN);
        ws.on('message',(data,binary)=>{try{if(socket!==ws||!isActive()||ws.readyState!==WebSocket.OPEN)return;if(binary)throw Error('binary');if(data.toString()==='pong'){lastPong=clock();return;}const msg=parseWssMessage(data.toString());if(msg.type==='ready'&&msg.version===1&&!ready){clearTimeout(deadline);clearTimeout(afterOpen);ready=true;lastPong=clock();attempt=0;if(msg.controlReads===1)reader=ws;ws.send('ping');if(direct)ws.send(direct.join);onState('connected');return;}if(!ready)return;
          if(msg.type==='control-change'){if(reader===ws&&sessionLive())onChange(msg);return;}
          if(msg.type==='control-result'){reads.get(msg.id)?.(msg);return;}
          if(msg.type==='tpn-call'){
            if(direct&&sessionLive())void direct.receive(msg).then(reply=>{
              if(reply&&sessionLive())ws.send(reply);
            }).catch(()=>ws.close(1011,'direct unavailable'));
            return;
          }
          if(msg.type==='remote-result'){const p=remotePending;if(p?.ws===ws&&p.id===msg.id){const r=msg.result;if(r?.state==='completed')finishRemote({state:'completed',result:new TextDecoder('utf-8',{fatal:true}).decode(decodeWssBody(r.body,WSS_MAX_RESPONSE_BODY))});else finishRemote({state:['denied','unavailable','uncertain','running','expired'].includes(r?.state)?r.state:'uncertain'});}return;}
          if(msg.type==='target-task'){if(!isActive()){ws.close(1008,'local consent unavailable');return;}if(receiveTarget)void receiveTarget(data.toString()).then(reply=>{if(reply&&isActive()&&socket===ws&&ws.readyState===WebSocket.OPEN)ws.send(reply);}).catch(()=>ws.close(1011,'target unavailable'));return;}
          void handle(ws,msg,seen).catch(()=>ws.close(1011,'handler unavailable'));}catch{ws.close(1008,'invalid message');}});
        ws.on('error',error=>{
          if(error?.message==='Unexpected server response: 429')limitedUntil=clock()+60000;
        });
        ws.once('close',()=>{
          if(reader===ws){reader=null;for(const finish of reads.values())finish();}
          clearInterval(keepalive);clearTimeout(deadline);clearTimeout(afterOpen);if(job?.ws===ws)job.controller.abort();if(remotePending?.ws===ws)finishRemote({state:'uncertain'});if(socket===ws)socket=null;onState('disconnected');resolve();});
      });
      if(isActive())await delay(Math.max(limitedUntil-clock(),Math.min(30000,250*2**Math.min(attempt++,7)))+Math.floor(Math.random()*200),undefined,{signal:shutdown.signal}).catch(error=>{if(!shutdown.signal.aborted)throw error;});
    }
  })();
  return {controlRead,dispatchRemote,async stop(){stopped=true;shutdown.abort();job?.controller.abort();finishRemote({state:'uncertain'});socket?.terminate();await done;agent?.destroy();}};
}
