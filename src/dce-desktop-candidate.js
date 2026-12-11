import path from 'node:path';
import {lstat,readFile,realpath} from 'node:fs/promises';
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
import {projectDceNetworkView} from './dce-member-presence.js';
import {DCE_WORKSPACE_PROFILE} from './dce-workspace-tools.js';
import {createDceWorkspaceToolPolicy} from './dce-workspace-tool-policy.js';
import {verifyWorkspaceGrant} from './dce-workspace-grant.js';

// Explicit profile selects membership-only or the local MCP Router. The
// latter must be hosted by the locally authorized backend owner, not the
// passive onboarding worker. No automatic enrollment or public ingress.
export async function startDceDesktopCandidate({directory,verifyPrivateDirectory,fetchFn=fetch,clock=Date.now,allowLoopbackHttp=false,localRouter,connectTransport}={}){
  const file=path.join(directory,'dce-client.private.json');
  try{await lstat(file);}catch(e){if(e.code==='ENOENT')return null;throw e;}
  const storage=createDcePrivateStorage({directory,verifyPrivateDirectory});
  await storage.checkFile(file,32768);
  const c=JSON.parse(await readFile(file,'utf8'));
  const {networkId,ownerId,nodeId,endpoint,ownerPublicKey,port}=c;
  let {authToken,privateKey}=c;
  if(c.enrollmentFile!==undefined){
    const allowed=process.platform==='win32'?['device.private.json','production-enrollment.private.json']:['mac-enrollment.private.json'];
    const expected=c.enrollmentFile;
    if(!allowed.includes(expected))throw Error('Explicit existing enrollment required');
    if(c.transport!=='shared-wss-v1'||authToken!==undefined||privateKey!==undefined)throw Error('Explicit existing enrollment required');
    const enrolledFile=path.join(directory,expected);
    await storage.checkFile(enrolledFile,4096);
    const enrollment=JSON.parse(await readFile(enrolledFile,'utf8'));
    if(enrollment.nodeId!==nodeId)throw Error('Local enrollment identity mismatch');
    ({authToken,privateKey}=enrollment);
  }
  if(c.version!==1||c.localConsent!==true||!isNetworkId(networkId)||!isNetworkId(ownerId)||!isNodeId(nodeId)||typeof ownerPublicKey!=='string'||typeof privateKey!=='string'||!Number.isInteger(port)||port<1024||port>65535)throw Error('Invalid desktop candidate configuration');
  // Never start a second authority over an existing onboarding state.
  try{await lstat(path.join(directory,'router.json'));throw Error('Conflicting network state');}catch(e){if(e.code!=='ENOENT')throw e;}
  const identity={networkId,ownerId,nodeId};
  const execution=c.mode==='local-router';
  const sharedWss=c.transport==='shared-wss-v1';
  if(c.transport!==undefined&&!sharedWss)throw Error('Unknown DCE transport');
  if(sharedWss&&(!execution||c.publicIssuer!==endpoint||!localRouter))throw Error('Explicit shared WSS public Router profile required');
  // Optional transport, so legacy membership candidates need no WSS runtime.
  const connectWss=sharedWss?(connectTransport??(await import('./dce-wss-member.js')).startDceWssMember):null;
  let publicConfig={};
  if(c.publicIssuer!==undefined){
    if(!execution||typeof localRouter?.accessToken!=='function'||typeof localRouter?.authorizePayload!=='function')throw Error('Explicit authorized local public adapter required');
    const authFile=path.join(directory,'dce-public-auth.json');
    await storage.checkFile(authFile,4000000);
    if(sharedWss){const data=JSON.parse(await readFile(authFile,'utf8'));if(data.revocationMode!=='online-v1'||data.liveRevocationStateFile)throw Error('Live issuer authorization required');}
    const access=await loadPublicMcpAccessFromFile(authFile,{checkPrivateFile:storage.checkFile});
    if(access.issuer!==c.publicIssuer)throw Error('Public issuer pin mismatch');
    publicConfig={dcePublicAccess:access,dceLocalAccessToken:()=>localRouter.accessToken()};
  }
  if(c.mode!==undefined&&c.mode!=='membership'&&!execution)throw Error('Unknown DCE candidate mode');
  if(execution&&(!localRouter||typeof localRouter.checkBackend!=='function'||typeof localRouter.hasConsent!=='function'||!Array.isArray(localRouter.roots)||!localRouter.roots.length||!localRouter.roots.every(r=>typeof r==='string'&&path.isAbsolute(r))||!Number.isInteger(localRouter.backendPort)||localRouter.backendPort<1024||localRouter.backendPort>65535||localRouter.backendPort===port||localRouter.hasConsent()!==true))throw Error('Authorized local backend required');
  if(!execution&&localRouter)throw Error('Local Router mode not authorized by profile');
  // A shared issuer grant is not permission to expand the previously
  // approved local workspace scope. Require an explicit native profile.
  let roots=localRouter?.roots;
  let workspaceGrant=null;
  if(sharedWss){
    if(!Array.isArray(c.executionRoots)||!c.executionRoots.length||c.executionRoots.length>16||!c.executionRoots.every(r=>typeof r==='string'&&path.isAbsolute(r)))throw Error('Explicit shared WSS execution roots required');
    const allowed=await Promise.all(roots.map(r=>realpath(r)));
    const canonical=await Promise.all(c.executionRoots.map(r=>realpath(r)));
    const inside=(root,target)=>{const relative=path.relative(root,target);return relative===''||!path.isAbsolute(relative)&&relative!=='..'&&!relative.startsWith('..'+path.sep);};
    if(!canonical.every(r=>allowed.some(a=>inside(a,r))))throw Error('Shared WSS root outside local authorization');
    roots=[...new Set(canonical)];
    if(localRouter.workspaceToolProfile===DCE_WORKSPACE_PROFILE){
      const grantFile=path.join(directory,'dce-workspace-grant.json');
      await storage.checkFile(grantFile,32768);
      workspaceGrant=await verifyWorkspaceGrant({grant:JSON.parse(await readFile(grantFile,'utf8')),identity,issuer:c.publicIssuer,ownerPublicKey,localRoots:localRouter.roots,clock});
      roots=[...workspaceGrant.roots];
    }
  }
  const client=createDceHttpClient({endpoint,nodeId,secret:authToken,fetchFn,allowLoopbackHttp,networkViewPreview:sharedWss});
  const floor=await openDceObservationFloor({directory,identity,verifyPrivateDirectory});
  const replica=createDceLocalReplica({directory,identity,ownerPublicKey,localPrivateKey:privateKey,verifyPrivateDirectory});
  let enabled=true,backendReady=!execution,transportReady=!sharedWss,transport;
  const consent=()=>enabled&&(!execution||localRouter.hasConsent()===true);
  // A new native foreground session must explicitly choose this capability.
  // Existing fixture-only clients and their provisioned roots are unchanged.
  const workspacePolicy=workspaceGrant
    ?await createDceWorkspaceToolPolicy({profile:DCE_WORKSPACE_PROFILE,nodeId,roots,active:()=>consent()&&workspaceGrant.expiresAt>clock(),authorizeNative:localRouter.authorizePayload})
    :null;
  const fixtureReady=async root=>{
    const marker=path.join(root,'marker.txt');
    const file=await lstat(marker);
    return file.isFile()&&!file.isSymbolicLink()&&file.nlink===1&&
      await realpath(root)===root&&await realpath(marker)===marker;
  };
  const checkBackend=async()=>{
    if(!consent()||!transportReady)return backendReady=false;
    try{
      const intact=!sharedWss||(await Promise.all(roots.map(workspacePolicy?async root=>(await lstat(root)).isDirectory()&&await realpath(root)===root:fixtureReady))).every(Boolean);
      return backendReady=intact&&await localRouter.checkBackend()===true&&consent()&&transportReady;
    }catch{return backendReady=false;}
  };
  const baseSupervisor=createDceNodeSupervisor({identity,client,replica,floor,clock,localConsent:consent,runtimeReady:()=>enabled&&backendReady,renewWithinMs:18000});
  const supervisor=execution?{...baseSupervisor,async step(){await checkBackend();return baseSupervisor.step();}}:baseSupervisor;
  let service;
  if(execution){
    const platform=process.platform,label=localRouter.label;
    if(typeof label!=='string'||!label.trim())throw Error('Local Router label required');
    const devices=new DeviceRegistry();devices.register({id:nodeId,label,platform,presence:'static',roots:[...roots]});
    const bindings=await new WorkspaceBindingStore().load();
    const runtime={localDeviceId:nodeId,devices,bindings,routing:new RoutingPolicy({devices,bindings}),catalog:{list:()=>[{id:nodeId,name:label,platform,kind:'router'}]}};
    // Preserve the four-tool public surface already verified in the field.
    // Do not silently turn a fixture/read-only grant into a mutation grant.
    const authorizePayload=async payload=>{
      if(!consent()||!transportReady)return false;
      if(sharedWss){
        if(workspacePolicy&&payload?.jsonrpc==='2.0'&&payload.method==='tools/list'&&
          !Array.isArray(payload)&&(!payload.params||Object.keys(payload.params).every(k=>k==='cursor')&&payload.params.cursor==null))return true;
        if(payload?.jsonrpc!=='2.0'||payload.method!=='tools/call'||Array.isArray(payload)||!payload.params||Object.keys(payload.params).some(k=>!['name','arguments'].includes(k)))return false;
        const {name,arguments:args={}}=payload.params;
        if(!args||typeof args!=='object'||Array.isArray(args))return false;
        if(name==='codas_dce_status'||name==='codassol_list_devices'){if(Object.keys(args).length)return false;}
        else if(workspacePolicy)return workspacePolicy.authorize(payload);
        else if(name==='open_workspace'){if(!roots.includes(args.path)||Object.keys(args).some(k=>!['path','mode','device_id'].includes(k))||args.mode!==undefined&&args.mode!=='checkout'||args.device_id!==undefined&&args.device_id!==nodeId)return false;if(await realpath(args.path).catch(()=>null)!==args.path)return false;}
        else if(name==='read'){if(typeof args.workspace_id!=='string'||!args.workspace_id||args.path!=='marker.txt'||Object.keys(args).some(k=>!['workspace_id','path'].includes(k)))return false;}
        else return false;
      }
      return typeof localRouter.authorizePayload==='function'&&await localRouter.authorizePayload(payload)===true;
    };
    service=await startDceRouterService({identity,supervisor,runtime,checkBackend,...(sharedWss?{acceptance:{issuer:c.publicIssuer,transport:'WSS',label}}:{}),config:{listenHost:'127.0.0.1',listenPort:port,backendHost:'127.0.0.1',backendPort:localRouter.backendPort,backendTimeoutMs:15000,...publicConfig,...(workspacePolicy?{dceWorkspaceToolProfile:DCE_WORKSPACE_PROFILE,dceObserveWorkspaceResult:workspacePolicy.observe}:{}),...(typeof localRouter.authorizePayload==='function'?{dceAuthorizePayload:authorizePayload}:{})},intervalMs:1000});
    if(sharedWss){
      try{transport=connectWss({issuer:c.publicIssuer,nodeId,secret:authToken,service,client,active:consent,proxy:localRouter.proxy,clock,onState:state=>{
        const connected=state==='connected';if(transportReady===connected)return;
        transportReady=connected;backendReady=false;
        if(enabled)void service.trigger('reconnect').catch(()=>{backendReady=false;});
      }});}catch(error){enabled=false;await service.stop();throw error;}
    }
  }else service=await startDceMembershipService({identity,supervisor,port,intervalMs:1000});
  // Display-only projection of authenticated Witness state and the verified
  // local replica. Never feeds election or authorization; unknown != offline.
  async function readNetworkView(){
    if(!sharedWss||!enabled||!transportReady||!consent())return null;
    try{
      const state=await client.request('status');
      if(!state||state.networkId!==networkId||state.ownerId!==ownerId||!Number.isSafeInteger(state.epoch))return null;
      const ledger=await replica.load(state.latest.revision,state.latest.digest);
      const presence=await client.request('network-view').catch(()=>null);
      if(!enabled||!transportReady||!consent())return null;
      return projectDceNetworkView({state,ledger,nodeId,presence,now:clock()});
    }catch{return null;}
  }
  let stopping;
  return Object.freeze({readNetworkView,status(){const s=service.status(),coreRunning=consent()&&backendReady&&transportReady&&s.mayServe===true;return {mode:'dce',networkId,nodeId,coreRunning,coreRole:coreRunning?'core':enabled&&s.role!=='core'?s.role:'recovering',candidateRunning:enabled,executionEnabled:execution&&coreRunning,...(sharedWss?{transport:'WSS',transportConnected:transportReady}:{}),...(coreRunning?{coreEpoch:s.epoch}:{})};},stop(){if(stopping)return stopping;enabled=false;transportReady=false;stopping=(async()=>{try{await transport?.stop();}finally{await service.stop();}})();return stopping;}});
}
