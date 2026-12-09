import {lstat,open} from 'node:fs/promises';
import path from 'node:path';

// Keep platform-specific authorization in the native host. Windows must
// supply the verified ACL adapter; chmod/mode bits are not Windows ACLs.
export function createDcePrivateStorage({directory,verifyPrivateDirectory}={}){
  const windows=process.platform==='win32';
  if(!path.isAbsolute(directory??'')||(windows&&typeof verifyPrivateDirectory!=='function'))throw Error('Private DCE storage adapter required');
  const privateMode=s=>windows||((s.mode&0o077)===0&&s.uid===process.getuid());
  async function check(){const s=await lstat(directory);if(!s.isDirectory()||s.isSymbolicLink()||!privateMode(s))throw Error('Unsafe DCE private directory');
    if(verifyPrivateDirectory&&await verifyPrivateDirectory(directory,{create:false})===false)throw Error('DCE private directory authorization refused');}
  async function checkFile(file,maxBytes){if(path.dirname(file)!==directory)throw Error('Unexpected DCE file path');
    await check();const s=await lstat(file);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||!privateMode(s)||s.size>maxBytes)throw Error('Unsafe DCE private file');}
  async function flush(){
    // Node cannot fsync directory handles on Windows. Native ACL checks,
    // flushed file content, atomic publication and reopen are required; do
    // not claim power-loss durability until native crash testing is done.
    if(!windows){const d=await open(directory,'r');try{await d.sync();}finally{await d.close();}}
    await check();
  }
  return Object.freeze({check,checkFile,flush});
}
