import {dceTaskSubmission,openDceTaskReceipts} from './dce-task-receipts.js';
import {isNetworkId,isNodeId} from './network-identity.js';
import {parseWorkspaceLiteCall} from './dce-workspace-tools.js';
import {dcePublicGrantHash} from './dce-task-identity.js';

// Target-local execution composition. Transport must supply independently
// authenticated peer identity; this module does not expose a remote endpoint.
// The target does not need to be Core. Its own authenticated Witness client
// attests the exact immutable submission and claims the single durable start.
export async function openDceTargetExecutor({identity,directory,verifyPrivateDirectory,guardScope,initialize=false,client,floor,policy,localConsent,prepareLocal,authorizePublic,clock=Date.now}={}){
  if(!isNetworkId(identity?.networkId)||!isNetworkId(identity?.ownerId)||!isNodeId(identity?.nodeId)||client?.nodeId!==identity.nodeId||typeof client.request!=='function'||typeof floor?.observe!=='function'||typeof policy?.authorize!=='function'||typeof policy?.observe!=='function'||typeof localConsent!=='function'||typeof prepareLocal!=='function')throw Error('Explicit target execution adapters required');
  const pin=Object.freeze({...identity});
  let inFlight=null,closed=false,closing,sessionActive=()=>true,publicToken;
  function parse(task){
    if(task?.networkId!==pin.networkId||task.targetNodeId!==pin.nodeId||!isNodeId(task.coreNodeId)||!Number.isSafeInteger(task.epoch)||task.epoch<1||!Number.isSafeInteger(task.revision)||task.revision<1||! /^[A-Za-z0-9_-]{43}$/.test(task.ledgerDigest??''))throw Error('Invalid target coordinates');
    const submission=dceTaskSubmission(task),payload=JSON.parse(task.payload),call=parseWorkspaceLiteCall(payload);
    if(!call||call.name==='open_workspace'&&call.args.device_id!==undefined&&call.args.device_id!==pin.nodeId)throw Error('Invalid target tool');
    return {submission,payload,coordinates:{networkId:pin.networkId,ownerId:pin.ownerId,revision:task.revision,digest:task.ledgerDigest,observedEpoch:task.epoch,coreNodeId:task.coreNodeId,submission}};
  }
  const ready=()=>!closed&&localConsent()===true&&sessionActive()===true;
  function exact(s,t){return s?.protocol===2&&s.networkId===pin.networkId&&s.ownerId===pin.ownerId&&!s.pending&&s.epoch===t.epoch&&s.leaderNodeId===t.coreNodeId&&s.leaseExpiresAt>clock()&&s.latest?.revision===t.revision&&s.latest?.digest===t.ledgerDigest;}
  async function authorizeAuthority(task){
    try{
      if(!ready()||task.expiresAt<=clock())return false;
      const {submission,coordinates}=parse(task);
      // Refresh durable observation on first use of a revision/epoch. An
      // atomic target attest still checks live membership, lease and exact
      // submission on every admission, even when the local floor matches.
      const local=typeof floor.load==='function'?await floor.load():null;
      if(local?.networkId!==pin.networkId||local.ownerId!==pin.ownerId||local.nodeId!==pin.nodeId||local.epoch!==task.epoch||local.revision!==task.revision||local.digest!==task.ledgerDigest){
        const s=await client.request('status');if(!exact(s,task))return false;await floor.observe(s);
      }
      const attested=await client.request('task-attest',coordinates);
      return ready()&&task.expiresAt>clock()&&!!attested&&Object.keys(submission).every(k=>attested[k]===submission[k]);
    }catch{return false;}
  }
  async function livePublic(task){
    if(!authorizePublic)return task.publicGrantHash===undefined&&publicToken===undefined;
    try{return dcePublicGrantHash(publicToken)===task.publicGrantHash&&await authorizePublic(publicToken)===true&&ready();}catch{return false;}
  }
  async function authorize(task){
    try{if(!ready())return false;const checks=await Promise.all([policy.authorize(parse(task).payload),livePublic(task),authorizeAuthority(task)]);return ready()&&checks.every(v=>v===true);}catch{return false;}
  }
  async function claimStart(task){
    try{const {coordinates}=parse(task);return ready()&&task.expiresAt>clock()&&await client.request('task-start',coordinates)===true&&ready();}catch{return false;}
  }
  const receipts=await openDceTaskReceipts({identity:pin,directory,verifyPrivateDirectory,guardScope,initialize,authorize,claimStart,retireBoundTasks:typeof authorizePublic==='function',clock});
  async function run(input,peer){
    let task,reservation;
    try{
      task=Object.freeze({...input});const {payload}=parse(task);
      if(!ready()||peer?.networkId!==pin.networkId||peer.nodeId!==task.coreNodeId||peer.epoch!==task.epoch||task.expiresAt<=clock())return {state:'denied'};
      // Acquire local backend access before the final target proof. The
      // prepared function must dispatch to the already-authorized local
      // backend only, with no additional asynchronous admission work.
      if(!(await Promise.all([policy.authorize(payload),livePublic(task)])).every(v=>v===true)||!ready())return {state:'denied'};
      const local=await prepareLocal(payload);if(typeof local!=='function'||!ready())return {state:'denied'};
      reservation=await receipts.reserve(task);
      if(reservation.state!=='reserved'){
        if(reservation.state==='completed'&&!await authorize(task))return {state:'denied'};
        return reservation;
      }
      if(!ready())return {state:'uncertain'};
      // Receipt reserve has atomically claimed the start and rechecked
      // live authority immediately before this synchronous dispatch edge.
      const result=await local();
      if(result?.jsonrpc!=='2.0'||result.id!==payload.id||(!Object.hasOwn(result,'result')&&!Object.hasOwn(result,'error')))return {state:'uncertain'};
      await policy.observe(payload,result);
      const completed=await receipts.complete(task,reservation.reservation,JSON.stringify(result));
      return (await Promise.all([livePublic(task),authorizeAuthority(task)])).every(v=>v===true)&&ready()?completed:{state:'uncertain'};
    }catch{return {state:'uncertain'};}finally{if(task&&reservation?.state==='reserved')await receipts.abandon(task,reservation.reservation).catch(()=>{});}
  }
  return Object.freeze({execute(input,peer,active=()=>true,token){
    if(closed||inFlight||typeof active!=='function')return Promise.resolve({state:'unavailable'});
    sessionActive=active;publicToken=token;
    const work=run(input,peer).finally(()=>{if(inFlight===work){inFlight=null;sessionActive=()=>true;publicToken=undefined;}});inFlight=work;return work;
  },close(){if(closing)return closing;closed=true;closing=(async()=>{await inFlight;await receipts.close();})();return closing;}});
}
