import {classifyDceNode} from './dce-node-lifecycle.js';
import {dceLedgerManifest} from './dce-membership-ledger.js';
import {createHash,timingSafeEqual} from 'node:crypto';
import {validRoute,sameDceRoute} from './dce-wss-protocol.js';
import {dceTaskSubmission} from './dce-task-identity.js';

// Single-process lifecycle reference. No background loop, ingress or
// execution activation here. Host calls step on startup/reconnect/ticks;
// request admission must call authorizeRequest, not rely on the last role.
export function createDceNodeSupervisor({identity,client,replica,floor,localConsent=()=>false,runtimeReady=()=>false,clock=Date.now,renewWithinMs=12000}={}){
  if(client?.nodeId!==identity?.nodeId||!['request'].every(k=>typeof client?.[k]==='function')||!['load','accept'].every(k=>typeof replica?.[k]==='function')||typeof floor?.observe!=='function'||typeof localConsent!=='function'||typeof runtimeReady!=='function')throw Error('DCE supervisor adapters required');
  let claim=null,active=null,busy=false,closed=false;
  // Only the readable durable-floor implementation can independently
  // revalidate admission while the lifecycle is checking the same epoch.
  const concurrentRequestAdmission=typeof floor.load==='function';
  const blocked=reason=>({role:'recovering',reason,mayContend:false,mayServe:false});
  const request=(...args)=>client.request(...args);
  const ready=()=>localConsent()===true&&runtimeReady()===true;
  const readStatus=async()=>{const s=await request('status');if(!s)throw Error('Authority unavailable');await floor.observe(s);return s;};
  const coordinates=m=>({networkId:identity.networkId,ownerId:identity.ownerId,revision:m.revision,digest:m.digest});
  const matches=(s,c)=>c&&s.leaderNodeId===identity.nodeId&&s.epoch===c.epoch&&c.ownerId===identity.nodeId&&Number.isSafeInteger(c.expiresAt)&&c.expiresAt>clock();
  const claimShape=c=>c&&c.ownerId===identity.nodeId&&Number.isSafeInteger(c.epoch)&&Number.isSafeInteger(c.expiresAt)&&c.expiresAt>clock()&&typeof c.fencingToken==='string'&&c.fencingToken.length>=32;
  const canAdmit=()=>!closed&&!!active&&!!claim&&active.epoch===claim.epoch&&ready()&&claim.expiresAt>clock()&&(!busy||concurrentRequestAdmission);
  const matchesRoute=route=>!!active&&validRoute(route)&&sameDceRoute(route,{nodeId:identity.nodeId,epoch:active.epoch,revision:active.revision,digest:active.digest});
  const sameLease=(a,b)=>!!a&&!!b&&a.ownerId===b.ownerId&&a.epoch===b.epoch&&a.fencingToken===b.fencingToken;
  async function sync(s){const m=s.pending??s.latest;let ledger;
    try{ledger=await replica.load(m.revision,m.digest);}catch{const packet=await request('fetch-revision');if(!packet||packet.manifest?.revision!==m.revision||packet.manifest?.digest!==m.digest)throw Error('Revision changed during fetch');await replica.accept(packet);ledger=await replica.load(m.revision,m.digest);}
    const manifest=dceLedgerManifest(ledger);if(manifest.networkId!==identity.networkId||manifest.ownerId!==identity.ownerId||manifest.revision!==m.revision||manifest.digest!==m.digest)throw Error('Replica mismatch');
    return {ledger,coords:coordinates(m),eligible:manifest.eligible.includes(identity.nodeId)};
  }
  async function step(){
    if(closed||busy)return blocked('supervisor-unavailable');busy=true;
    let completed=false;
    try{
      if(!concurrentRequestAdmission||!canAdmit())active=null;
      let s=await readStatus();if(claim&&!matches(s,claim))claim=null;
      if(active&&(!claim||s.pending||s.epoch!==active.epoch||s.latest?.revision!==active.revision||s.latest?.digest!==active.digest))active=null;
      let data=await sync(s);
      if(!data.eligible||localConsent()!==true)return {role:'follower',reason:'not-core-eligible',mayContend:false,mayServe:false};
      // sync() has independently verified the exact local replica. An
      // already recorded ACK needs no additional network mutation. The
      // subsequent status read checks any change made by the ACK.
      const acknowledged=s.pending?.acknowledged??s.acknowledged;
      const alreadyAcknowledged=acknowledged?.includes(identity.nodeId)===true;
      if(!alreadyAcknowledged&&await request('ack',{...data.coords,durable:true})!==true)return blocked('ack-refused');
      // The stable Core has not mutated authority, and the next verify-state
      // atomically checks the exact revision, epoch, eligibility and live
      // fencing claim at the Witness. Avoid a redundant status round trip
      // (and disk/ACL floor read) for that path and a passive follower. Contention, pending
      // revisions, and fresh ACKs retain the existing status refresh.
      const following=s.leaderNodeId&&s.leaderNodeId!==identity.nodeId&&s.leaseExpiresAt>clock();
      if(!alreadyAcknowledged||s.pending||(!following&&!matches(s,claim)))s=await readStatus();
      // ACK attests the verified durable replica, not execution readiness.
      // WSS admission may require ACK, so waiting for WSS first deadlocks
      // startup. Keep every acquisition and request admission readiness gate.
      if(!ready())return {role:'follower',reason:'local-not-ready',mayContend:false,mayServe:false};
      if(s.pending){
        if(s.pending.revision!==data.coords.revision||s.pending.digest!==data.coords.digest)return blocked('revision-changed');
        if(!ready())return blocked('local-not-ready');
        if(matches(s,claim)){
          if(await request('commit-revision',{...data.coords,claim})!==true)return blocked('pending-commit-refused');
        }else if(s.leaderNodeId!==null&&s.leaseExpiresAt>clock())return blocked('mutation-pending');
        else{const acquired=await request('recover-revision',{...data.coords,observedEpoch:s.epoch});if(!claimShape(acquired))return blocked('recovery-contended');claim=acquired;}
        s=await readStatus();
      }
      if(s.latest.revision!==data.coords.revision||s.latest.digest!==data.coords.digest||s.pending)return blocked('revision-changed');
      let verified=matches(s,claim)&&await request('verify-state',{...data.coords,observedEpoch:s.epoch,claim})===true;
      let role=classifyDceNode({identity,ledger:data.ledger,status:s,observedEpoch:s.epoch,durableState:true,localConsent:ready(),runtimeReady:ready(),claimVerified:verified,now:clock()});
      if(role.mayContend){if(!ready())return blocked('local-not-ready');const acquired=await request('acquire',{...data.coords,observedEpoch:s.epoch});if(!claimShape(acquired))return blocked('lease-contended');claim=acquired;s=await readStatus();verified=matches(s,claim)&&await request('verify-state',{...data.coords,observedEpoch:s.epoch,claim})===true;role=classifyDceNode({identity,ledger:data.ledger,status:s,observedEpoch:s.epoch,durableState:true,localConsent:ready(),runtimeReady:ready(),claimVerified:verified,now:clock()});}
      if(role.mayServe&&claim.expiresAt-clock()<=renewWithinMs){const renewed=await request('renew',{claim});if(!claimShape(renewed)||renewed.epoch!==claim.epoch||renewed.fencingToken!==claim.fencingToken)return blocked('renewal-refused');claim=renewed;}
      if(role.mayServe&&ready()&&matches(s,claim)&&!closed){
        // Retain object identity only for the same verified coordinates.
        // A revision/epoch transition invalidates any outstanding proof.
        if(!active||active.epoch!==claim.epoch||active.revision!==data.coords.revision||active.digest!==data.coords.digest)active={...data.coords,epoch:claim.epoch,ledger:data.ledger};
        completed=true;return role;
      }
      return {...role,mayServe:false};
    }catch{return blocked('authority-or-state-unavailable');}finally{if(!completed)active=null;busy=false;}
  }
  async function authorizeRequest(expectedRoute){
    const snapshot=active,lease=claim;if(!canAdmit())return false;
    if(expectedRoute!==undefined&&!matchesRoute(expectedRoute))return false;
    const unchanged=()=>canAdmit()&&active===snapshot&&sameLease(claim,lease)&&lease.expiresAt>clock();
    try{
      // A live verify-state atomically checks the exact epoch, manifest,
      // eligibility, pending barrier and lease. Recheck the durable local
      // floor (including native storage permissions) before that proof;
      // do not add a redundant cloud status round trip on steady admission.
      // Adapters lacking a readable floor retain the original safety path.
      let exact=false;
      if(typeof floor.load==='function'){
        const local=await floor.load();
        exact=local?.networkId===identity.networkId&&local.ownerId===identity.ownerId&&local.nodeId===identity.nodeId&&local.epoch===snapshot.epoch&&local.revision===snapshot.revision&&local.digest===snapshot.digest;
      }else{
        const s=await readStatus();exact=!s.pending&&matches(s,lease)&&s.latest.revision===snapshot.revision&&s.latest.digest===snapshot.digest;
      }
      const ok=exact&&unchanged()&&await request('verify-state',{...coordinates(snapshot),observedEpoch:snapshot.epoch,claim:lease})===true;
      if(ok&&unchanged())return true;
    }catch{}
    // A delayed proof must not invalidate a newer successful recovery.
    if(active===snapshot)active=null;
    return false;
  }
  const currentRoute=()=>canAdmit()?{nodeId:identity.nodeId,epoch:active.epoch,revision:active.revision,digest:active.digest}:null;
  async function submitTask(task){
    const snapshot=active,lease=claim;
    try{
      if(!canAdmit()||task.networkId!==identity.networkId||task.coreNodeId!==identity.nodeId||task.targetNodeId===identity.nodeId||task.expiresAt<=clock()||!matchesRoute({nodeId:task.coreNodeId,epoch:task.epoch,revision:task.revision,digest:task.ledgerDigest}))return false;
      const submission=dceTaskSubmission(task),local=await floor.load();
      const unchanged=()=>canAdmit()&&active===snapshot&&sameLease(claim,lease)&&lease.expiresAt>clock();
      if(!local||local.networkId!==identity.networkId||local.ownerId!==identity.ownerId||local.nodeId!==identity.nodeId||local.epoch!==snapshot.epoch||local.revision!==snapshot.revision||local.digest!==snapshot.digest||!unchanged())return false;
      // task-submit atomically verifies the live claim and stores the exact
      // target/payload digest; no separate status or verify-state round trip.
      const result=await request('task-submit',{...coordinates(snapshot),observedEpoch:snapshot.epoch,claim:lease,submission});
      return unchanged()&&!!result&&Object.keys(submission).every(k=>result[k]===submission[k]);
    }catch{return false;}
  }
  return Object.freeze({step,authorizeRequest,concurrentRequestAdmission,canAdmit,matchesRoute,currentRoute,submitTask,async authorizeMember(token){
    const snapshot=active;if(!snapshot||await authorizeRequest()!==true||active!==snapshot)return {mode:'unavailable'};
    if(typeof token!=='string'||!token||token.length>1024)return {mode:'denied'};
    const hash=createHash('sha256').update(token).digest('base64url');
    const node=snapshot.ledger.nodes.find(n=>!n.revoked&&timingSafeEqual(Buffer.from(n.credentialHash),Buffer.from(hash)));
    if(!node)return {mode:'denied'};
    return {mode:'member',networkId:snapshot.networkId,ownerId:snapshot.ownerId,deviceId:node.nodeId,coreNodeId:identity.nodeId,coreEpoch:snapshot.epoch,revision:snapshot.revision,digest:snapshot.digest,executionEnabled:false};
  },stop(){closed=true;active=null;claim=null;}});
}
