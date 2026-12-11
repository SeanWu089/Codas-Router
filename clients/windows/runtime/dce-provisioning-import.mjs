// Explicit local-owner import; no live requests, enrollment, secret export,
// service start or ACL repair. The pinned fingerprint must come independently.
import path from 'node:path';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {createWindowsPrivateDirectoryAdapter} from './network-state-acl.mjs';
import {AgentConfigStore} from './core/src/agent-config.js';
import {stageProductionProvisioning} from './network-router/src/dce-production-profile.js';

async function readInput(file,max){
  if(typeof file!=='string'||!path.isAbsolute(file))throw Error('Absolute local input required');
  const st=await lstat(file);
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>max||await realpath(file)!==file)throw Error('Invalid provisioning input');
  return JSON.parse(await readFile(file,'utf8'));
}
async function main(){
  const [trustPath,bundlePath,fingerprint]=process.argv.slice(2);
  if(process.platform!=='win32'||process.argv.length!==5||!process.env.LOCALAPPDATA)throw Error('Local Windows owner import required');
  const directory=path.join(process.env.LOCALAPPDATA,'CodasWindowsNetworkPreview','network-v2');
  const verifyPrivateDirectory=createWindowsPrivateDirectoryAdapter({appFolder:'CodasWindowsNetworkPreview',batchRead:true});
  const config=await new AgentConfigStore(path.join(process.env.LOCALAPPDATA,'CodasWindowsAgent','state-v3','agent.json')).load();
  const trust=await readInput(trustPath,32768),bundle=await readInput(bundlePath,400000);
  await stageProductionProvisioning({directory,verifyPrivateDirectory,trust,bundle,
    expectedOwnerFingerprint:fingerprint,legacyDevice:config.device});
  console.log('DCE provisioning staged; explicitly enable access in Codas to activate.');
}
try{await main();}catch{console.error('DCE provisioning import refused. Existing device configuration was not replaced.');process.exitCode=1;}
