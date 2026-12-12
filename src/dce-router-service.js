import { createRouterServer } from './server.js';
import { startDceRuntimeHost } from './dce-runtime-host.js';
import { acquireDceNativeGuard } from './dce-native-guard.js';
import { randomUUID } from 'node:crypto';

// Explicit local Router dispatch adapter. Existing backend OAuth and workspace
// checks still apply. No public tunnel, legacy membership migration, or remote
// task execution is provisioned by this module.
export async function startDceRouterService({identity,supervisor,config,runtime,intervalMs=1000,checkBackend=async()=>true,acceptance=null}={}) {
  if (!runtime || config?.listenHost !== '127.0.0.1' ||
      config?.backendHost !== '127.0.0.1' || !Number.isInteger(config.listenPort) ||
      config.listenPort < 0 || config.listenPort > 65535 ||
      config.membershipOnly || runtime.privateState?.network ||
      runtime.privateState?.witnessRequired || config.dceRequestGuard || typeof checkBackend!=='function') {
    throw Error('Explicit isolated local Router configuration required');
  }
  let host,closed=false,stopping;
  if(acceptance&&(typeof acceptance.label!=='string'||!acceptance.label||!config.dcePublicAccess||config.dcePublicAccess.issuer!==acceptance.issuer||!['WSS','HTTPS'].includes(acceptance.transport)))throw Error('Explicit DCE acceptance metadata required');
  const sockets=new Set();
  const fence=()=>{ for(const socket of sockets) socket.destroy(); };
  const server=createRouterServer({...config,...(acceptance?{dceAcceptanceStatus:()=>{
    const state=host?.status();if(closed||!state?.mayServe||state.role!=='core'||!Number.isSafeInteger(state.epoch))return null;
    const receipt={architecture:'DCE',transport:acceptance.transport,issuer:acceptance.issuer,core:acceptance.label,epoch:state.epoch,receipt_id:randomUUID()};
    console.log(JSON.stringify({event:'dce-status-receipt',...receipt}));return receipt;
  }}:{}),dceRequestGuard:async()=>{
    if(closed||!host)return false;
    try{if(await checkBackend()!==true||closed)return false;return await host.authorizeRequest()===true&&!closed;}catch{return false;}
  }},runtime);
  server.on('connection',s=>{sockets.add(s);s.once('close',()=>sockets.delete(s));});
  try {
    // Reserve the actual dispatch listener before contending. A failed bind
    // must never acquire an otherwise unusable leadership lease.
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(config.listenPort,'127.0.0.1',()=>{server.removeListener('error',reject);resolve();});});
    host=await startDceRuntimeHost({supervisor,intervalMs,acquireGuard:()=>acquireDceNativeGuard(identity),onFence:fence,onAdmissionTiming:timing=>console.log(JSON.stringify({event:'dce-admission-timing',...timing}))});
  } catch(e) {
    closed=true;fence();await host?.stop();await new Promise(resolve=>server.close(resolve));throw e;
  }
  return Object.freeze({origin:'http://127.0.0.1:'+server.address().port,status:host.status,tick:host.tick,trigger:host.trigger,
    stop(){if(stopping)return stopping;closed=true;fence();stopping=(async()=>{try{await host.stop();}finally{await new Promise(resolve=>server.close(resolve));}})();return stopping;}});
}
