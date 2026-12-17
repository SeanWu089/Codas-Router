// Optional nested instruction discovery only. Authorization, root validation,
// loaded root instructions and all actual file operations stay in DevSpace.
import path from 'node:path';
import os from 'node:os';
import {pathToFileURL} from 'node:url';

export function installContextPolicy(Registry, home=os.homedir()) {
  const original=Registry.prototype.findAvailableAgentsFiles;
  if(typeof original!=='function') throw Error('UNSUPPORTED_WORKSPACE_REGISTRY');
  const key=p=>process.platform==='win32'?path.resolve(p).toLowerCase():path.resolve(p);
  const broad=new Set([key(path.join(home,'Desktop'))]);
  Registry.prototype.findAvailableAgentsFiles=async function(root,loaded){
    // These container folders may span many cloud-backed projects. Open the
    // specific project to discover its nested instructions on demand.
    if(broad.has(key(root)))return [];
    try{return await original.call(this,root,loaded);}
    catch(error){
      if(error.syscall==='readdir' && (error.errno===-11 || ['EAGAIN','EDEADLK'].includes(error.code)))return [];
      throw error;
    }
  };
}
if(process.argv[1] && path.basename(process.argv[1])==='cli.js' && process.env.CODAS_WINDOWS_STATE_DIR){
  const {WorkspaceRegistry}=await import(pathToFileURL(path.join(path.dirname(process.argv[1]),'workspaces.js')).href);
  installContextPolicy(WorkspaceRegistry);
}
