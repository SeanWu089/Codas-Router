import {parseWorkspaceLiteCall} from './dce-workspace-tools.js';
import {probeName} from './tpn-probe.js';
import {tpnTarget} from './tpn-target.js';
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
import {readDceViewInputs,projectDceNetworkView} from './dce-member-presence.js';
import {DCE_WORKSPACE_PROFILE} from './dce-workspace-tools.js';
import {isDeviceListTool} from './mcp-device-tools.js';
import {createDceWorkspaceToolPolicy} from './dce-workspace-tool-policy.js';
import {verifyWorkspaceGrant,workspaceGrantDigest} from './dce-workspace-grant.js';
import {currentOwnerAuthorization} from './dce-owner-authorization.js';
import {openDceTargetExecutor} from './dce-target-executor.js';
import {createDceRemoteTaskReceiver} from './dce-remote-task-broker.js';
import {createDceRemoteWorkspaceDispatch} from './dce-remote-workspace-dispatch.js';
import {createDceNativeGuardScope} from './dce-native-guard.js';
import {sameDceRoute,readWssBody,decodeWssBody,WSS_MAX_RESPONSE_BODY,validMessageId} from './dce-wss-protocol.js';
import {parseMcpResponseBody} from './mcp-routing.js';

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
    const access=await loadPublicMcpAccessFromFile(authFile,{checkPrivateFile:storage.checkFile,fetchFn});
    if(access.issuer!==c.publicIssuer)throw Error('Public issuer pin mismatch');
    publicConfig={dcePublicAccess:access,dceLocalAccessToken:()=>localRouter.accessToken()};
  }
  if(c.mode!==undefined&&c.mode!=='membership'&&!execution)throw Error('Unknown DCE candidate mode');
  if(execution&&(!localRouter||typeof localRouter.checkBackend!=='function'||typeof localRouter.hasConsent!=='function'||!Array.isArray(localRouter.roots)||!localRouter.roots.length||!localRouter.roots.every(r=>typeof r==='string'&&path.isAbsolute(r))||!Number.isInteger(localRouter.backendPort)||localRouter.backendPort<1024||localRouter.backendPort>65535||localRouter.backendPort===port||localRouter.hasConsent()!==true))throw Error('Authorized local backend required');
  if(!execution&&localRouter)throw Error('Local Router mode not authorized by profile');
  // A shared issuer grant is not permission to expand the previously
  // approved local workspace scope. Require an explicit native profile.
  let roots=localRouter?.roots;
  let workspaceGrant=null, authorizeCurrentOwner, readSignedScope;
  // An explicit native Mac selection is a separate opt-in. The existing
  // enrolled profile remains intact. No roots are activated until the signed
  // decision, exact local selection and live authority agree below.
  if(localRouter?.nativeOwnerSelection===true){
    if(process.platform!=='darwin'||!execution||!sharedWss||c.enrollmentFile!=='mac-enrollment.private.json'||
      c.workspaceAuthorizationMode!==undefined||c.remoteTaskMode!==undefined||!localRouter.ownerAuthorization)throw Error('Invalid native Owner profile');
    c.workspaceAuthorizationMode='owner-v2';
    c.executionRoots=[...localRouter.roots];
  }
  const ownerV2=c.workspaceAuthorizationMode==='owner-v2';
  if(c.workspaceAuthorizationMode!==undefined&&(!ownerV2||!sharedWss||localRouter?.workspaceToolProfile!==DCE_WORKSPACE_PROFILE))throw Error('Explicit Owner V2 profile required');
  if(sharedWss){
    if(!Array.isArray(c.executionRoots)||!c.executionRoots.length||c.executionRoots.length>16||!c.executionRoots.every(r=>typeof r==='string'&&path.isAbsolute(r)))throw Error('Explicit shared WSS execution roots required');
    const allowed=await Promise.all(roots.map(r=>realpath(r)));
    const canonical=await Promise.all(c.executionRoots.map(r=>realpath(r)));
    const inside=(root,target)=>{const relative=path.relative(root,target);return relative===''||!path.isAbsolute(relative)&&relative!=='..'&&!relative.startsWith('..'+path.sep);};
    if(!canonical.every(r=>allowed.some(a=>inside(a,r))))throw Error('Shared WSS root outside local authorization');
    roots=[...new Set(canonical)];
    if(localRouter.workspaceToolProfile===DCE_WORKSPACE_PROFILE){
      // macOS consumes a native one-shot grant; Windows reads the signed file.
      // Both paths enforce the identical signature, root and expiry checks.
      if(ownerV2){
        const adapter=localRouter.ownerAuthorization;
        if(localRouter.workspaceGrant!==undefined||typeof adapter?.store?.load!=='function'||typeof adapter.latestDigest!=='function')throw Error('Owner V2 authority adapter required');
        const localRoots=[...roots];
        const current=()=>currentOwnerAuthorization({identity,issuer:c.publicIssuer,platform:process.platform,ownerPublicKey,localRoots,store:adapter.store,latestDigest:adapter.latestDigest,clock});
        workspaceGrant=await current();
        if(!workspaceGrant||JSON.stringify(workspaceGrant.roots)!==JSON.stringify(localRoots))throw Error('Current Owner V2 scope required');
        // A running generation binds the exact signed decision. Renewal,
        // revocation, lost authority or changed roots deny new work until
        // the native controller verifies and activates another generation.
        authorizeCurrentOwner=async()=>{
          const next=await current();
          return !!next&&next.sequence===workspaceGrant.sequence&&next.digest===workspaceGrant.digest&&next.expiresAt===workspaceGrant.expiresAt&&JSON.stringify(next.roots)===JSON.stringify(workspaceGrant.roots);
        };
      }else{
        readSignedScope=async()=>{
          let grant=localRouter.workspaceGrant;
          if(grant===undefined){
            const grantFile=path.join(directory,'dce-workspace-grant.json');
            await storage.checkFile(grantFile,32768);
            grant=JSON.parse(await readFile(grantFile,'utf8'));
          }
          const scope=await verifyWorkspaceGrant({grant,identity,issuer:c.publicIssuer,ownerPublicKey,localRoots:localRouter.roots,clock});
          return {...scope,digest:workspaceGrantDigest(grant)};
        };
        workspaceGrant=await readSignedScope();
      }
      roots=[...workspaceGrant.roots];
    }
  }
  // Native opt-in is session scoped. Never rewrite an enrolled profile.
  const nativeRelay=localRouter?.remoteTaskMode;
  const remoteMode=(nativeRelay??c.remoteTaskMode)==='remote-workspace-v1';
  if((nativeRelay!==undefined||c.remoteTaskMode!==undefined)&&
     (!remoteMode||nativeRelay!==undefined&&c.remoteTaskMode!==undefined&&nativeRelay!==c.remoteTaskMode||
      !sharedWss||!workspaceGrant||!publicConfig.dcePublicAccess||localRouter.hasConsent()!==true))throw Error('Explicit remote workspace profile required');
  const http=createDceHttpClient({endpoint,nodeId,secret:authToken,fetchFn,allowLoopbackHttp,networkViewPreview:sharedWss,taskMetadataPreview:remoteMode});
  const floor=await openDceObservationFloor({directory,identity,verifyPrivateDirectory});
  const replica=createDceLocalReplica({directory,identity,ownerPublicKey,localPrivateKey:privateKey,verifyPrivateDirectory});
  let enabled=true,backendReady=!execution,transportReady=!sharedWss,transport;
  let lease=null,ownerView=null,ownerVersion=0,retryAt=0,failures=0;
  const client={nodeId,async request(action,payload,packet){
    if(transportReady&&!packet&&(action==='status'||action==='verify-state')){
      const result=transport?.controlRead?.(action,payload);
      if(result!==undefined){
        const response=await result;
        if(action==='status')lease=response?.pending?null:{
          epoch:response.epoch,leader:response.leaderNodeId,expiresAt:response.leaseExpiresAt};
        return response;
      }
    }
    return http.request(action,payload,packet);
  }};
  const consent=()=>enabled&&(!execution||localRouter.hasConsent()===true);
  // A new native foreground session must explicitly choose this capability.
  // Existing fixture-only clients and their provisioned roots are unchanged.
  const workspacePolicy=workspaceGrant
    ?await createDceWorkspaceToolPolicy({profile:DCE_WORKSPACE_PROFILE,nodeId,roots,active:()=>consent()&&workspaceGrant.expiresAt>clock(),authorizeNative:localRouter.authorizePayload,...(ownerV2?{authorizeCurrent:authorizeCurrentOwner}:{})})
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
  function nextCheckAt(role){
    if(retryAt)return retryAt;
    if(!transportReady||!lease||!Number.isSafeInteger(lease.expiresAt))return;
    if(role==='core'&&lease.leader===nodeId)return lease.expiresAt-17500;
    if(role==='candidate'&&lease.leader!==nodeId)return lease.expiresAt+50;
  }
  function onChange(event){
    if(!enabled||!transportReady)return;
    if(event.kind==='lease'){
      if(lease&&event.leader===lease.leader&&event.epoch===lease.epoch&&
         Number.isSafeInteger(event.expiresAt)&&event.expiresAt>lease.expiresAt&&
         event.expiresAt<=clock()+35000){
        lease.expiresAt=event.expiresAt;
        if(display?.view.epoch===event.epoch&&display.view.coreId===event.leader&&display.until>clock())
          display.until=event.expiresAt;
      }
      return;
    }
    if(event.kind==='owner'){ownerView=null;ownerVersion++;return;}
    generation++;display=projection=viewPending=null;
    if(event.kind==='authority'){
      lease=ownerView=null;ownerVersion++;
      void service.trigger('reconnect').catch(()=>{backendReady=false;});
    }
  }
  const supervisor=execution?{...baseSupervisor,nextCheckAt,async step(){
    await checkBackend();
    const state=await baseSupervisor.step();
    if(sharedWss&&(!transportReady||state.role==='recovering')){
      // Fast initial recovery, bounded load during prolonged outages.
      retryAt=clock()+Math.min(30000,1000*2**Math.min(failures++,5));
    }else retryAt=failures=0;
    return state;
  }}:baseSupervisor;
  let service,targetExecutor,remoteRuntime,viewPending=null,display=null,projection=null,generation=0;
  const guardScope=remoteMode?createDceNativeGuardScope(identity):undefined;
  if(execution){
    const platform=process.platform,label=localRouter.label;
    if(typeof label!=='string'||!label.trim())throw Error('Local Router label required');
    const devices=new DeviceRegistry();devices.register({id:nodeId,label,platform,presence:'static',roots:[...roots]});
    const bindings=await new WorkspaceBindingStore().load();
    const runtime={localDeviceId:nodeId,devices,bindings,routing:new RoutingPolicy({devices,bindings}),catalog:{list:()=>remoteMode?devices.list().map(d=>({id:d.id,name:d.label,platform:d.platform,kind:d.id===nodeId?'router':'agent'})):[{id:nodeId,name:label,platform,kind:'router'}]}};
    // Discovery uses the same verified network projection as the UI, even
    // when this profile has no remote execution adapter. Never register a
    // display-only member in the execution registry to make it discoverable.
    if(sharedWss)runtime.readDceNetworkView=readNetworkView;
    if(remoteMode)remoteRuntime=runtime;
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
        if(name==='codas_dce_status'||isDeviceListTool(name)){if(Object.keys(args).length)return false;}
        else if(workspacePolicy)return workspacePolicy.authorize(payload);
        else if(name==='open_workspace'){if(!roots.includes(args.path)||Object.keys(args).some(k=>!['path','mode','device_id'].includes(k))||args.mode!==undefined&&args.mode!=='checkout'||args.device_id!==undefined&&args.device_id!==nodeId)return false;if(await realpath(args.path).catch(()=>null)!==args.path)return false;}
        else if(name==='read'){if(typeof args.workspace_id!=='string'||!args.workspace_id||args.path!=='marker.txt'||Object.keys(args).some(k=>!['workspace_id','path'].includes(k)))return false;}
        else return false;
      }
      return typeof localRouter.authorizePayload==='function'&&await localRouter.authorizePayload(payload)===true;
    };
    let remoteDispatch;
    let tpnReceiverFactory;
    // TPN admission belongs to the shared workspace profile. Native root
    // pickers, telemetry and the current Core platform do not select routes.
    const directEnabled=sharedWss&&workspacePolicy;
    if(remoteMode||directEnabled){
      const authorizePublic=async token=>{try{if(!consent()||!transportReady)return false;await publicConfig.dcePublicAccess.authorize(token);return consent()&&transportReady;}catch{return false;}};
      const prepareLocal=async payload=>{
        if(await checkBackend()!==true)return null;
        const token=await localRouter.accessToken();if(typeof token!=='string'||!token||/\s/.test(token))return null;
        // Personal context reads are resolved only against the approved, hash-pinned catalog.
        if(directEnabled&&payload.params?.name==='read'&&payload.params.arguments.path.startsWith('~/')){
          return async()=>{
            const result=await localRouter.personalContext?.read(payload);
            if(result?.statusCode!==200)return {jsonrpc:'2.0',id:payload.id,result:{isError:true,content:[{type:'text',text:'Personal context access denied'}]}};
            return JSON.parse(result.body.toString());
          };
        }
        const request=structuredClone(payload);if(request.params?.name==='open_workspace')delete request.params.arguments.device_id;
        const body=JSON.stringify(request);
        return async()=>{
          const response=await fetch('http://127.0.0.1:'+localRouter.backendPort+'/mcp',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2025-11-25'},body,redirect:'error',signal:AbortSignal.timeout(15000)});
          if(!response.ok){await response.body?.cancel();return null;}
          const data=parseMcpResponseBody(response.headers.get('content-type'),decodeWssBody(await readWssBody(response,WSS_MAX_RESPONSE_BODY),WSS_MAX_RESPONSE_BODY));
          const matches=(Array.isArray(data)?data:[data]).filter(m=>m?.jsonrpc==='2.0'&&m.id===request.id);
          return matches.length===1?matches[0]:null;
        };
      };
      if(directEnabled){
        const directPolicy=await createDceWorkspaceToolPolicy({profile:DCE_WORKSPACE_PROFILE,nodeId,roots,
          active:()=>consent()&&workspaceGrant.expiresAt>clock(),authorizeNative:localRouter.authorizePayload});
        publicConfig.dceProbeObserve=directPolicy.observe;
        tpnReceiverFactory=live=>tpnTarget({node:nodeId,desktop:true,multipleReads:true,signedDigest:ownerV2?undefined:workspaceGrant.digest,live,clock,prepare:prepareLocal,
          async authorize(payload,digest,operation){
            const call=parseWorkspaceLiteCall(payload);
            if(!call||call.name==='open_workspace'&&probeName(payload)!=='checkout'&&call.args.mode!=='worktree')return false;
            if(!probeName(payload)&&call.name!=='read'&&!(typeof operation==='string'&&/^[0-9]{13}\.[a-f0-9-]{36}$/.test(operation)))return false;
            if(!transportReady||digest!==workspaceGrant.digest||!await directPolicy.authorize(payload))return false;
            if(!ownerV2){
              if(!operation)return false;
              const signed=await readSignedScope();
              return signed.digest===digest&&signed.expiresAt>clock()&&consent()&&live();
            }
            const grant=await currentOwnerAuthorization({identity,issuer:c.publicIssuer,platform:process.platform,
              ownerPublicKey,localRoots:roots,store:localRouter.ownerAuthorization.store,latestDigest:async()=>digest,clock});
            return grant?.digest===digest&&live();
          },
          async observe(payload,reply){
            if(!reply.result||reply.result.isError)return;
            await directPolicy.observe(payload,reply);
            if(payload.params.name==='open_workspace')await localRouter.personalContext?.attach(reply);
            else if(probeName(payload))localRouter.noteProbe?.(probeName(payload));
          }});
      }
      if(remoteMode){
      let initialize=false;try{await lstat(path.join(directory,'task-receipts.json'));}catch(e){if(e.code!=='ENOENT')throw e;initialize=true;}
      targetExecutor=await openDceTargetExecutor({identity,directory,verifyPrivateDirectory,guardScope,initialize,client,floor,policy:workspacePolicy,localConsent:()=>consent()&&transportReady,prepareLocal,authorizePublic,clock});
      const dispatch=createDceRemoteWorkspaceDispatch({identity,runtime,readRoute:baseSupervisor.currentRoute,bindPublicGrant:true,clock,authorizePublic:async context=>validMessageId(context?.parentId)&&!context.signal?.aborted&&context.deadline>clock()&&sameDceRoute(context.route,baseSupervisor.currentRoute())&&await authorizePublic(context.publicToken),dispatchTask:async(task,context)=>{
        if(!transport?.dispatchRemote||context.signal?.aborted||!sameDceRoute(context.route,baseSupervisor.currentRoute())||!await baseSupervisor.submitTask(task))return {state:'denied'};
        return transport.dispatchRemote(task,context);
      }});
      remoteDispatch=async(payload,context)=>{
        const target=payload?.params?.arguments?.device_id;
        if(payload?.params?.name==='open_workspace'&&typeof target==='string'&&target!==nodeId&&!devices.get(target)?.online){
          await refreshRoutes();
          if(!devices.get(target)?.online)return {state:'unavailable'};
        }
        return dispatch(payload,context);
      };
    }
      }
    try{service=await startDceRouterService({identity,supervisor,runtime,checkBackend,guardScope,...(sharedWss?{acceptance:{issuer:c.publicIssuer,transport:'WSS',label}}:{}),config:{listenHost:'127.0.0.1',listenPort:port,backendHost:'127.0.0.1',backendPort:localRouter.backendPort,backendTimeoutMs:15000,...publicConfig,...(ownerV2&&localRouter.nativeOwnerSelection===true&&localRouter.personalContext?{dcePersonalContext:localRouter.personalContext}:{}),...(workspacePolicy?{dceWorkspaceToolProfile:DCE_WORKSPACE_PROFILE,dceObserveWorkspaceResult:async(p,m)=>{await workspacePolicy.observe(p,m);if(p.params?.name==='open_workspace')await publicConfig.dceProbeObserve?.(p,m);}}:{}),...(remoteDispatch?{dceDispatchRemote:remoteDispatch}:{}),...(typeof localRouter.authorizePayload==='function'?{dceAuthorizePayload:authorizePayload}:{})},intervalMs:1000});}catch(e){await targetExecutor?.close();throw e;}
    if(sharedWss){
      try{transport=connectWss({tpnReceiverFactory,onChange,issuer:c.publicIssuer,nodeId,secret:authToken,service,client,active:consent,proxy:localRouter.proxy,clock,...(targetExecutor?{targetReceiverFactory:active=>createDceRemoteTaskReceiver({identity,executor:targetExecutor,active,clock})}:{}),onState:state=>{
        const connected=state==='connected';if(transportReady===connected)return;
        generation++;display=projection=viewPending=lease=ownerView=null;ownerVersion++;
        retryAt=failures=0;transportReady=connected;backendReady=false;
        if(enabled)void service.trigger('reconnect').catch(()=>{backendReady=false;});
      }});}catch(error){enabled=false;await service.stop();await targetExecutor?.close();throw error;}
    }
  }else service=await startDceMembershipService({identity,supervisor,port,intervalMs:1000});
  // Display-only projection of authenticated Witness state and the verified
  // local replica. Never feeds election or authorization; unknown != offline.
  async function readDisplayView(){
    const now=clock(),s=service.status();
    if(display&&display.generation===generation&&consent()&&transportReady&&
       now>=display.at&&now<display.until&&(!s.mayServe||s.epoch===display.view.epoch))
      return structuredClone(display.view);
    return readNetworkView();
  }
  function readNetworkView(){
    if(!projection){
      const pending=project(generation).finally(()=>{if(projection===pending)projection=null;});
      projection=pending;
    }
    return projection;
  }
  async function project(version){
    if(!sharedWss||!enabled||!transportReady||!consent())return null;
    try{
      const snapshot=transport?.controlRead?.('snapshot');
      const inputs=await readDceViewInputs({
        snapshot,route:baseSupervisor.currentRoute(),
        identity,replica,client,clock
      });
      if(!inputs)return null;
      const {state,ledger,presence}=inputs;
      if(version!==generation||!transportReady||!consent())return null;
      const at=clock(),view=projectDceNetworkView({state,ledger,nodeId,presence,now:at});
      if(view?.coreId&&!view.pending)display={view:structuredClone(view),generation,at,until:snapshot?state.leaseExpiresAt:Math.min(at+6000,state.leaseExpiresAt)};
      else display=null;
      return view;
    }catch{return null;}
  }
  // Share a fresh projection on a cold explicit open. Never retry dispatch.
  function refreshRoutes(){
    if(!enabled||!remoteMode)return;
    const version=generation;
    return viewPending??=(async()=>{
      const view=await readNetworkView();
      if(!enabled||version!==generation||!view)return;
      const current=new Set([nodeId]);
      for(const d of view.devices){
        if(d.id===nodeId||!['darwin','win32','linux'].includes(d.platform)||!d.eligible)continue;
        current.add(d.id);
        remoteRuntime.devices.register({id:d.id,label:d.name,platform:d.platform,presence:'heartbeat',enabled:d.presence==='online',heartbeatTtlMs:15000,roots:[]});
      }
      for(const d of remoteRuntime.devices.list())if(!current.has(d.id))remoteRuntime.devices.unregister(d.id);
    })().finally(()=>{if(version===generation)viewPending=null;});
  }
  // Cold legacy routes refresh explicitly. TPN never needs a route scan.
  // Display only. Task authorization always checks the current digest.
  async function currentOwnerDigest(){
    if(!ownerV2||!transportReady||!consent())return null;
    const version=ownerVersion;
    if(ownerView&&clock()>=ownerView.at&&clock()-ownerView.at<60000)return ownerView.digest;
    const read=transport?.controlRead?.('owner-current');
    if(read===undefined)return localRouter.ownerAuthorization.latestDigest();
    const digest=(await read)?.digest??null;
    if(version!==ownerVersion||!transportReady||!consent())return null;
    ownerView={at:clock(),digest};
    return digest;
  }
  let stopping;
  return Object.freeze({readNetworkView,readDisplayView,currentOwnerDigest,status(){const s=service.status(),coreRunning=consent()&&backendReady&&transportReady&&s.mayServe===true;return {mode:'dce',networkId,nodeId,coreRunning,coreRole:coreRunning?'core':enabled&&s.role!=='core'?s.role:'recovering',candidateRunning:enabled,executionEnabled:execution&&coreRunning,...(sharedWss?{transport:'WSS',transportConnected:transportReady}:{}),...(remoteMode?{remoteTaskReady:enabled&&transportReady&&backendReady&&workspaceGrant.expiresAt>clock()}:{}),...(coreRunning?{coreEpoch:s.epoch}:{})};},stop(){if(stopping)return stopping;enabled=false;transportReady=false;generation++;display=null;stopping=(async()=>{try{await transport?.stop();}finally{try{await service.stop();}finally{await targetExecutor?.close();}}})();return stopping;}});
}
