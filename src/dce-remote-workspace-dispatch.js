import {randomUUID} from 'node:crypto';
import {isNetworkId,isNodeId} from './network-identity.js';
import {validRoute,sameDceRoute,WSS_TIMEOUT_MS} from './dce-wss-protocol.js';
import {parseWorkspaceLiteCall} from './dce-workspace-tools.js';
import {decideMcpRoute,rewriteMcpRequest,bindOpenWorkspaceResponses} from './mcp-routing.js';
import {dcePublicGrantHash,newDceRemoteTaskId} from './dce-task-identity.js';

// Reuse the legacy project/device routing and binding contracts. Explicit
// adapter only: the caller must authenticate the public grant; the target
// must independently enforce that grant and its own native workspace scope.
// No public endpoint, automatic retry, or production enablement here.
export function createDceRemoteWorkspaceDispatch({identity,runtime,readRoute,authorizePublic,dispatchTask,bindPublicGrant=false,clock=Date.now,timeoutMs=20000}={}){
  if(!isNetworkId(identity?.networkId)||!isNodeId(identity?.nodeId)||runtime?.localDeviceId!==identity.nodeId||!runtime.routing||typeof readRoute!=='function'||typeof authorizePublic!=='function'||typeof dispatchTask!=='function'||!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>WSS_TIMEOUT_MS)throw Error('Explicit remote workspace adapters required');
  return async function execute(payload,context){
    const call=parseWorkspaceLiteCall(payload);if(!call)return {state:'denied'};
    let task,decision,route;
    try{
      payload=structuredClone(payload);route=Object.freeze({...readRoute()});
      decision=decideMcpRoute(payload,runtime);
      if(decision.deviceId===identity.nodeId)return {state:'local'};
      if(!validRoute(route)||route.nodeId!==identity.nodeId||await authorizePublic(context,payload)!==true)return {state:'denied'};
      if(!isNodeId(decision.deviceId)||!sameDceRoute(route,readRoute()))return {state:'denied'};
      const expiresAt=Math.min(clock()+timeoutMs,context?.deadline??Infinity);
      if(expiresAt<=clock())return {state:'denied'};
      task=Object.freeze({id:bindPublicGrant?newDceRemoteTaskId(clock()):randomUUID(),networkId:identity.networkId,targetNodeId:decision.deviceId,coreNodeId:route.nodeId,epoch:route.epoch,revision:route.revision,ledgerDigest:route.digest,expiresAt,payload:JSON.stringify(bindPublicGrant?payload:rewriteMcpRequest(payload,decision)),...(bindPublicGrant?{publicGrantHash:dcePublicGrantHash(context?.publicToken)}:{})});
    }catch{return {state:'denied'};}
    try{
      // Transport is responsible for binding the same public grant to the
      // target's independently checked admission. Never persist credentials.
      const receipt=await dispatchTask(task,context);
      if(receipt?.state!=='completed')return {state:['denied','unavailable','uncertain','running','expired'].includes(receipt?.state)?receipt.state:'uncertain'};
      const message=JSON.parse(receipt.result);
      if(message?.jsonrpc!=='2.0'||message.id!==payload.id||(!Object.hasOwn(message,'result')&&!Object.hasOwn(message,'error'))||!sameDceRoute(route,readRoute())||await authorizePublic(context,payload)!==true||!sameDceRoute(route,readRoute()))return {state:'uncertain'};
      if(!message.error&&!message.result?.isError)await bindOpenWorkspaceResponses(message,decision,runtime);
      return {state:'completed',message};
    }catch{return {state:'uncertain'};}
  };
}
