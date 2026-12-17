import { createRouterServer } from './server.js';
import { startDceRuntimeHost } from './dce-runtime-host.js';
import { acquireDceNativeGuard } from './dce-native-guard.js';
import { randomUUID } from 'node:crypto';
import { validRoute } from './dce-wss-protocol.js';

// Explicit local Router dispatch adapter. Existing backend OAuth and workspace
// checks still apply. No public tunnel, legacy membership migration, or remote
// task execution is provisioned by this module.
export async function startDceRouterService({identity,supervisor,config,runtime,intervalMs=1000,checkBackend=async()=>true,acceptance=null,guardScope}={}) {
  if (!runtime || config?.listenHost !== '127.0.0.1' ||
      config?.backendHost !== '127.0.0.1' || !Number.isInteger(config.listenPort) ||
      config.listenPort < 0 || config.listenPort > 65535 ||
      config.membershipOnly || runtime.privateState?.network ||
      runtime.privateState?.witnessRequired || config.dceRequestGuard || typeof checkBackend!=='function') {
    throw Error('Explicit isolated local Router configuration required');
  }
  let host,closed=false,stopping;
  const routed=new Map(),bound=new WeakMap();
  const routeHeader='x-codas-local-route-ticket';
  const live=context=>!closed&&!context.signal?.aborted&&context.deadline>Date.now();
  // A ticket is generated only by the in-process WSS adapter, never from
  // public headers. Single use, request scoped, bounded, and not forwarded.
  function bindRoute(req){
    const ticket=req.headers[routeHeader];delete req.headers[routeHeader];
    if(ticket===undefined)return true;
    if(typeof ticket!=='string'||req.method!=='POST'||req.url!=='/mcp')return false;
    const context=routed.get(ticket);routed.delete(ticket);
    if(!context||!live(context))return false;
    bound.set(req,context);return true;
  }
  if(acceptance&&(typeof acceptance.label!=='string'||!acceptance.label||!config.dcePublicAccess||config.dcePublicAccess.issuer!==acceptance.issuer||!['WSS','HTTPS'].includes(acceptance.transport)))throw Error('Explicit DCE acceptance metadata required');
  const sockets=new Set();
  const fence=()=>{ for(const socket of sockets) socket.destroy(); };
  const server=createRouterServer({...config,...(typeof config.dceDispatchRemote==='function'?{dceDispatchRemote:async(req,payload)=>{
    const context=bound.get(req);if(!context||!live(context))return {state:'local'};
    return config.dceDispatchRemote(payload,{...context,publicToken:typeof req.headers.authorization==='string'&&req.headers.authorization.startsWith('Bearer ')?req.headers.authorization.slice(7):null});
  }}:{}),...(acceptance?{dceAcceptanceStatus:()=>{
    const state=host?.status();if(closed||!state?.mayServe||state.role!=='core'||!Number.isSafeInteger(state.epoch))return null;
    const receipt={architecture:'DCE',transport:acceptance.transport,issuer:acceptance.issuer,core:acceptance.label,epoch:state.epoch,receipt_id:randomUUID()};
    console.log(JSON.stringify({event:'dce-status-receipt',...receipt}));return receipt;
  }}:{}),dceBindRoute:bindRoute,dceRequestGuard:async req=>{
    if(closed||!host)return false;
    const context=bound.get(req);
    try{if(context&&!live(context)||await checkBackend()!==true||closed||context&&!live(context))return false;return await host.authorizeRequest(context?.route)===true&&!closed&&(!context||live(context));}catch{return false;}
  }},runtime);
  server.on('connection',s=>{sockets.add(s);s.once('close',()=>sockets.delete(s));});
  try {
    // Reserve the actual dispatch listener before contending. A failed bind
    // must never acquire an otherwise unusable leadership lease.
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(config.listenPort,'127.0.0.1',()=>{server.removeListener('error',reject);resolve();});});
    host=await startDceRuntimeHost({supervisor,intervalMs,acquireGuard:()=>guardScope?guardScope.acquire(identity,'runtime'):acquireDceNativeGuard(identity),onFence:fence,onAdmissionTiming:timing=>console.log(JSON.stringify({event:'dce-admission-timing',...timing}))});
  } catch(e) {
    closed=true;fence();await host?.stop();await new Promise(resolve=>server.close(resolve));throw e;
  }
  const origin='http://127.0.0.1:'+server.address().port;
  return Object.freeze({origin,status:host.status,tick:host.tick,trigger:host.trigger,
    ...(typeof supervisor.matchesRoute==='function'?{
    async dispatchRouted({route,deadline,parentId,headers,body,signal,fetchFn=fetch}){
      const context={route:Object.freeze({...route}),deadline,parentId,signal};
      if(!validRoute(route)||route.nodeId!==identity.nodeId||!Number.isSafeInteger(deadline)||!live(context)||routed.size>=16||typeof supervisor.matchesRoute!=='function')return Response.json({error:'core_authority_unavailable'},{status:503});
      const ticket=randomUUID();routed.set(ticket,context);
      try{const localHeaders=new Headers(headers);localHeaders.set(routeHeader,ticket);return await fetchFn(origin+'/mcp',{method:'POST',headers:localHeaders,body,redirect:'error',signal});}
      finally{routed.delete(ticket);}
    }}:{}),
    stop(){if(stopping)return stopping;closed=true;fence();stopping=(async()=>{try{await host.stop();}finally{await new Promise(resolve=>server.close(resolve));}})();return stopping;}});
}
