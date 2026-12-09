import { createInterface } from 'node:readline';
import path from 'node:path';
import os from 'node:os';
import { validateOrigin } from './desktop-policy.mjs';
import { createWindowsPrivateDirectoryAdapter } from './network-state-acl.mjs';
import { OnboardingController } from './network-router/src/onboarding-controller.js';
import { startDceDesktopCandidate } from './network-router/src/dce-desktop-candidate.js';

const send = value => process.stdout.write(JSON.stringify(value)+'\n');
if (process.platform !== 'win32' || !process.env.LOCALAPPDATA || !process.env.SystemRoot) {
  send({type:'fatal',code:'WINDOWS_REQUIRED'});
  process.exit(1);
}
const base = path.resolve(process.env.LOCALAPPDATA,'CodasWindowsNetworkPreview');
const stateDir = path.join(base,'network-v2');
const privateDirectory = createWindowsPrivateDirectoryAdapter({appFolder:"CodasWindowsNetworkPreview"});
const candidateDirectory = createWindowsPrivateDirectoryAdapter({appFolder:"CodasWindowsNetworkPreview",batchRead:true});
// A provisioned private DCE profile switches this isolated preview worker
// to autonomous candidate mode; it never runs the legacy Core concurrently.
const candidateStart=startDceDesktopCandidate({directory:stateDir,verifyPrivateDirectory:candidateDirectory}).then(candidate=>({candidate}),()=>({failed:true}));
const controller = new OnboardingController({
  stateDir,legacyDir:path.join(base,'state-v3'),platform:'win32',label:os.hostname(),
  privateDirectory
});
const codes = {create:'CREATE_FAILED',join:'JOIN_FAILED',startCore:'CORE_START_FAILED',
  stopCore:'CORE_STOP_FAILED',verifyIngress:'INGRESS_UNVERIFIED',clearIngress:'INGRESS_CLEAR_FAILED',invite:'INVITATION_FAILED',cancelInvitations:'INVITATION_CANCEL_FAILED',probeTransport:'TRANSPORT_UNVERIFIED',grantDirectory:'DIRECTORY_GRANT_FAILED',revokeDirectory:'DIRECTORY_REVOKE_FAILED',listMemberDirectory:'DIRECTORY_LIST_FAILED',startPresence:'PRESENCE_START_FAILED',stopPresence:'PRESENCE_STOP_FAILED',checkMember:'MEMBERSHIP_UNVERIFIED',status:'STATE_UNVERIFIED',liveStatus:'STATE_UNVERIFIED'};
const input = createInterface({input:process.stdin,crlfDelay:Infinity});
let closing=false, busy=false;
input.on('line',async line=>{
  if(closing || line.length>8192)return;
  let request;
  try {request=JSON.parse(line);} catch{return;}
  if(!Number.isSafeInteger(request?.id) || !Object.hasOwn(codes,request.type))return;
  if(busy){send({id:request.id,ok:false,code:'ACTION_IN_PROGRESS'});return;}
  busy=true;
  try {
    const {candidate,failed}=await candidateStart;
    if(failed)throw Error('DCE_PROFILE_UNVERIFIED');
    if(candidate){
      if(!['status','liveStatus'].includes(request.type))throw Error('DCE_PREVIEW_READ_ONLY');
      if(!closing)send({id:request.id,ok:true,result:candidate.status()});
      return;
    }
    if(request.type==='join') request.origin=validateOrigin(request.origin);
    const result=await controller.dispatch(request);
    if(!closing)send({id:request.id,ok:true,result});
  } catch {
    if(!closing)send({id:request.id,ok:false,code:codes[request.type]});
  } finally{busy=false;}
});
async function close(){
  if(closing)return;
  closing=true;
  try {const {candidate}=await candidateStart;await candidate?.stop();await controller.close();process.exit(0);}
  catch {process.exit(1);}
}
input.once('close',()=>void close());
process.once('SIGTERM',()=>void close());
process.once('SIGINT',()=>void close());
