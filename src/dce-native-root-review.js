import { LocalWorkspacePolicy } from './local-workspace-policy.js';
import { createOwnerRequest, ownerRequestBytes, issueOwnerDecision } from './dce-owner-authorization.js';

// Trusted native host adapter. Drafts are not grants. This module must not be
// exposed as a remote MCP tool or used to change a backend configuration.
const fail = () => { throw Error('DCE_ROOT_REVIEW_STALE'); };
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const copy = v => structuredClone(v);

export function prepareNativeRootReview({paths, identity, issuer, platform, home, protectedRoots=[], clock=Date.now}={}) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 16) fail();
  const policy = new LocalWorkspacePolicy({home,protectedRoots});
  for (const selected of paths) policy.grantRoot(selected);
  const roots = policy.list().map(x=>x.path);
  const request = createOwnerRequest({identity,issuer,platform,roots,clock});
  return {version:1,request,selection:policy.snapshot()};
}

export function revalidateNativeRootReview({draft, identity, issuer, platform, home, protectedRoots=[], clock=Date.now}={}) {
  try {
    if(draft?.version!==1 || !draft.selection || !draft.request) fail();
    const r=draft.request;
    ownerRequestBytes(r); // exact protocol fields and canonical root syntax
    if(r.networkId!==identity?.networkId || r.ownerId!==identity?.ownerId || r.nodeId!==identity?.nodeId || r.issuer!==issuer || r.platform!==platform || r.createdAt>clock() || r.expiresAt<=clock()) fail();
    const policy = new LocalWorkspacePolicy({home,protectedRoots,state:draft.selection});
    if(!same(policy.list().map(x=>x.path),r.roots)) fail();
    for (const root of r.roots) {
      const lease=policy.openWorkspace(root);
      if(policy.checkWorkspace(lease.id)!==root) fail();
      policy.closeWorkspace(lease.id);
    }
    return copy(r);
  } catch { fail(); }
}

// All adapters are supplied by the trusted local native host. In particular,
// confirm must show the real pinned Owner and scope, never a caller boolean.
// The authenticated request must already be registered with the authority.
// A changed/removed directory, modified draft, or lost authority refuses signing.
export async function issueReviewedNativeRootDecision({draft,readCurrentDraft,identity,issuer,platform,home,protectedRoots=[],clock=Date.now,authorizeRequest,confirm,ownerPublicKey,signer,previous=null,operation='approve',expiresAt}={}) {
  if(typeof readCurrentDraft!=='function'||typeof authorizeRequest!=='function'||typeof confirm!=='function'||!['approve','renew','replace'].includes(operation)) fail();
  const reviewed=copy(draft);
  const params={identity,issuer,platform,home,protectedRoots,clock};
  const request=revalidateNativeRootReview({draft:reviewed,...params});
  const unchanged=async()=>{
    try{
      const current=await readCurrentDraft();
      if(!same(current,reviewed))return false;
      revalidateNativeRootReview({draft:current,...params});
      return true;
    }catch{return false;}
  };
  const authorized=async r=>await unchanged() && same(r,request) && await authorizeRequest(copy(r))===true && await unchanged();
  return issueOwnerDecision({request,operation,roots:request.roots,expiresAt,previous,ownerPublicKey,signer,clock,authorizeRequest:authorized,confirm:async review=>await unchanged() && await confirm(review)===true && await unchanged()});
}
