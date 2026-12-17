import {selectDceCore} from './dce-mcp-ingress.js';

// Presence is a display projection, not election or execution authority.
// The response follows the existing shared network-view protocol.
export function readDceMemberPresence({state,actor,now=Date.now(),observe}={}){
  const e=state?.election,m=e?.manifest;
  if(e?.protocol!==2||!Array.isArray(m?.members)||m.members.length>500||
      !Array.isArray(m.eligible)||!Array.isArray(m.revoked)||!Array.isArray(e.acknowledged)||
      !m.members.includes(actor)||m.revoked.includes(actor)||
      !Number.isSafeInteger(e.authority?.epoch)||!Number.isSafeInteger(now)||typeof observe!=='function')return null;
  const devices=m.members.filter(id=>!m.revoked.includes(id)).map(id=>{
    let presence='unknown';
    if(!e.pending&&m.eligible.includes(id)&&e.acknowledged.includes(id)){
      try{
        const v=observe(id);
        if(v?.socketCount===0)presence='offline';
        else if(v?.socketCount===1&&v.admitted===true&&Number.isSafeInteger(v.lastPing)&&
            v.lastPing<=now&&now-v.lastPing<=45000)presence='online';
      }catch{/* Missing reliable evidence is unknown. */}
    }
    return {id,name:id===actor?'This device':'Device · '+id.slice(-8),platform:'unknown',formFactor:'unknown',eligible:m.eligible.includes(id),presence:id===actor?'online':presence};
  });
  const coreId=selectDceCore({state,networkId:m.networkId,ownerId:m.ownerId,now})?.nodeId??null;
  return {version:1,networkId:m.networkId,ownerId:m.ownerId,localId:actor,coreId,
    revision:m.revision,digest:m.digest,epoch:e.authority.epoch,pending:Boolean(e.pending),devices};
}

// Display only. The local Core can verify its current revision while a
// negotiated snapshot is in flight. Never retain this read across requests.
export async function readDceViewInputs({snapshot,route,identity,replica,client,clock=Date.now}) {
  const current = snapshot !== undefined && route?.nodeId === identity.nodeId ? route : null;
  const [view,local] = await Promise.all([
    snapshot,
    current ? replica.load(current.revision,current.digest).catch(()=>null) : null
  ]);
  const state = snapshot === undefined ? await client.request('status') : view?.state;
  if (!state?.latest || state.networkId !== identity.networkId || state.ownerId !== identity.ownerId ||
      !Number.isSafeInteger(state.epoch)) return null;
  const matches = current && !state.pending && state.leaseExpiresAt > clock() &&
    state.leaderNodeId === current.nodeId && state.epoch === current.epoch &&
    state.latest.revision === current.revision && state.latest.digest === current.digest;
  const ledger = matches ? local : await replica.load(state.latest.revision,state.latest.digest);
  if (!ledger) return null;
  const presence = snapshot === undefined
    ? await client.request('network-view').catch(()=>null) : view.presence;
  return {state,ledger,presence};
}

// Use the verified local ledger for names, identity and roles. Presence may
// be absent (an older authority) or stale, without changing those facts.
export function projectDceNetworkView({state,ledger,nodeId,presence:p,now=Date.now()}={}){
  const nodes=ledger?.nodes?.filter(n=>!n.revoked);
  if(!nodes?.some(n=>n.nodeId===nodeId)||state?.networkId!==ledger.networkId||
      state.ownerId!==ledger.ownerId||state.latest?.revision!==ledger.revision||!Number.isSafeInteger(state.epoch))return null;
  const leader=!state.pending&&state.leaseExpiresAt>now&&nodes.some(n=>n.nodeId===state.leaderNodeId&&n.coreAllowed)?state.leaderNodeId:null;
  const valid=p?.version===1&&p.networkId===state.networkId&&p.ownerId===state.ownerId&&p.localId===nodeId&&
    p.coreId===leader&&p.pending===Boolean(state.pending)&&p.revision===state.latest.revision&&p.digest===state.latest.digest&&p.epoch===state.epoch&&
    Array.isArray(p.devices)&&p.devices.length===nodes.length&&new Set(p.devices.map(d=>d?.id)).size===nodes.length&&
    p.devices.every(d=>d&&nodes.some(n=>n.nodeId===d.id)&&['online','offline','unknown'].includes(d.presence));
  const presence=new Map(valid?p.devices.map(d=>[d.id,d.presence]):[]);
  return {version:1,localId:nodeId,coreId:leader,epoch:state.epoch,pending:Boolean(state.pending),devices:nodes.map(n=>({
    id:n.nodeId,name:n.label,platform:n.platform,
    formFactor:n.platform==='darwin'?'laptop':n.platform==='android'||n.platform==='ios'?'phone':'desktop',
    presence:n.nodeId===nodeId?'online':state.pending?'unknown':presence.get(n.nodeId)??'unknown',eligible:n.coreAllowed===true
  }))};
}
