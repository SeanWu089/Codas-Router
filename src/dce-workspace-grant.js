import {createHash,createPrivateKey,createPublicKey,sign,verify} from 'node:crypto';
import {lstat,realpath} from 'node:fs/promises';
import path from 'node:path';
import {DCE_WORKSPACE_PROFILE} from './dce-workspace-tools.js';
import {isNetworkId,isNodeId} from './network-identity.js';

// Separate owner authorization for the tool upgrade. Never changes
// membership, election, enrollment, or the existing observation floor.
const fields=['version','profile','networkId','ownerId','nodeId','issuer','roots','expiresAt'];
const exact=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
export const workspaceGrantSigningBytes=p=>Buffer.from(JSON.stringify(['codas-dce-workspace-grant-v1',p]));
// Pin only after signature and scope verification. No paths or keys on WSS.
export const workspaceGrantDigest=grant=>createHash('sha256').update(workspaceGrantSigningBytes(grant.payload)).digest('hex');
const bytes=workspaceGrantSigningBytes;
const fail=()=>{throw Error('DCE_WORKSPACE_GRANT_REQUIRED');};
const under=(r,p)=>{const rel=path.relative(r,p);return rel===''||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep));};
const canonical=async p=>{
  if(typeof p!=='string'||!path.isAbsolute(p))fail();
  const s=await lstat(p),r=await realpath(p);
  if(!s.isDirectory()||s.isSymbolicLink()||path.relative(p,r)!=='')fail();
  return r;
};
export function signWorkspaceGrant(payload,ownerPrivateKey){
  const k=createPrivateKey({key:Buffer.from(ownerPrivateKey,'base64url'),type:'pkcs8',format:'der'});
  if(k.asymmetricKeyType!=='ed25519'||!exact(payload,fields))fail();
  return {payload,signature:sign(null,bytes(payload),k).toString('base64url')};
}
export async function verifyWorkspaceGrant({grant,identity,issuer,ownerPublicKey,localRoots,clock=Date.now}={}){
  const p=grant?.payload;
  if(!exact(grant,['payload','signature'])||!exact(p,fields)||p.version!==1||p.profile!==DCE_WORKSPACE_PROFILE||
    !isNetworkId(p.networkId)||!isNetworkId(p.ownerId)||!isNodeId(p.nodeId)||
    p.networkId!==identity?.networkId||p.ownerId!==identity?.ownerId||p.nodeId!==identity?.nodeId||
    p.issuer!==issuer||!Number.isSafeInteger(p.expiresAt)||p.expiresAt<=clock()||
    !Array.isArray(p.roots)||!p.roots.length||p.roots.length>16||!Array.isArray(localRoots)||!localRoots.length||
    typeof grant.signature!=='string'||Buffer.byteLength(JSON.stringify(grant))>32768)fail();
  const k=createPublicKey({key:Buffer.from(ownerPublicKey,'base64url'),type:'spki',format:'der'});
  if(k.asymmetricKeyType!=='ed25519'||!verify(null,bytes(p),k,Buffer.from(grant.signature,'base64url')))fail();
  const [roots,local]=await Promise.all([Promise.all(p.roots.map(canonical)),Promise.all(localRoots.map(canonical))]);
  if(new Set(roots).size!==roots.length||!roots.every(r=>local.some(a=>under(a,r))))fail();
  return Object.freeze({roots:Object.freeze(roots),expiresAt:p.expiresAt});
}
