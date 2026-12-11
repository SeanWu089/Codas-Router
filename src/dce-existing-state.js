import path from 'node:path';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createDcePrivateStorage} from './dce-private-storage.js';
import {createDceHttpClient} from './dce-http-client.js';
import {verifyDceJournalApproval} from './dce-journal-approval.js';
import {openDceRecoveryEnvelope} from './dce-recovery-envelope.js';
import {openDceObservationFloor} from './dce-observation-floor.js';
import {publishNewPrivateFile,isNodeId,isNetworkId} from './network-identity.js';

const refuse=()=>{throw Error('DCE_PROFILE_UNVERIFIED');};
const hash=v=>createHash('sha256').update(v).digest('hex');
export const existingStateFolder=folder=>typeof folder==='string'&&
  (folder==='CodasWindowsNetworkPreview'||/^CodasDceBeta\d{8}$/.test(folder));
function validPin(s){
  if(s?.version!==1||!existingStateFolder(s.folder)||!isNetworkId(s.networkId)||!isNetworkId(s.ownerId)||
     s.networkId===s.ownerId||!isNodeId(s.nodeId)||!/^[a-f0-9]{64}$/.test(s.ownerFingerprint??''))refuse();
  const u=new URL(s.endpoint);
  if(u.protocol!=='https:'||u.origin!==s.endpoint)refuse();
  return s;
}
// Explicit local operator selection, never implicit fallback. Reuse the
// original state in place, including the recovery key and observation floor.
export async function verifyExistingDceState({localAppData,folder,verifyPrivateDirectory,expected,fetchFn=fetch}={}){
  if(!path.isAbsolute(localAppData??'')||!existingStateFolder(folder))refuse();
  const directory=path.join(localAppData,folder,'network-v2');
  const verify=verifyPrivateDirectory(folder);
  const storage=createDcePrivateStorage({directory,verifyPrivateDirectory:verify});
  const read=async(name,max)=>{const file=path.join(directory,name);await storage.checkFile(file,max);return JSON.parse(await readFile(file,'utf8'));};
  const p=await read('dce-client.private.json',32768);
  if(p.version!==1||p.mode!=='local-router'||p.transport!=='shared-wss-v1'||p.localConsent!==true||
      p.endpoint!==p.publicIssuer||!['device.private.json','production-enrollment.private.json'].includes(p.enrollmentFile)||
      p.authToken!==undefined||p.privateKey!==undefined||typeof p.ownerPublicKey!=='string'||
      !Number.isInteger(p.port)||p.port<1024||p.port>65535)refuse();
  const pin=validPin({version:1,folder,networkId:p.networkId,ownerId:p.ownerId,nodeId:p.nodeId,
    endpoint:p.endpoint,ownerFingerprint:hash(Buffer.from(p.ownerPublicKey,'base64url'))});
  if(expected&&JSON.stringify(pin)!==JSON.stringify(validPin(expected)))refuse();
  const e=await read(p.enrollmentFile,4096);
  if(e.nodeId!==p.nodeId)refuse();
  const identity={networkId:p.networkId,ownerId:p.ownerId,nodeId:p.nodeId};
  const floor=await (await openDceObservationFloor({directory,identity,verifyPrivateDirectory:verify})).load();
  const c=createDceHttpClient({endpoint:p.endpoint,nodeId:p.nodeId,secret:e.authToken,fetchFn});
  const s=await c.request('status');
  if(!s||s.protocol!==2||s.pending||s.networkId!==p.networkId||s.ownerId!==p.ownerId||
      !Number.isSafeInteger(s.epoch)||s.epoch<floor.epoch||!Number.isSafeInteger(s.latest?.revision)||
      s.latest.revision<floor.revision||(s.latest.revision===floor.revision&&s.latest.digest!==floor.digest)||
      !Array.isArray(s.acknowledged))refuse();
  const packet=await c.request('fetch-revision');
  if(!verifyDceJournalApproval({packet,ownerPublicKey:p.ownerPublicKey,networkId:p.networkId,ownerId:p.ownerId})||
      packet.manifest.revision!==s.latest.revision||packet.manifest.digest!==s.latest.digest||
      !packet.manifest.eligible.includes(p.nodeId)||packet.manifest.revoked.includes(p.nodeId))refuse();
  openDceRecoveryEnvelope({envelope:packet.envelope,manifest:packet.manifest,nodeId:p.nodeId,localPrivateKey:e.privateKey});
  // Selection verifies identity and the owner-signed current revision only.
  // An existing eligible member may be behind: the supervisor must durably
  // accept and ACK before transport admission or execution. Never claim
  // acknowledgement here or mutate the witness from the selector.
  return {pin,directory,verify,profile:p,acknowledged:s.acknowledged.includes(p.nodeId)};
}
export const selectionFolder='CodasWindowsDceSelection';
export async function existingDceSelection({localAppData,verifyPrivateDirectory,folder,fetchFn=fetch}={}){
  if(!path.isAbsolute(localAppData??''))refuse();
  const directory=path.join(localAppData,selectionFolder,'network-v2');
  const verify=verifyPrivateDirectory(selectionFolder);
  const storage=createDcePrivateStorage({directory,verifyPrivateDirectory:verify});
  const file=path.join(directory,'selection.json');
  const load=async()=>{await storage.checkFile(file,4096);return validPin(JSON.parse(await readFile(file,'utf8')));};
  if(folder!==undefined){
    const result=await verifyExistingDceState({localAppData,folder,verifyPrivateDirectory,fetchFn});
    await verify(directory,{create:true});
    try{await publishNewPrivateFile(file,result.pin);}catch(e){if(e.code!=='EEXIST')throw e;}
    if(JSON.stringify(await load())!==JSON.stringify(result.pin))refuse();
    return result;
  }
  let pin;
  try{pin=await load();}catch(e){if(e.code==='ENOENT')throw Error('DCE_PROVISIONING_REQUIRED');throw e;}
  return verifyExistingDceState({localAppData,folder:pin.folder,verifyPrivateDirectory,expected:pin,fetchFn});
}
