// Explicit candidate entrypoint. Do not install over the production runner
// until the owner-signed network and independent ingress are verified.
import os from 'node:os';
import path from 'node:path';
import {readFile} from 'node:fs/promises';
import {loadConfig} from '../../src/config.js';
import {createDcePrivateStorage} from '../../src/dce-private-storage.js';
import {startDceDesktopCandidate} from '../../src/dce-desktop-candidate.js';

const directory=process.argv[2];
if(process.platform!=='darwin'||!path.isAbsolute(directory??'')||process.argv.length!==3)throw Error('Explicit Mac candidate directory required');
const config=loadConfig();
if(config.listenHost!=='127.0.0.1'||config.backendHost!=='127.0.0.1'||!config.localRoots.length)throw Error('Verified local backend scope required');
const file=path.join(directory,'dce-client.private.json');
await createDcePrivateStorage({directory}).checkFile(file,32768);
const profile=JSON.parse(await readFile(file,'utf8'));
// Same port as the stable Router: a legacy listener cannot coexist with
// this contender. The DCE service reserves its listener before election.
if(profile.mode!=='local-router'||profile.port!==config.listenPort)throw Error('Explicit local Router profile and matching listener required');
let running=true,candidate;
const checkBackend=async()=>{
  if(!running||JSON.stringify(loadConfig().localRoots)!==JSON.stringify(config.localRoots))return false;
  const response=await fetch('http://127.0.0.1:'+config.backendPort+'/healthz',{redirect:'error',signal:AbortSignal.timeout(2000)});
  if(!response.ok)return false;
  const value=await response.json();return running&&value.ok===true&&value.name==='devspace';
};
const stop=async()=>{running=false;await candidate?.stop();};
process.once('SIGTERM',()=>void stop());process.once('SIGINT',()=>void stop());
candidate=await startDceDesktopCandidate({directory,localRouter:{label:config.localDeviceLabel||os.hostname(),roots:config.localRoots,backendPort:config.backendPort,hasConsent:()=>running,checkBackend}});
if(!running){await candidate?.stop();}else if(!candidate)throw Error('Candidate profile missing');
