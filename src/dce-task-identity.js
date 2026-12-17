import {createHash,randomBytes} from 'node:crypto';
import {isNetworkId,isNodeId} from './network-identity.js';
import {WSS_MAX_BODY,WSS_TIMEOUT_MS} from './dce-wss-protocol.js';

export const DCE_RECENT_TASK_LIMIT=2048,DCE_TASK_RETENTION_MS=15*60_000;
// Time-bounded UUIDv7 IDs permit safe retirement without allowing an old ID
// to acquire a new expiry. Legacy UUIDv4 task identities remain unchanged.
export function newDceRemoteTaskId(now=Date.now()){
  if(!Number.isSafeInteger(now)||now<0||now>0xffffffffffff)throw Error('Invalid task clock');
  const b=randomBytes(16);b.writeUIntBE(now,0,6);b[6]=(b[6]&15)|0x70;b[8]=(b[8]&63)|0x80;
  const h=b.toString('hex');return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}
export function dceRemoteTaskIssuedAt(id){return typeof id==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)?Number.parseInt(id.slice(0,8)+id.slice(9,13),16):null;}
export function validDceRemoteTaskTime(task,now){const issued=dceRemoteTaskIssuedAt(task?.id);return issued!==null&&Number.isSafeInteger(task.expiresAt)&&task.expiresAt>issued&&task.expiresAt<=issued+WSS_TIMEOUT_MS&&(now===undefined||issued<=now+5000&&task.expiresAt>now);}

export function dcePublicGrantHash(token){
  if(typeof token!=='string'||!token||token.length>8192||/\s/.test(token))throw Error('Invalid public grant');
  return createHash('sha256').update(token).digest('hex');
}

export function dceTaskSubmission(t){
  if(!isNetworkId(t?.networkId)||!isNodeId(t.targetNodeId)||!Number.isSafeInteger(t.expiresAt)||! /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(t.id??'')||typeof t.payload!=='string'||Buffer.byteLength(t.payload)>(t.publicGrantHash!==undefined?WSS_MAX_BODY:16384))throw Error('Invalid task envelope');
  const fields=[t.networkId,t.targetNodeId,t.id,t.expiresAt,t.payload];
  if(t.publicGrantHash!==undefined){if(!/^[a-f0-9]{64}$/.test(t.publicGrantHash)||!validDceRemoteTaskTime(t))throw Error('Invalid grant binding or task lifetime');fields.push('public-grant-v1',t.publicGrantHash);}
  return {id:t.id,networkId:t.networkId,targetNodeId:t.targetNodeId,expiresAt:t.expiresAt,digest:createHash('sha256').update(JSON.stringify(fields)).digest('hex')};
}
