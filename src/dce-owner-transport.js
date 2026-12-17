import {createOwnerPair} from './dce-owner-pair.js';
import {isNodeId} from './network-identity.js';
import {createOwnerAuthorizationAuthority} from './dce-owner-authorization-authority.js';

export {OWNER_MEMBER_ACTIONS,OWNER_ADMIN_ACTIONS} from './dce-owner-transport-actions.js';
const exact=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const fail=()=>{throw Error('DCE_OWNER_TRANSPORT_REFUSED');};

// Only the authenticated gateway/DO adapter can construct this service.
// The encrypted membership ledger does not expose the member platform.
// Pin platform bindings from the owner's provisioning, never the request.
export function createDceOwnerTransport({storage,networkId,ownerId,issuer,ownerPublicKey,platforms,memberAllowed,verifierFor,clock=Date.now}={}){
  if(!platforms||typeof platforms!=='object'||Array.isArray(platforms)||Object.keys(platforms).length>500||
    Object.entries(platforms).some(([id,p])=>!isNodeId(id)||!['darwin','win32','android'].includes(p))||
    typeof memberAllowed!=='function'||typeof verifierFor!=='function')fail();
  const pinned=Object.freeze({...platforms});
  const contextOwner=Object.freeze({}),scope={networkId,ownerId,issuer};
  const member=(id,verifier)=>{
    if(!isNodeId(id)||!Object.hasOwn(pinned,id)||memberAllowed(id,verifier)!==true)return null;
    return {...scope,nodeId:id,platform:pinned[id],admitted:true,revoked:false};
  };
  const authority=createOwnerAuthorizationAuthority({storage,...scope,ownerPublicKey,clock,
    resolveMember:ctx=>member(ctx?.nodeId,ctx?.verifier),
    lookupMember:id=>member(id,verifierFor(id)),
    resolveOwner:ctx=>ctx===contextOwner?{...scope,ownerPublicKey,confirmedOwner:true}:null});
  const pair=createOwnerPair({storage,authority,contextOwner,ownerPublicKey,clock});
  function dispatchMember({nodeId,verifier}={},action,payload){
    const ctx={nodeId,verifier};
    if(!member(nodeId,verifier))fail();
    if(pinned[nodeId]==='darwin'){
      if(action==='owner-pair'&&exact(payload,['requestId']))return pair.start(ctx,payload.requestId);
      if(action==='owner-pair-state'&&exact(payload,['id']))return pair.state(ctx,payload.id);
      if(action==='owner-stage'&&exact(payload,['id','decision']))return pair.stage(ctx,payload.id,payload.decision);
    }
    if(action==='owner-request'&&exact(payload,['request']))return authority.submitRequest(ctx,payload.request);
    if(action==='owner-current'&&exact(payload,[]))return authority.current(ctx);
    if(action==='owner-history'&&exact(payload,['after']))return authority.decisionsAfter(ctx,payload.after);
    fail();
  }
  // The caller must be the internal trusted gateway after independent
  // verification of the existing owner's Access JWT. This is not an MCP tool.
  function dispatchVerifiedOwner(action,payload){
    if(action==='visit'&&exact(payload,['id']))return pair.visit(payload.id);
    if(action==='pending'&&exact(payload,[]))return authority.pendingRequests(contextOwner);
    if(action==='publish'&&exact(payload,['decision']))return authority.publishDecision(contextOwner,payload.decision);
    if(action==='current'&&exact(payload,['nodeId']))return authority.ownerCurrent(contextOwner,payload.nodeId);
    fail();
  }
  return Object.freeze({dispatchMember,dispatchVerifiedOwner});
}
