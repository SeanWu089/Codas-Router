import {createPublicKey,createPrivateKey,sign} from 'node:crypto';
import {issueLegacyWorkspaceGrant} from './router/src/dce-owner-authorization.js';
import {DCE_WORKSPACE_PROFILE} from './router/src/dce-workspace-tools.js';
import {verifyWorkspaceGrant} from './router/src/dce-workspace-grant.js';

const hour=3600000;
const pin=k=>createPublicKey(k).export({type:'spki',format:'der'}).toString('base64url');
export async function approveLocal({profile:p,readOwner,unchanged,confirm,clock=Date.now}){
  if(p.localConsent!==true||p.transport!=='shared-wss-v1'||p.mode!=='local-router'||
     p.executionRoots.length!==1||[...p.executionRoots,p.nodeId,p.publicIssuer].some(x=>/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(x)))throw Error('DCE_PROFILE_REQUIRED');
  const request={version:1,profile:DCE_WORKSPACE_PROFILE,networkId:p.networkId,ownerId:p.ownerId,
    nodeId:p.nodeId,issuer:p.publicIssuer,roots:[...p.executionRoots],expiresAt:clock()+hour};
  const signer=localSigner(p,readOwner);
  return issueLegacyWorkspaceGrant({request,ownerPublicKey:p.ownerPublicKey,signer,authorizeRequest:unchanged,confirm,clock});
}
export async function checkLaunch(grant,p,clock=Date.now){
  const verified=await verifyWorkspaceGrant({grant,identity:p,issuer:p.publicIssuer,ownerPublicKey:p.ownerPublicKey,localRoots:p.executionRoots,clock});
  const remaining=verified.expiresAt-clock();
  if(remaining>hour||remaining<hour-180000||verified.roots.length!==1||verified.roots[0]!==p.executionRoots[0])throw Error('DCE_SESSION_STALE');
  return verified.expiresAt;
}

import {createHash} from 'node:crypto';
import path from 'node:path';
import {publishNewPrivateFile} from './router/src/network-identity.js';
export async function consumeLaunch(directory,grant,profile,clock=Date.now){
  const until=await checkLaunch(grant,profile,clock);
  const id=createHash('sha256').update(Buffer.from(grant.signature,'base64url')).digest('hex');
  await publishNewPrivateFile(path.join(directory,'used-launch-'+id+'.json'),{until});
  return until;
}

export function localSigner(p,readOwner){
  const signer={
    publicKey:async()=>p.ownerPublicKey,
    async sign(bytes){
      const owner=await readOwner();
      if(owner.identity.networkId!==p.networkId||owner.identity.ownerId!==p.ownerId||
         pin(owner.ownerPublicKey)!==p.ownerPublicKey)throw Error('DCE_OWNER_SIGNER_MISMATCH');
      const key=createPrivateKey(owner.ownerPrivateKey);
      if(key.asymmetricKeyType!=='ed25519'||pin(key)!==p.ownerPublicKey)throw Error('DCE_OWNER_SIGNER_MISMATCH');
      return sign(null,bytes,key).toString('base64url');
    }
  };
  return signer;
}
