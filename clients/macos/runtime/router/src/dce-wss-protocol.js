// Bounded, single-response ingress protocol. No streaming or mutation replay.
// This module does not grant membership or mint OAuth credentials.
import {isNodeId} from './network-identity.js';
// Requests remain capped at 64 KiB. DevSpace's legitimate open_workspace
// response can contain >64 KiB of instructions and skills metadata.
export const WSS_MAX_BODY=64*1024,WSS_MAX_RESPONSE_BODY=256*1024,WSS_MAX_FRAME=384*1024,WSS_TIMEOUT_MS=25000;
const requestHeaders=new Set(['authorization','content-type','accept','mcp-protocol-version','mcp-session-id','mcp-method','mcp-name']);
const responseHeaders=new Set(['content-type','mcp-session-id','mcp-protocol-version','www-authenticate','retry-after']);
const uuid=/^[0-9a-f-]{36}$/;
export const sameDceRoute=(a,b)=>!!a&&!!b&&['nodeId','epoch','revision','digest'].every(k=>a[k]===b[k]);
export const validRoute=r=>isNodeId(r?.nodeId)&&Number.isSafeInteger(r.epoch)&&r.epoch>0&&Number.isSafeInteger(r.revision)&&r.revision>0&&/^[A-Za-z0-9_-]{43}$/.test(r.digest??'');
export function safeHeaders(source,direction){
  const allowed=direction==='request'?requestHeaders:responseHeaders,out={};let size=0;
  for(const [name,value] of new Headers(source)){if(!allowed.has(name))continue;size+=name.length+value.length;if(size>12000||value.length>8192)throw Error('headers too large');out[name]=value;}
  return out;
}
export async function readWssBody(message,limit=WSS_MAX_BODY){
  if(![WSS_MAX_BODY,WSS_MAX_RESPONSE_BODY].includes(limit))throw Error('invalid body limit');
  const reader=message.body?.getReader();if(!reader)return '';
  let length=0;const chunks=[];
  try{for(;;){const {value,done}=await reader.read();if(done)break;length+=value.byteLength;if(length>limit)throw Object.assign(Error('body too large'),{code:'wss_body_limit'});chunks.push(value);}return Buffer.concat(chunks).toString('base64');}
  finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
export function decodeWssBody(value,limit=WSS_MAX_BODY){
  if(![WSS_MAX_BODY,WSS_MAX_RESPONSE_BODY].includes(limit))throw Error('invalid body limit');
  if(typeof value!=='string'||value.length>Math.ceil(limit/3)*4||!/^[A-Za-z0-9+/]*={0,2}$/.test(value))throw Error('invalid body');
  const b=Buffer.from(value,'base64');if(b.length>limit||b.toString('base64')!==value)throw Error('invalid body');return b;
}
export const validMessageId=id=>typeof id==='string'&&uuid.test(id);
export function encodeWssMessage(value){const s=JSON.stringify(value);if(Buffer.byteLength(s)>WSS_MAX_FRAME)throw Error('frame too large');return s;}
export function parseWssMessage(s){if(typeof s!=='string'||Buffer.byteLength(s)>WSS_MAX_FRAME)throw Error('invalid frame');const v=JSON.parse(s);if(!v||typeof v!=='object'||Array.isArray(v))throw Error('invalid message');return v;}
export const unavailable=()=>Response.json({error:'core_authority_unavailable'},{status:503,headers:{'cache-control':'no-store'}});
export const unknownOutcome=()=>Response.json({error:'upstream_outcome_unknown',message:'The request may have executed. Check its result before submitting another request.'},{status:502,headers:{'cache-control':'no-store'}});
export function responseFromWss(value){
  if(!Number.isInteger(value?.status)||value.status<200||value.status>599||value.status>=300&&value.status<400)throw Error('invalid upstream status');
  const body=decodeWssBody(value.body,WSS_MAX_RESPONSE_BODY);const headers={...safeHeaders(value.headers,'response'),'cache-control':'no-store'};
  if([204,205,304].includes(value.status)&&body.length)throw Error('unexpected response body');
  return new Response([204,205,304].includes(value.status)?null:body,{status:value.status,headers});
}
