// Renderer-independent runtime lifecycle, shared by Standard and Debug. The host owns the worker; a disconnected
// renderer never implies a user stop. No public listener, persisted command,
// or automatic consent. The caller supplies an ACL-protected session secret.
import {createServer,createConnection} from 'node:net';
import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';

const LIMIT=65536;
const nonce=()=>randomBytes(32).toString('hex');
const validHex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const proof=(secret,role,a,b)=>createHmac('sha256',secret).update(`${role}:${a}:${b}`).digest('hex');
const equal=(a,b)=>validHex(a)&&validHex(b)&&timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));
const write=(socket,value)=>{if(!socket.destroyed&&socket.writable){const data=JSON.stringify(value)+'\n';if(Buffer.byteLength(data)>LIMIT||socket.writableLength>LIMIT*4){socket.destroy();return;}socket.write(data);}};
function lines(stream,accept,invalid){
  let buffer='';stream.setEncoding('utf8');stream.on('data',chunk=>{
    buffer+=chunk;
    let end;while((end=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);if(Buffer.byteLength(line)>LIMIT){invalid();return;}let value;try{value=JSON.parse(line);}catch{invalid();return;}accept(value);}
    if(Buffer.byteLength(buffer)>LIMIT)invalid();
  });
}

export async function hostRuntime({worker,secret,clock=Date.now,onExit=()=>{}}){
  if(!validHex(secret))throw Error('RUNTIME_SESSION_SECRET_REQUIRED');
  const snapshots=new Map();const sockets=new Set();let controller=null,started=false,stopping=false,exited=false,stopFailed=false;
  const remember=msg=>{
    if(!msg||typeof msg!=='object')return;
    if(msg.type==='state'){snapshots.set('state',{msg,at:clock()});if(msg.value==='stopped'){snapshots.delete('networkView');snapshots.delete('coreCandidate');}}
    else if(msg.type==='coreCandidate')snapshots.set('coreCandidate',{msg,at:clock()});
    else if(msg.type==='networkView')snapshots.set('networkView',{msg,at:clock()});
    else if(msg.type==='paired')snapshots.set('paired',{msg,at:clock()});
    else if(msg.type==='diagnostic'&&['public','backend','proxy'].includes(msg.layer))snapshots.set('diagnostic:'+msg.layer,{msg,at:clock()});
    else if(msg.type==='error'){snapshots.set('error',{msg,at:clock()});if(msg.code==='DCE_STOP_UNVERIFIED')stopFailed=true;}
    // Never replay approval prompts, commands, or responses to another renderer.
    if(controller)write(controller,{type:'event',value:msg});
  };
  const stop=()=>{if(stopping||exited)return;stopping=true;worker.send({type:'stop'});};
  worker.onMessage(remember);
  const server=createServer(socket=>{
    if(sockets.size>=8){socket.destroy();return;}
    sockets.add(socket);socket.on('error',()=>{});socket.on('close',()=>{sockets.delete(socket);if(controller===socket)controller=null;});
    let phase='hello',a,b;const timer=setTimeout(()=>socket.destroy(),3000);timer.unref();socket.once('close',()=>clearTimeout(timer));
    lines(socket,msg=>{
      if(phase==='hello'){
        if(msg?.type!=='hello'||!validHex(msg.nonce)){socket.destroy();return;}
        a=msg.nonce;b=nonce();phase='authenticate';write(socket,{type:'challenge',nonce:b,proof:proof(secret,'host',a,b)});return;
      }
      if(phase==='authenticate'){
        if(msg?.type!=='authenticate'||!equal(msg.proof,proof(secret,'renderer',a,b))){socket.destroy();return;}
        clearTimeout(timer);phase='attached';const previous=controller;controller=socket;previous?.destroy();
        write(socket,{type:'attached',started,stopping,pid:worker.pid});
        for(const key of ['paired','state','diagnostic:proxy','diagnostic:public','diagnostic:backend','error','coreCandidate','networkView']){
          const entry=snapshots.get(key);if(!entry)continue;
          // A stale positive Core report must not acquire a new UI freshness lease.
          if((key==='coreCandidate'&&clock()-entry.at>=3000)||(key==='networkView'&&clock()-entry.at>=10000))continue;
          write(socket,{type:'event',value:entry.msg});
        }return;
      }
      if(controller!==socket||stopping||exited)return;
      const value=msg?.value;
      if(msg?.type!=='command'||!value||typeof value!=='object')return;
      if(value.type==='start'&&!started&&value.localConsent===true&&value.authorizationMode==='session-v1'){
        started=true;worker.send(value);
      }else if(value.type==='stop')stop();
      else if(value.type==='approve'&&started&&typeof value.id==='string'&&typeof value.allow==='boolean')worker.send(value);
    },()=>socket.destroy());
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  server.on('error',stop);
  worker.onExit((code)=>{exited=true;const verified=code===0&&!stopFailed;for(const socket of sockets){write(socket,{type:'event',value:{type:'runtimeHostExited',verified}});socket.end();}server.close();onExit(verified);});
  return {port:server.address().port,stop,close:()=>{stop();for(const s of sockets)s.destroy();server.close();}};
}

export async function attachRuntime({port,secret,onEvent=()=>{},onClose=()=>{}}){
  if(!validHex(secret)||!Number.isInteger(port)||port<1||port>65535)throw Error('RUNTIME_SESSION_INVALID');
  const socket=createConnection({host:'127.0.0.1',port});const a=nonce();let phase='challenge',attached=false;
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>socket.destroy(Error('RUNTIME_ATTACH_TIMEOUT')),4000);timer.unref();
    const fail=()=>{clearTimeout(timer);if(!attached)reject(Error('RUNTIME_ATTACH_FAILED'));};
    socket.on('error',fail);socket.on('close',()=>{fail();if(attached)onClose();});
    socket.once('connect',()=>write(socket,{type:'hello',nonce:a}));
    lines(socket,msg=>{
      if(phase==='challenge'){
        if(msg?.type!=='challenge'||!validHex(msg.nonce)||!equal(msg.proof,proof(secret,'host',a,msg.nonce))){socket.destroy();return;}
        phase='attached';write(socket,{type:'authenticate',proof:proof(secret,'renderer',a,msg.nonce)});return;
      }
      if(!attached){if(msg?.type!=='attached'){socket.destroy();return;}attached=true;clearTimeout(timer);resolve({pid:msg.pid,started:msg.started,stopping:msg.stopping,send:value=>write(socket,{type:'command',value}),detach:()=>socket.destroy()});return;}
      if(msg?.type==='event')onEvent(msg.value);
    },()=>socket.destroy());
  });
}
