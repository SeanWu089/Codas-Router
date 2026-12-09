import path from 'node:path';
import {lstat,readFile} from 'node:fs/promises';
import {createDcePrivateStorage} from './dce-private-storage.js';
import {isNetworkId,isNodeId} from './network-identity.js';
import {createDceHttpClient} from './dce-http-client.js';
import {createDceLocalReplica} from './dce-local-replica.js';
import {openDceObservationFloor} from './dce-observation-floor.js';
import {createDceNodeSupervisor} from './dce-node-supervisor.js';
import {startDceMembershipService} from './dce-membership-service.js';
import {startDceRouterService} from './dce-router-service.js';
import {DeviceRegistry} from './device-registry.js';
import {WorkspaceBindingStore} from './workspace-bindings.js';
import {RoutingPolicy} from './routing-policy.js';
import {loadPublicMcpAccessFromFile} from './dce-public-mcp-access.js';

// Explicit profile selects membership-only or the local MCP Router. The
// latter must be hosted by the locally authorized backend owner, not the
// passive onboarding worker. No automatic enrollment or public ingress.
export async function startDceDesktopCandidate({directory,verifyPrivateDirectory,fetchFn=fetch,clock=Date.now,allowLoopbackHttp=false,localRouter}={}){
  const file=path.join(directory,'dce-client.private.json');
  try{await lstat(file);}catch(e){if(e.code==='ENOENT')return null;throw e;}
  const storage=createDcePrivateStorage({directory,verifyPrivateDirectory});
  await storage.checkFile(file,32768);
  const c=JSON.parse(await readFile(file,'utf8'));
  const {networkId,ownerId,nodeId,endpoint,authToken,ownerPublicKey,privateKey,port}=c;
  if(c.version!==1||c.localConsent!==true||!isNetworkId(networkId)||!isNetworkId(ownerId)||!isNodeId(nodeId)||typeof ownerPublicKey!=='string'||typeof privateKey!=='string'||!Number.isInteger(port)||port<1024||port>65535)throw Error('Invalid desktop candidate configuration');
  // Never start a second authority over an existing onboarding state.
  try{await lstat(path.join(directory,'router.json'));throw Error('Conflicting network state');}catch(e){if(e.code!=='ENOENT')throw e;}
  const identity={networkId,ownerId,nodeId};
  const execution=c.mode==='local-router';
  let publicConfig={};
  if(c.publicIssuer!==undefined){
    if(!execution||typeof localRouter?.accessToken!=='function'||typeof localRouter?.authorizePayload!=='function')throw Error('Explicit authorized local public adapter required');
    const authFile=path.join(directory,'dce-public-auth.json');
    await storage.checkFile(authFile,4000000);
    const access=await loadPublicMcpAccessFromFile(authFile,{checkPrivateFile:storage.checkFile});
    if(access.issuer!==c.publicIssuer)throw Error('Public issuer pin mismatch');
    publicConfig={dcePublicAccess:access,dceLocalAccessToken:()=>localRouter.accessToken()};
  }
  if(c.mode!==undefined&&c.mode!=='membership'&&!execution)throw Error('Unknown DCE candidate mode');
  if(execution&&(!localRouter||typeof localRouter.checkBackend!=='function'||typeof localRouter.hasConsent!=='function'||!Array.isArray(localRouter.roots)||!localRouter.roots.length||!localRouter.roots.every(r=>typeof r==='string'&&path.isAbsolute(r))||!Number.isInteger(localRouter.backendPort)||localRouter.backendPort<1024||localRouter.backendPort>65535||localRouter.backendPort===port||localRouter.hasConsent()!==true))throw Error('Authorized local backend required');
  if(!execution&&localRouter)throw Error('Local Router mode not authorized by profile');
  const client=createDceHttpClient({endpoint,nodeId,secret:authToken,fetchFn,allowLoopbackHttp});
  const floor=await openDceObservationFloor({directory,identity,verifyPrivateDirectory});
  const replica=createDceLocalReplica({directory,identity,ownerPublicKey,localPrivateKey:privateKey,verifyPrivateDirectory});
  let enabled=true,backendReady=!execution;
  const consent=()=>enabled&&(!execution||localRouter.hasConsent()===true);
  const checkBackend=async()=>{if(!consent())return backendReady=false;try{return backendReady=await localRouter.checkBackend()===true&&consent();}catch{return backendReady=false;}};
  const baseSupervisor=createDceNodeSupervisor({identity,client,replica,floor,clock,localConsent:consent,runtimeReady:()=>enabled&&backendReady,renewWithinMs:18000});
  const supervisor=execution?{...baseSupervisor,async step(){await checkBackend();return baseSupervisor.step();}}:baseSupervisor;
  let service;
  if(execution){
    const platform=process.platform,label=localRouter.label;
    if(typeof label!=='string'||!label.trim())throw Error('Local Router label required');
    const devices=new DeviceRegistry();devices.register({id:nodeId,label,platform,presence:'static',roots:[...localRouter.roots]});
    const bindings=await new WorkspaceBindingStore().load();
    const runtime={localDeviceId:nodeId,devices,bindings,routing:new RoutingPolicy({devices,bindings}),catalog:{list:()=>[{id:nodeId,name:label,platform,kind:'router'}]}};
    service=await startDceRouterService({identity,supervisor,runtime,checkBackend,config:{listenHost:'127.0.0.1',listenPort:port,backendHost:'127.0.0.1',backendPort:localRouter.backendPort,backendTimeoutMs:15000,...publicConfig,...(typeof localRouter.authorizePayload==='function'?{dceAuthorizePayload:payload=>localRouter.authorizePayload(payload)}:{})},intervalMs:1000});
  }else service=await startDceMembershipService({identity,supervisor,port,intervalMs:1000});
  return Object.freeze({status(){const s=service.status(),coreRunning=consent()&&backendReady&&s.mayServe===true;return {mode:'dce',networkId,nodeId,coreRunning,coreRole:coreRunning?'core':enabled&&s.role!=='core'?s.role:'recovering',candidateRunning:enabled,executionEnabled:execution&&coreRunning,...(coreRunning?{coreEpoch:s.epoch}:{})};},async stop(){enabled=false;await service.stop();}});
}
