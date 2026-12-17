import {createHash,createPublicKey,verify,randomUUID} from 'node:crypto';
import path from 'node:path';
import {isNetworkId,isNodeId} from './network-identity.js';
import {DCE_WORKSPACE_PROFILE} from './dce-workspace-tools.js';
import {workspaceGrantSigningBytes} from './dce-workspace-grant.js';

// Shared owner workflow. Native UI / credential custody are injected, never
// discovered here. All operations use an existing pinned owner identity.
// No network bootstrap, election, key export, or implicit approval.
export const OWNER_AUTH_VERSION=2;
export const MAX_GRANT_MS=30*86400000;
// Reserved signed V2 value: no scheduled expiry (until explicit revocation).
// Retain a numeric wire field for existing runtime/status consumers; this
// value is not a general extension of the finite-grant or V1 time limit.
export const OWNER_GRANT_UNTIL_REVOKED=253402300799999;
export const ownerGrantUntilRevoked=expiresAt=>expiresAt===OWNER_GRANT_UNTIL_REVOKED;
const MAX_REQUEST_MS=15*60000;
const exact=(o,fields)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===fields.length&&fields.every(k=>Object.hasOwn(o,k));
const fail=(code='DCE_OWNER_AUTH_REFUSED')=>{throw Error(code);};
const digest=b=>createHash('sha256').update(b).digest('hex');
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const isoOrigin=v=>{try{const u=new URL(v);return u.protocol==='https:'&&u.origin===v;}catch{return false;}};
const platforms=['darwin','win32','android'];
const operations=['approve','renew','replace','revoke'];
const reqFields=['version','requestId','networkId','ownerId','nodeId','issuer','platform','profile','roots','createdAt','expiresAt'];
const decisionFields=['version','request','operation','sequence','previousDigest','issuedAt','expiresAt','roots'];
const sigFields=['decision','signature'];
const time=v=>Number.isSafeInteger(v)&&v>0;
function validRoots(roots,platform,allowEmpty=false){
  if(!Array.isArray(roots)||roots.length>16||(!allowEmpty&&!roots.length)||new Set(roots).size!==roots.length)return false;
  const p=platform==='win32'?path.win32:path.posix;
  return roots.every(r=>typeof r==='string'&&r.length<=2048&&!r.includes('\0')&&p.isAbsolute(r)&&
    (platform!=='win32'||/^[A-Za-z]:[\\/]/.test(r))&&
    !r.split(/[\\/]/).some(x=>x==='..'||x==='.')&&p.normalize(r)===r);
}
function validateRequest(r){
  if(!exact(r,reqFields)||r.version!==OWNER_AUTH_VERSION||!uuid(r.requestId)||!isNetworkId(r.networkId)||
    !isNetworkId(r.ownerId)||r.networkId===r.ownerId||!isNodeId(r.nodeId)||!isoOrigin(r.issuer)||
    !platforms.includes(r.platform)||r.profile!==DCE_WORKSPACE_PROFILE||!validRoots(r.roots,r.platform)||
    !time(r.createdAt)||!time(r.expiresAt)||r.expiresAt<=r.createdAt||r.expiresAt-r.createdAt>MAX_REQUEST_MS)fail();
  return r;
}
const tuple=r=>[r.version,r.requestId,r.networkId,r.ownerId,r.nodeId,r.issuer,r.platform,r.profile,r.roots,r.createdAt,r.expiresAt];
export const ownerRequestBytes=r=>Buffer.from(JSON.stringify(['codas-dce-owner-request-v2',tuple(validateRequest(r))]));
const sameTarget=(a,b)=>a.networkId===b.networkId&&a.ownerId===b.ownerId&&a.nodeId===b.nodeId&&a.issuer===b.issuer&&a.platform===b.platform&&a.profile===b.profile;
const copy=v=>JSON.parse(JSON.stringify(v));
const subset=(a,b)=>a.every(r=>b.includes(r));
function decisionBytes(d){
  if(!exact(d,decisionFields)||d.version!==OWNER_AUTH_VERSION||!operations.includes(d.operation)||
    !Number.isSafeInteger(d.sequence)||d.sequence<1||(d.sequence===1?d.previousDigest!==null:!/^[a-f0-9]{64}$/.test(d.previousDigest??''))||
    !time(d.issuedAt)||!time(d.expiresAt)||!validRoots(d.roots,validateRequest(d.request).platform,d.operation==='revoke')||
    d.issuedAt<d.request.createdAt||(d.operation!=='revoke'&&d.issuedAt>=d.request.expiresAt)||
    !subset(d.roots,d.request.roots)||(d.operation==='revoke'?(d.roots.length!==0||d.expiresAt!==d.issuedAt):
    (d.expiresAt<=d.issuedAt||(!ownerGrantUntilRevoked(d.expiresAt)&&d.expiresAt-d.issuedAt>MAX_GRANT_MS))))fail();
  return Buffer.from(JSON.stringify(['codas-dce-owner-decision-v2',d.version,tuple(d.request),d.operation,d.sequence,d.previousDigest,d.issuedAt,d.expiresAt,d.roots]));
}
function publicKey(pin){
  const k=createPublicKey({key:Buffer.from(pin,'base64url'),type:'spki',format:'der'});
  if(k.asymmetricKeyType!=='ed25519')fail('DCE_OWNER_SIGNER_MISMATCH');
  return k;
}
export function verifyOwnerDecision(packet,ownerPublicKey){
  if(!exact(packet,sigFields)||typeof packet.signature!=='string'||!/^[A-Za-z0-9_-]{86}$/.test(packet.signature))fail();
  const bytes=decisionBytes(packet.decision);
  if(!verify(null,bytes,publicKey(ownerPublicKey),Buffer.from(packet.signature,'base64url')))fail('DCE_OWNER_SIGNATURE_INVALID');
  return copy(packet.decision);
}
export function ownerDecisionDigest(packet,ownerPublicKey){
  verifyOwnerDecision(packet,ownerPublicKey);
  return digest(Buffer.concat([decisionBytes(packet.decision),Buffer.from(packet.signature,'base64url')]));
}
export function createOwnerRequest({identity,issuer,platform,roots,clock=Date.now}={}){
  const createdAt=clock();
  return copy(validateRequest({version:OWNER_AUTH_VERSION,requestId:randomUUID(),networkId:identity?.networkId,ownerId:identity?.ownerId,nodeId:identity?.nodeId,issuer,platform,profile:DCE_WORKSPACE_PROFILE,roots,createdAt,expiresAt:createdAt+MAX_REQUEST_MS}));
}
// A fresh, complete root selection never inherits any omitted roots.
// Renewal remains deliberately restricted to the existing scope.
export function reviewedRootOperation(previous,roots){
  const prior=previous?.decision;
  if(!prior||prior.operation==='revoke')return 'approve';
  return subset(roots,prior.roots)?'renew':'replace';
}
function assertTransition(previous,next,ownerPublicKey){
  if(!previous){
    if(next.operation!=='approve'||next.sequence!==1||next.previousDigest!==null)fail('DCE_OWNER_SEQUENCE_MISMATCH');
    return;
  }
  const before=verifyOwnerDecision(previous,ownerPublicKey);
  if(!sameTarget(before.request,next.request)||next.sequence!==before.sequence+1||
    next.previousDigest!==ownerDecisionDigest(previous,ownerPublicKey)||next.issuedAt<before.issuedAt||
    (next.operation==='renew'&&(before.operation==='revoke'||!subset(next.roots,before.roots)))||
    (next.operation==='replace'&&(before.operation==='revoke'||subset(next.roots,before.roots)||
      next.roots.length!==next.request.roots.length||next.roots.some((r,i)=>r!==next.request.roots[i])))||
    (next.operation==='revoke'&&before.operation==='revoke')||
    (next.operation==='approve'&&before.operation!=='revoke')||
    (next.operation!=='revoke'&&next.request.requestId===before.request.requestId))fail('DCE_OWNER_SEQUENCE_MISMATCH');
}
export function validateOwnerDecisionTransition(previous,packet,ownerPublicKey){
  const next=verifyOwnerDecision(packet,ownerPublicKey);
  assertTransition(previous,next,ownerPublicKey);
  return next;
}
// authorizeRequest and confirm must be native trusted adapters, not an MCP
// caller or a UI-supplied boolean. The request must come from the authenticated
// current member, and the signer must be the pinned existing owner.
export async function issueOwnerDecision({request,operation,roots,expiresAt,previous=null,ownerPublicKey,signer,authorizeRequest,authorizeTarget,confirm,clock=Date.now}={}){
  const prior=previous?copy(previous):null;
  const before=prior?verifyOwnerDecision(prior,ownerPublicKey):null;
  // Revocation must work when the target is offline or its request expired.
  // Anchor it in the last owner-signed decision, not a fresh target request.
  const r=copy(validateRequest(operation==='revoke'?before?.request:request)),now=clock();
  const authorized=async()=>operation==='revoke'?
    typeof authorizeTarget==='function'&&await authorizeTarget(copy(r),ownerDecisionDigest(prior,ownerPublicKey))===true:
    typeof authorizeRequest==='function'&&clock()<r.expiresAt&&await authorizeRequest(copy(r))===true;
  if(typeof confirm!=='function'||typeof signer?.sign!=='function'||
    typeof signer?.publicKey!=='function'||!time(now)||r.createdAt>now||
    !operations.includes(operation)||!await authorized())fail('DCE_OWNER_REQUEST_UNVERIFIED');
  if(await signer.publicKey()!==ownerPublicKey)fail('DCE_OWNER_SIGNER_MISMATCH');
  publicKey(ownerPublicKey);
  const decision={version:OWNER_AUTH_VERSION,request:r,operation,sequence:(before?.sequence??0)+1,
    previousDigest:prior?ownerDecisionDigest(prior,ownerPublicKey):null,issuedAt:now,expiresAt:operation==='revoke'?now:expiresAt,roots:operation==='revoke'?[]:copy(roots)};
  const bytes=decisionBytes(decision);
  assertTransition(prior,decision,ownerPublicKey);
  const review={operation,requestId:r.requestId,nodeId:r.nodeId,platform:r.platform,issuer:r.issuer,
    profile:r.profile,roots:copy(decision.roots),expiresAt:decision.expiresAt,untilRevoked:operation!=='revoke'&&ownerGrantUntilRevoked(decision.expiresAt),sequence:decision.sequence,
    permissionWarning:'Workspace commands execute with the local operating-system account permissions.'};
  if(await confirm(Object.freeze(review))!==true)fail('DCE_OWNER_CONSENT_REQUIRED');
  if(!await authorized())fail('DCE_OWNER_REQUEST_UNVERIFIED');
  const signature=await signer.sign(Buffer.from(bytes),Object.freeze({purpose:'codas-dce-owner-decision-v2',requestId:r.requestId}));
  const packet={decision,signature};
  verifyOwnerDecision(packet,ownerPublicKey);
  return packet;
}
// Target storage is a protected atomic compare-and-swap adapter. No fallback
// to an older grant when the current state is revoked, expired or unavailable.
export async function acceptOwnerDecision({packet,identity,issuer,platform,ownerPublicKey,localRoots,store,clock=Date.now}={}){
  const d=verifyOwnerDecision(packet,ownerPublicKey);
  if(!sameTarget(d.request,{...identity,issuer,platform,profile:DCE_WORKSPACE_PROFILE})||
    d.issuedAt>clock()||!validRoots(localRoots,platform,true)||!subset(d.roots,localRoots)||
    typeof store?.load!=='function'||typeof store?.compareAndSwap!=='function')fail();
  const before=await store.load();
  const hash=ownerDecisionDigest(packet,ownerPublicKey);
  const oldHash=before?ownerDecisionDigest(before,ownerPublicKey):null;
  if(oldHash===hash)return {accepted:true,idempotent:true,sequence:d.sequence,digest:hash};
  assertTransition(before,d,ownerPublicKey);
  if(await store.compareAndSwap(oldHash,copy(packet))!==true)fail('DCE_OWNER_CONCURRENT_UPDATE');
  return {accepted:true,idempotent:false,sequence:d.sequence,digest:hash};
}
export async function currentOwnerAuthorization({identity,issuer,platform,ownerPublicKey,localRoots,store,latestDigest,clock=Date.now}={}){
  // An online authoritative digest is mandatory. A cached signed grant
  // cannot prove that it has not subsequently been revoked elsewhere.
  try{
    if(typeof latestDigest!=='function'||!validRoots(localRoots,platform,true))return null;
    const packet=await store.load(),d=verifyOwnerDecision(packet,ownerPublicKey);
    if(!sameTarget(d.request,{...identity,issuer,platform,profile:DCE_WORKSPACE_PROFILE})||
      d.operation==='revoke'||d.issuedAt>clock()||d.expiresAt<=clock()||!subset(d.roots,localRoots))return null;
    const expected=ownerDecisionDigest(packet,ownerPublicKey);
    if(await latestDigest({...identity,issuer,profile:DCE_WORKSPACE_PROFILE})!==expected)return null;
    if(d.expiresAt<=clock()||ownerDecisionDigest(await store.load(),ownerPublicKey)!==expected)return null;
    return Object.freeze({sequence:d.sequence,digest:expected,roots:Object.freeze([...d.roots]),expiresAt:d.expiresAt});
  }catch{return null;}
}

// Existing V1 installers use an immutable grant. Preserve their exact wire
// encoding for an explicit, bounded legacy issuance; it is not a V2 renewal
// or revocation mechanism and must never be used as V2 fallback.
export async function issueLegacyWorkspaceGrant({request,ownerPublicKey,signer,authorizeRequest,confirm,clock=Date.now}={}){
  const r=copy(request),fields=['version','profile','networkId','ownerId','nodeId','issuer','roots','expiresAt'];
  const now=clock();
  if(!exact(r,fields)||r.version!==1||r.profile!==DCE_WORKSPACE_PROFILE||!isNetworkId(r.networkId)||!isNetworkId(r.ownerId)||
    r.networkId===r.ownerId||!isNodeId(r.nodeId)||!isoOrigin(r.issuer)||
    !(validRoots(r.roots,'win32')||validRoots(r.roots,'darwin'))||!time(r.expiresAt)||r.expiresAt<=now||r.expiresAt-now>MAX_GRANT_MS||
    typeof authorizeRequest!=='function'||typeof confirm!=='function'||typeof signer?.sign!=='function'||
    typeof signer?.publicKey!=='function'||await authorizeRequest(copy(r))!==true)fail();
  const key=publicKey(ownerPublicKey);
  if(await signer.publicKey()!==ownerPublicKey)fail('DCE_OWNER_SIGNER_MISMATCH');
  if(await confirm(Object.freeze({operation:'approve',nodeId:r.nodeId,issuer:r.issuer,profile:r.profile,roots:[...r.roots],expiresAt:r.expiresAt,legacy:true,
    permissionWarning:'Legacy grant cannot be remotely revoked before expiry; stop local access to disable execution.'}))!==true)fail('DCE_OWNER_CONSENT_REQUIRED');
  if(clock()>=r.expiresAt||await authorizeRequest(copy(r))!==true)fail();
  const bytes=workspaceGrantSigningBytes(r),signature=await signer.sign(Buffer.from(bytes),Object.freeze({purpose:'codas-dce-workspace-grant-v1'}));
  if(typeof signature!=='string'||!/^[A-Za-z0-9_-]{86}$/.test(signature)||!verify(null,bytes,key,Buffer.from(signature,'base64url')))fail('DCE_OWNER_SIGNATURE_INVALID');
  return {payload:r,signature};
}
