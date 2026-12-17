import {createServer} from 'node:net';
import {createHash} from 'node:crypto';
import {isNodeId,isNetworkId} from './network-identity.js';

// Kernel-owned reservation, automatically released on process exit.
// Windows uses a named pipe rather than a TCP port: Hyper-V/WinNAT may
// reserve arbitrary blocks of the dynamic port range. This is not a
// distributed lock or a security boundary against a malicious local user.
function guardDigest(identity){
  if(!isNodeId(identity?.nodeId)||!isNetworkId(identity?.networkId))throw Error('Invalid local guard identity');
  return createHash('sha256').update(identity.networkId+'\0'+identity.nodeId).digest();
}
export function dceGuardPort(identity){
  return 49152+(guardDigest(identity).readUInt16BE(0)%16384);
}
export function dceGuardAddress(identity){
  return process.platform==='win32'
    ? {path:'\\\\.\\pipe\\codas-dce-guard-'+guardDigest(identity).toString('hex'),exclusive:true,readableAll:false,writableAll:false}
    : {host:'127.0.0.1',port:dceGuardPort(identity),exclusive:true};
}
export async function acquireDceNativeGuard(identity){
  const server=createServer(socket=>socket.destroy());
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(dceGuardAddress(identity),()=>{server.removeListener('error',reject);resolve();});});
  let released=false;return async()=>{if(released)return;await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()));released=true;};
}

// Explicit same-process composition: runtime and receipts share ONE
// unchanged kernel reservation. A second process (including older
// binaries) still cannot open either role while this reservation is held.
export function createDceNativeGuardScope(identity){
  guardDigest(identity);
  const pin={networkId:identity.networkId,nodeId:identity.nodeId};
  const held=new Set();
  let queue=Promise.resolve(),releaseKernel=null,faulted=false;
  const serial=fn=>{const next=queue.then(fn);queue=next.catch(()=>{});return next;};
  return Object.freeze({acquire(candidate,purpose){return serial(async()=>{
    if(candidate?.networkId!==pin.networkId||candidate?.nodeId!==pin.nodeId||!['runtime','receipts'].includes(purpose)||faulted)throw Error('Invalid or faulted DCE guard scope');
    if(held.has(purpose))throw Object.assign(Error('DCE guard purpose already held'),{code:'EADDRINUSE'});
    if(!releaseKernel)releaseKernel=await acquireDceNativeGuard(pin);
    held.add(purpose);
    let released=false;
    return ()=>serial(async()=>{
      if(released)return;
      if(held.size===1){
        try{await releaseKernel();}catch(e){faulted=true;throw e;}
        releaseKernel=null;
      }
      held.delete(purpose);released=true;
    });
  });}});
}
