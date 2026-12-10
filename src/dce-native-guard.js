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
