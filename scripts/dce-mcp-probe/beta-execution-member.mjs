// Bounded real-DevSpace fixture on a previously enrolled, isolated Beta node.
// No grant issuance for the public issuer; no signing, enrollment, or release.
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {lstat,readFile,mkdtemp,writeFile,realpath,rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {createDcePrivateStorage} from '../../src/dce-private-storage.js';
import {createWindowsPrivateDirectoryAdapter} from '../../clients/windows/runtime/network-state-acl.mjs';
import {createDceHttpClient} from '../../src/dce-http-client.js';
import {openDceObservationFloor} from '../../src/dce-observation-floor.js';
import {createDceLocalReplica} from '../../src/dce-local-replica.js';
import {createDceNodeSupervisor} from '../../src/dce-node-supervisor.js';
import {createPublicMcpAccess,createOnlineTokenStatusReader} from '../../src/dce-public-mcp-access.js';
import {startDceRouterService} from '../../src/dce-router-service.js';
import {DeviceRegistry} from '../../src/device-registry.js';
import {WorkspaceBindingStore} from '../../src/workspace-bindings.js';
import {RoutingPolicy} from '../../src/routing-policy.js';
import {DevSpaceLocalOAuth} from '../../src/devspace-local-auth.js';
import {readMacDevspaceRoots} from '../../src/local-devspace-roots.js';
import {parseMcpResponseBody} from '../../src/mcp-routing.js';
import {createBetaExecutionPolicy} from './beta-execution-policy.mjs';

const [pinsFile,directory,run,...extra]=process.argv.slice(2),windows=process.platform==='win32';
assert.ok(windows||process.platform==='darwin');
assert.ok(path.isAbsolute(directory??'')&&path.isAbsolute(pinsFile??'')&&/^[a-z0-9-]{1,50}$/.test(run??'')&&(!extra.length||extra.length===1&&extra[0]==='--wss'));
const wssMode=extra[0]==='--wss';
const stopMarker=path.join(directory,'stop-execution-'+run);
assert.ok(!existsSync(stopMarker));
const pins=JSON.parse(await readFile(pinsFile,'utf8'));
assert.equal(pins.version,1);assert.equal(pins.port,18765);
const issuer=new URL(pins.issuer);assert.equal(issuer.protocol,'https:');assert.equal(issuer.origin,pins.issuer);
const label=windows?'WPC':'Mac';
const verifyPrivateDirectory=windows?createWindowsPrivateDirectoryAdapter({appFolder:path.basename(path.dirname(directory)),isolatedBeta:true,batchRead:true}):undefined;
const storage=createDcePrivateStorage({directory,verifyPrivateDirectory});
const localPath=path.join(directory,windows?'device.private.json':'mac-enrollment.private.json');
await storage.checkFile(localPath,4096);
const local=JSON.parse(await readFile(localPath,'utf8'));
assert.equal(local.nodeId,pins.nodes[label]);
const identity={networkId:pins.networkId,ownerId:pins.ownerId,nodeId:local.nodeId};
const floor=await openDceObservationFloor({directory,identity,verifyPrivateDirectory}); // never reset the durable floor
const replica=createDceLocalReplica({directory,identity,ownerPublicKey:pins.ownerPublicKey,localPrivateKey:local.privateKey,verifyPrivateDirectory});
const client=createDceHttpClient({endpoint:issuer.origin,nodeId:local.nodeId,secret:local.authToken});
const state=await client.request('status');assert.equal(state.latest.revision,1);assert.equal(state.latest.digest,pins.digest);await floor.observe(state);
const ledger=await replica.load(1,pins.digest);assert.ok(ledger.nodes.some(n=>n.nodeId===local.nodeId&&n.coreAllowed&&!n.revoked));

// Reuse only the existing *local* backend's authorized OAuth adapter. The
// public bearer never reaches the backend and no local token leaves the host.
const backendPort=windows?29676:7676,baseUrl='http://127.0.0.1:'+backendPort;
const configDir=windows?path.join(process.env.LOCALAPPDATA,'CodasWindowsAgent','state-v3','backend'):path.join(os.homedir(),'.devspace');
const root=await realpath(path.join(os.homedir(),'Desktop'));
const authorized=windows?JSON.parse(await readFile(path.join(configDir,'config.jsonc'),'utf8')).workspaces.allowedRoots:readMacDevspaceRoots();
const normalized=value=>windows?path.resolve(value).toLowerCase():path.resolve(value);
assert.ok(authorized.some(value=>normalized(value)===normalized(root)),'Expected already approved Desktop root');
const authFile=path.join(configDir,'auth.json'),authStat=await lstat(authFile);
assert.ok(authStat.isFile()&&!authStat.isSymbolicLink());
const localOAuth=new DevSpaceLocalOAuth({baseUrl,ownerTokenPath:authFile});
let active=true,ready=false,preflightPassed=false,service,fixture,checkInFlight,transport,transportConnected=!wssMode;
const stop=()=>{active=false;};process.once('SIGTERM',stop);process.once('SIGINT',stop);
const deadline=Date.now()+300000;
const checkBackend=async()=>{if(!active||!preflightPassed||!transportConnected||Date.now()>=deadline||existsSync(stopMarker))return false;try{const r=await fetch(baseUrl+'/healthz',{redirect:'error',signal:AbortSignal.timeout(2500)}),h=await r.json();return active&&transportConnected&&r.ok&&h.ok===true&&h.name==='devspace';}catch{return false;}};
const getToken=()=>checkInFlight??(checkInFlight=localOAuth.accessToken().finally(()=>{checkInFlight=null;}));
const headers={'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2025-03-26'};
let sequence=0;
async function rpc(method,params,notification=false){
  const id=++sequence,body={jsonrpc:'2.0',...(notification?{}:{id}),method,params};
  const response=await localOAuth.authorizedFetch('/mcp',{method:'POST',headers,body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(8000)});
  assert.ok(response.ok,'Local DevSpace HTTP '+response.status);
  if(notification)return;
  const parsed=parseMcpResponseBody(response.headers.get('content-type'),Buffer.from(await response.arrayBuffer()));
  const value=Array.isArray(parsed)?parsed.find(x=>x.id===id):parsed;
  assert.equal(value?.id,id);assert.ok(value.result&&!value.error&&!value.result.isError,'Local DevSpace RPC failed');return value.result;
}
try {
  fixture=await mkdtemp(path.join(root,'CodasDceBetaFixture-'));
  const marker='codas-beta-'+label+'-'+randomUUID();await writeFile(path.join(fixture,'marker.txt'),marker+'\n',{flag:'wx',mode:0o600});
  await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'codas-beta-execution-preflight',version:'1'}});
  await rpc('notifications/initialized',{},true);
  const opened=await rpc('tools/call',{name:'open_workspace',arguments:{path:fixture,mode:'checkout'}});
  const result=opened.structuredContent??JSON.parse(opened.content[0].text);
  assert.equal(normalized(result.root),normalized(fixture));assert.ok(typeof result.workspace_id==='string');
  const read=await rpc('tools/call',{name:'read',arguments:{workspace_id:result.workspace_id,path:'marker.txt'}});
  assert.ok(JSON.stringify(read).includes(marker),'Real backend marker receipt mismatch');
  console.log(JSON.stringify({event:'real-devspace-preflight',device:label,ok:true,root:fixture}));preflightPassed=true;ready=true;
  const access=createPublicMcpAccess({issuer:issuer.origin,trustedKeys:new Map([[pins.keyId,pins.publicKeyPem]]),allowedSubjects:new Set([pins.subject]),statusReader:createOnlineTokenStatusReader({issuer:issuer.origin})});
  const supervisor=createDceNodeSupervisor({identity,client,replica,floor,localConsent:()=>active,runtimeReady:()=>ready&&transportConnected,renewWithinMs:18000});
  const guardedSupervisor={...supervisor,async step(){ready=await checkBackend();return supervisor.step();}};
  const devices=new DeviceRegistry();devices.register({id:local.nodeId,label,platform:process.platform,presence:'static',roots:[fixture]});
  const bindings=await new WorkspaceBindingStore().load();
  const runtime={localDeviceId:local.nodeId,devices,bindings,routing:new RoutingPolicy({devices,bindings}),catalog:{list:()=>[{id:local.nodeId,name:label,platform:process.platform,kind:'router'}]}};
  service=await startDceRouterService({identity,supervisor:guardedSupervisor,runtime,checkBackend,acceptance:{issuer:issuer.origin,transport:wssMode?'WSS':'HTTPS',label},config:{listenHost:'127.0.0.1',listenPort:pins.port,backendHost:'127.0.0.1',backendPort,backendTimeoutMs:15000,dcePublicAccess:access,dceLocalAccessToken:getToken,dceAuthorizePayload:createBetaExecutionPolicy({root:fixture,nodeId:local.nodeId,active:()=>active&&ready&&!existsSync(stopMarker)&&Date.now()<deadline})},intervalMs:1000});
  console.log(JSON.stringify({event:'router-listening',device:label,origin:service.origin,fixtureRoot:fixture}));
  if(wssMode){const {startBetaWssMember}=await import('../transport-comparison/wss-member.mjs');transport=startBetaWssMember({issuer:issuer.origin,nodeId:local.nodeId,secret:local.authToken,service,client,active:()=>active&&Date.now()<deadline&&!existsSync(stopMarker),proxy:process.env.HTTPS_PROXY,onState:state=>{const connected=state==='connected',changed=connected!==transportConnected;transportConnected=connected;console.log(JSON.stringify({event:'shared-wss',device:label,state}));if(changed&&active)void service.trigger('reconnect').catch(()=>{ready=false;});}});}
  let previous='',provedEpoch;
  while(active&&Date.now()<deadline&&!existsSync(stopMarker)){
    const s=service.status(),tag=s.role+'/'+s.epoch;
    if(tag!==previous){console.log(JSON.stringify({event:'role',device:label,role:s.role,epoch:s.epoch,reason:s.reason}));previous=tag;}
    if(s.mayServe&&s.epoch!==provedEpoch){
      try{const r=await fetch(service.origin+'/mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:1,method:'ping'}),signal:AbortSignal.timeout(12000)});if(r.status===401){provedEpoch=s.epoch;console.log(JSON.stringify({event:'core-anonymous-denied',device:label,epoch:s.epoch,status:r.status}));}}catch{}
    }
    await delay(900);
  }
} finally {
  active=false;await transport?.stop();await service?.stop();if(fixture)await rm(fixture,{recursive:true,force:true});console.log(JSON.stringify({event:'router-stopped',device:label}));
}
