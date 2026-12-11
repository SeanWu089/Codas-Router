// Explicit operator import. Never enroll, stop or restart services, or
// replace the existing network identity, owner pin or observation floor.
import path from 'node:path';
import {lstat,readFile} from 'node:fs/promises';
import {createWindowsPrivateDirectoryAdapter} from './network-state-acl.mjs';
import {existingDceSelection} from './network-router/src/dce-existing-state.js';
import {verifyWorkspaceGrant} from './network-router/src/dce-workspace-grant.js';
import {createDcePrivateStorage} from './network-router/src/dce-private-storage.js';
import {publishNewPrivateFile} from './network-router/src/network-identity.js';
import {AgentConfigStore} from './core/src/agent-config.js';
try{
  if(process.platform!=='win32'||process.argv.length!==3||!process.env.LOCALAPPDATA)throw Error('Explicit local operator import required');
  const input=path.resolve(process.argv[2]),s=await lstat(input);
  if(!s.isFile()||s.isSymbolicLink()||s.size>32768)throw Error('Invalid grant input');
  const grant=JSON.parse(await readFile(input,'utf8'));
  const verifyPrivateDirectory=appFolder=>createWindowsPrivateDirectoryAdapter({appFolder,isolatedBeta:true,batchRead:true});
  const selected=await existingDceSelection({localAppData:process.env.LOCALAPPDATA,verifyPrivateDirectory});
  const config=await new AgentConfigStore(path.join(process.env.LOCALAPPDATA,'CodasWindowsAgent','state-v3','agent.json')).load();
  await verifyWorkspaceGrant({grant,identity:selected.pin,issuer:selected.pin.endpoint,ownerPublicKey:selected.profile.ownerPublicKey,localRoots:config.device.roots});
  const file=path.join(selected.directory,'dce-workspace-grant.json');
  const storage=createDcePrivateStorage({directory:selected.directory,verifyPrivateDirectory:selected.verify});
  await storage.check();
  try{await publishNewPrivateFile(file,grant);}catch(error){if(error.code!=='EEXIST')throw error;}
  await storage.checkFile(file,32768);
  if(JSON.stringify(JSON.parse(await readFile(file,'utf8')))!==JSON.stringify(grant))throw Error('Existing grant differs; refusing overwrite');
  await storage.flush();
  console.log('Owner-signed workspace grant imported. A fresh local access session is required. Existing services unchanged.');
}catch{console.error('Workspace grant import refused; existing identity and permissions unchanged.');process.exitCode=1;}
