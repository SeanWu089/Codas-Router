import {spawnSync} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import {localSigner} from './owner-session.mjs';
import {createOwnerGateway} from './router/src/dce-owner-gateway.js';
import {reviewInChrome} from './router/src/dce-owner-chrome.js';
import {createOwnerAuthorizationStore} from './router/src/dce-owner-authorization-store.js';
import {prepareNativeRootReview} from './router/src/dce-native-root-review.js';
import {currentOwnerAuthorization,ownerDecisionDigest} from './router/src/dce-owner-authorization.js';
import {LocalWorkspacePolicy,devspaceProtection} from './router/src/local-workspace-policy.js';

const bin=name=>path.join(import.meta.dirname,'bin',name);
const refuse=()=>{throw Error('DCE_OWNER_CONSENT_REQUIRED');};
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
export function member(profile,enrollment,directory,root){
  const {networkId,ownerId,nodeId,publicIssuer:issuer,ownerPublicKey}=profile;
  const identity={networkId,ownerId,nodeId},home=os.homedir();
  const protectedRoots=[root,directory,devspaceProtection(home,root),...['.codassol','.ssh','Library'].map(s=>path.join(home,s))];
  const scope={identity,issuer,ownerPublicKey,platform:'darwin',home,protectedRoots};
  const store=createOwnerAuthorizationStore({...scope,directory});
  const gateway=createOwnerGateway({...scope,secret:enrollment.authToken,store});
  const current=async (selection,latestDigest=gateway.latestDigest)=>{
    const policy=new LocalWorkspacePolicy({state:selection,home,protectedRoots});
    const localRoots=policy.list().map(item=>item.path);
    for(const dir of localRoots){
      const lease=policy.openWorkspace(dir);
      if(policy.checkWorkspace(lease.id)!==dir)refuse();
      policy.closeWorkspace(lease.id);
    }
    const grant=await currentOwnerAuthorization({...scope,localRoots,store,latestDigest});
    return grant&&same(grant.roots,localRoots)?grant:null;
  };
  return {scope,gateway,current};
}
export async function review({profile,enrollment,directory,root,readPaths,readOwner,unchanged,save}){
  const {scope,gateway,current}=member(profile,enrollment,directory,root);
  const paths=await readPaths();
  if(paths.some(p=>typeof p!=='string'||/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(p)))refuse();
  const choice=spawnSync(bin('ChooseRoots'),paths,{encoding:'utf8',timeout:180000});
  if(choice.error?.code==='ETIMEDOUT')throw Error('ROOT_CHOICE_TIMEOUT');
  if(choice.status!==0)refuse();
  const selected=choice.stdout.trim(),revoke=selected==='revoke';
  const chosen=revoke?[]:selected.split(',').map(i=>paths[Number(i)]);
  const draft=revoke?null:prepareNativeRootReview({...scope,paths:chosen});
  const stillValid=async()=>await unchanged()&&same(await readPaths(),paths);
  const decision=await reviewInChrome({scope,secret:enrollment.authToken,draft,stillValid,signer:localSigner(profile,readOwner),
    openBrowser:async url=>{
      if(spawnSync('/usr/bin/open',['-b','com.google.Chrome',url],{timeout:10000,stdio:'ignore'}).status!==0)throw Error('OWNER_LOGIN_REQUIRED');
    },
    confirm:async r=>{
      if(r.operation==='revoke')return revoke&&await stillValid();
      if(revoke||!same(r.roots,draft.request.roots))return false;
      const duration=r.untilRevoked?'长期有效（直至主动撤销）':new Date(r.expiresAt).toLocaleString('zh-CN');
      const confirmation=spawnSync(bin('ConfirmOwner'),[r.issuer,r.nodeId,r.roots.join('\n'),duration],{timeout:120000,stdio:'ignore'});
      if(confirmation.error?.code==='ETIMEDOUT')throw Error('OWNER_CONFIRM_TIMEOUT');
      if(confirmation.error||confirmation.signal)throw Error('OWNER_CONFIRM_FAILED');
      return confirmation.status===0;
    }
  });
  if(revoke){await save(null);return;}
  const packet=await gateway.sync(draft.request.roots);
  if(ownerDecisionDigest(packet,profile.ownerPublicKey)!==ownerDecisionDigest(decision,profile.ownerPublicKey)||!await stillValid())refuse();
  const grant=await current(draft.selection);
  if(!grant)refuse();
  await save({selection:draft.selection,digest:grant.digest});
}
