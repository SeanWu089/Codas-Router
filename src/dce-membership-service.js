import {createServer} from 'node:http';
import {startDceRuntimeHost} from './dce-runtime-host.js';
import {acquireDceNativeGuard} from './dce-native-guard.js';

const json=(res,status,value)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(value));};
// Isolated read-only DCE membership endpoint. Same member/probe response
// contract as the legacy Core, but never loads or mutates legacy private
// state. No routing, enrollment, admin, task or MCP endpoints are enabled.
export async function startDceMembershipService({identity,supervisor,port=0,intervalMs=1500,streamPreview=false,streamCheckMs=3000,guardScope}={}){
  if(typeof supervisor?.authorizeMember!=='function'||!Number.isInteger(port)||port<0||port>65535||!Number.isSafeInteger(streamCheckMs)||streamCheckMs<500||streamCheckMs>5000)throw Error('DCE membership adapters required');
  let host=null,closed=false;const sockets=new Set();
  // Explicit loopback-only preview. A stream carries membership proof and
  // heartbeat only, never jobs. Limit admission to one preview subscriber.
  let stream=null;
  const proofKeys=['networkId','ownerId','deviceId','coreNodeId','coreEpoch','revision','digest','executionEnabled'];
  function openStream(res,token,body){
    if(stream){json(res,503,{error:'preview_stream_busy'});return;}
    const entry={res,timer:null,closed:false};stream=entry;
    const close=()=>{entry.closed=true;clearTimeout(entry.timer);if(stream===entry)stream=null;};
    res.once('close',close);res.once('error',close);
    res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','cache-control':'no-store','x-accel-buffering':'no'});
    res.write('event: ready\ndata: '+JSON.stringify(body)+'\n\n');
    const check=async()=>{
      if(entry.closed||closed)return;
      try{await host.serveMember(token,proof=>{
        if(entry.closed)return;
        if(closed||proof.mode!=='member'||!host.status().mayServe||!proofKeys.every(k=>proof[k]===body[k])){res.destroy();close();return;}
        // No unbounded queue on a slow client.
        if(!res.write(': verified\n\n')){res.destroy();close();}
      });}catch{res.destroy();close();}
      if(!entry.closed&&!closed)entry.timer=setTimeout(()=>{void check();},streamCheckMs);
    };
    entry.timer=setTimeout(()=>{void check();},streamCheckMs);
  }
  const server=createServer(async(req,res)=>{
    if(closed||!host){json(res,503,{error:'core_unavailable'});return;}
    try{
      const streamRoute=streamPreview===true&&req.url==='/_codassol/network/stream';
      if(req.method!=='GET'||(!streamRoute&&!['/_codassol/network/member','/_codassol/network/probe'].includes(req.url))){json(res,403,{error:'membership_only'});return;}
      const token=/^Bearer ([^\s]+)$/.exec(req.headers.authorization??'')?.[1];
      await host.serveMember(token,proof=>{
      const expected=host.status().epoch;
      if(closed||!host.status().mayServe||host.status().epoch!==expected||proof.mode==='unavailable'){json(res,503,{error:'core_unavailable'});return;}
      if(proof.mode!=='member'){json(res,401,{error:'invalid_member_token'});return;}
      if(proof.coreEpoch!==expected||proof.coreNodeId!==identity.nodeId||proof.networkId!==identity.networkId){json(res,503,{error:'core_unavailable'});return;}
      const {mode,...body}=proof;
      if(streamRoute||req.url.endsWith('/probe')){
        if(req.headers['x-codas-network-id']!==body.networkId||req.headers['x-codas-core-epoch']!==String(body.coreEpoch)||req.headers['x-codas-node-id']!==body.deviceId){json(res,409,{error:'network_identity_mismatch'});return;}
        if(streamRoute){openStream(res,token,body);return;}
        res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','cache-control':'no-store','x-accel-buffering':'no'});res.end('event: ready\ndata: '+JSON.stringify(body)+'\n\n');return;
      }
      json(res,200,{ok:true,...body});
      });
    }catch{if(!res.headersSent)json(res,503,{error:'core_unavailable'});else res.destroy();}
  });
  server.on('connection',s=>{sockets.add(s);s.once('close',()=>sockets.delete(s));});
  // Fencing terminates existing sockets; a subsequent connection must
  // independently pass the live authority/member gate. Loopback only.
  const fence=()=>{if(stream){stream.closed=true;clearTimeout(stream.timer);stream=null;}for(const s of sockets)s.destroy();};
  try{host=await startDceRuntimeHost({supervisor,intervalMs,acquireGuard:()=>guardScope?guardScope.acquire(identity,'runtime'):acquireDceNativeGuard(identity),onFence:fence});
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen({host:'127.0.0.1',port,exclusive:true},()=>{server.removeListener('error',reject);resolve();});});
  }catch(e){closed=true;fence();if(host)await host.stop();throw e;}
  let stopping;return Object.freeze({origin:'http://127.0.0.1:'+server.address().port,status:host.status,tick:host.tick,trigger:host.trigger,stop(){if(stopping)return stopping;closed=true;fence();stopping=(async()=>{await host.stop();await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()));})();return stopping;}});
}
