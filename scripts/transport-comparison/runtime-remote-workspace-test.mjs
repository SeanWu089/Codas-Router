import {reviewInChrome} from '../../src/dce-owner-chrome.js';
import {OWNER_GRANT_UNTIL_REVOKED} from '../../src/dce-owner-authorization.js';
import {parseMcpResponseBody} from '../../src/mcp-routing.js';
// End-to-end opt-in product composition in the local Cloudflare runtime.
// Synthetic issuer/credentials and disposable workspace, never production.
import assert from 'node:assert/strict';
import {randomBytes,randomUUID,createHash,generateKeyPairSync,createPrivateKey,sign} from 'node:crypto';
import {EventEmitter,once} from 'node:events';
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {directoryAccess} from '../../clients/macos/runtime/directory-access.mjs';
import {EventEmitter as ProbeChild} from 'node:events';
import {personalContext} from '../../clients/macos/runtime/personal-context.mjs';
import {createRequire} from 'node:module';
import {mkdtemp,mkdir,writeFile,readFile,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {newNetworkIdentity,newNodeId} from '../../src/network-identity.js';
import {newDceRecoveryKeyPair} from '../../src/dce-recovery-envelope.js';
import {newDceOwnerSigningKeys,approveDceJournalRevision} from '../../src/dce-journal-approval.js';
import {signWorkspaceGrant} from '../../src/dce-workspace-grant.js';
import {createNativeOwnerGateway} from '../../src/dce-native-owner-gateway.js';
import {createOwnerAuthorizationStore} from '../../src/dce-owner-authorization-store.js';
import {openDceObservationFloor} from '../../src/dce-observation-floor.js';
import {startDceDesktopCandidate} from '../../src/dce-desktop-candidate.js';
import {startDceWssMember} from '../../src/dce-wss-member.js';
import {DCE_WORKSPACE_PROFILE} from '../../src/dce-workspace-tools.js';

import {fixtureDevice} from './tpn-fixture-device.mjs';
const nativeRelay=process.env.CODAS_TEST_NATIVE_RELAY==='1';
const tpn=process.env.CODAS_TEST_TPN==='1';
let device,frames=0,viaCore=0;
const repo=fileURLToPath(new URL('../../',import.meta.url)),root=await realpath(await mkdtemp(path.join(tmpdir(),'codas-product-remote-')));
const net=newNetworkIdentity(),a=net.coreNodeId,b=newNodeId(),ids=[a,b],owner=newDceOwnerSigningKeys(),keys=Object.fromEntries(ids.map(id=>[id,newDceRecoveryKeyPair()]));
const hash=v=>createHash('sha256').update(v).digest('hex'),secrets=Object.fromEntries(ids.map(id=>[id,randomBytes(32).toString('hex')]));
const issuer='https://dce.example.test',signing=generateKeyPairSync('ed25519'),kid='fixture-key-remote',subject='fixture-owner',jti=randomUUID(),seconds=Math.floor(Date.now()/1000);
const b64=o=>Buffer.from(JSON.stringify(o)).toString('base64url'),head=b64({alg:'EdDSA',typ:'at+jwt',kid}),claims=b64({iss:issuer,aud:issuer+'/mcp',sub:subject,jti,iat:seconds,nbf:seconds,exp:seconds+3600,scope:'mcp:invoke'}),signed=head+'.'+claims,token=signed+'.'+sign(null,Buffer.from(signed),signing.privateKey).toString('base64url');
const ledger={version:2,networkId:net.networkId,ownerId:net.ownerId,revision:1,nodes:ids.map((nodeId,i)=>({nodeId,label:'Fixture '+i,platform:'darwin',credentialHash:randomBytes(32).toString('base64url'),coreAllowed:true,revoked:false}))};
const packet=approveDceJournalRevision({ledger,ownerPrivateKey:owner.privateKey,recipientPublicKeys:Object.fromEntries(ids.map(id=>[id,keys[id].publicKey]))});
const nativeCore=process.env.CODAS_TEST_MAC_CORE==='1',target=nativeCore?a:b;
const bindings={DCE_NETWORK_ID:net.networkId,DCE_OWNER_ID:net.ownerId,DCE_OWNER_PUBLIC_KEY:owner.publicKey,DCE_BOOTSTRAP_NODE_ID:a,DCE_PUBLIC_DOMAIN:issuer,DCE_MCP_GATEWAY_ORIGIN:issuer,DCE_MCP_GATEWAY_MODE:'shared-wss-v1',DCE_REMOTE_TASK_MODE:'remote-workspace-v1',DCE_WORKSPACE_TOOL_PROFILE:DCE_WORKSPACE_PROFILE,DCE_OAUTH_MODE:'independent-v1',DCE_OWNER_CONSENT_MODE:'cloudflare-access-v1',DCE_NODE_TOKEN_HASHES:JSON.stringify(Object.fromEntries(ids.map(id=>[id,hash(secrets[id])]))),FIXTURE_PUBLIC_TOKEN:token,FIXTURE_TOKEN_STATUS:JSON.stringify({issuer,resource:issuer+'/mcp',subject,tokenId:jti})};
for(const k of ['DCE_OAUTH_SIGNING_KEY','DCE_OAUTH_KEY_ID','DCE_OAUTH_OWNER_SUBJECT','DCE_OWNER_ACCESS_TEAM','DCE_OWNER_ACCESS_AUDIENCE','DCE_OWNER_ACCESS_IDENTITY','DCE_OAUTH_REDIRECT_ORIGINS'])bindings[k]='synthetic-fixture';
import {createOwnerGateway} from '../../src/dce-owner-gateway.js';
import {prepareNativeRootReview} from '../../src/dce-native-root-review.js';
const team='https://fixture-team.cloudflareaccess.com',audience='a'.repeat(64),identity='fixture-owner';
const access=generateKeyPairSync('rsa',{modulusLength:2048}),jwk={...access.publicKey.export({format:'jwk'}),kid:'fixture-access-key',alg:'RS256',use:'sig'};
const enc=x=>Buffer.from(JSON.stringify(x)).toString('base64url'),now=Math.floor(Date.now()/1000),unsigned=enc({alg:'RS256',kid:jwk.kid})+'.'+enc({iss:team,aud:[audience],type:'app',email:'fixture@example.test',sub:identity,iat:now,nbf:now,exp:now+600}),assertion=unsigned+'.'+sign('RSA-SHA256',Buffer.from(unsigned),access.privateKey).toString('base64url');
if(process.env.CODAS_TEST_OWNER_V2==='1')Object.assign(bindings,{
  DCE_WORKSPACE_OWNER_MODE:'owner-v2',DCE_OWNER_NODE_PLATFORMS:JSON.stringify({[target]:process.platform}),
  DCE_OWNER_ACCESS_TEAM:team,DCE_OWNER_ACCESS_AUDIENCE:audience,DCE_OWNER_ACCESS_IDENTITY:identity
});
const plugin=process.env.CODAS_TEST_PLUGIN==='1';
if(plugin)bindings.DCE_TPN_CONNECTOR='plugin-v1';
const full=plugin||process.env.CODAS_TEST_DESKTOP==="1";
if(full)bindings.DCE_TPN_CLIENT="desktop-v1";
const probe=process.env.CODAS_TEST_PUBLIC_PROBE==='1',probes=[];
if(probe){assert.ok(!tpn);bindings.DCE_TPN_PROBE_HOST=new URL(issuer).hostname;}
const modules=[],visited=new Set();function addModule(file){if(visited.has(file))return;visited.add(file);const contents=readFileSync(file,'utf8');modules.push({type:'ESModule',path:file,contents});for(const match of contents.matchAll(/(?:\bfrom\s*|\bimport\s*)['"](\.[^'"\n]+)['"]/g))addModule(path.resolve(path.dirname(file),match[1]));}
addModule(path.join(repo,tpn?'scripts/transport-comparison/tpn-fixture-worker.mjs':'scripts/transport-comparison/runtime-fixture-worker.mjs'));
const mf=new Miniflare(convertV4MiniflareOptions({name:'dce-remote-workspace-fixture',modules,modulesRoot:repo,compatibilityDate:'2026-10-12',compatibilityFlags:['nodejs_compat'],bindings,durableObjects:{DCE_JOURNAL:{className:'CodasDceJournal',useSQLite:true},DCE_OAUTH_AUTHORITY:'FixtureOAuth'},outboundService:async req=>req.url===team+'/cdn-cgi/access/certs'?Response.json({keys:[jwk]}):new Response(null,{status:403}),cf:false,host:'127.0.0.1'}));
import {DevSpaceLocalOAuth} from '../../src/devspace-local-auth.js';
const mac=process.env.CODAS_TEST_MAC_RUNTIME;
let managed,accessGate;
const candidates=new Map(),backends=[],workspaces=new Map(),effects=new Map(ids.map(id=>[id,0])),consent=new Map(ids.map(id=>[id,true]));
// Run the same real worker/router/receipt path with a V2 target grant.
const v2=process.env.CODAS_TEST_OWNER_V2==='1';
const ownerKey=createPrivateKey({key:Buffer.from(owner.privateKey,'base64url'),type:'pkcs8',format:'der'});
const signer={publicKey:async()=>owner.publicKey,sign:async bytes=>sign(null,bytes,ownerKey).toString('base64url')};
const fetchAuthority=(url,opts)=>mf.dispatchFetch(url,opts);
let gateway,offline=false;
let approved=false;
const nativeOwner=createNativeOwnerGateway({issuer,ownerPublicKey:owner.publicKey,signer,confirm:async()=>approved,
  authenticatedFetch:(url,options)=>fetchAuthority(url,{...options,headers:{...options.headers,'cf-access-jwt-assertion':assertion}})});
const action=async(id,name,payload={},p)=>{const r=await fetchAuthority(issuer+'/v2/'+name,{method:'POST',headers:{authorization:'Bearer '+secrets[id],'x-codassol-installation-id':id,'content-type':'application/json'},body:JSON.stringify({payload,...(p?{packet:p}:{})})});assert.equal(r.status,200,name);return (await r.json()).result;};
// Adapt only the socket API to workerd's in-process WebSocket object. All
// protocol, native candidate, Router, grant and target receipt code is real.
let latestSocket,fault,missedReady=0,failedOpen=0;
function openSocket(url,options){
  const injected=fault;fault=undefined;
  if(injected==='create'){failedOpen++;throw Error('fixture socket unavailable');}
  const emitter=new EventEmitter();let socket,closed=false;emitter.readyState=0;emitter.bufferedAmount=0;
  latestSocket=emitter;
  const destination=options.headers['x-codassol-installation-id'];
  const close=()=>{if(closed)return;closed=true;emitter.readyState=3;try{socket?.close(1000,'closed');}catch{}queueMicrotask(()=>emitter.emit('close'));};
  emitter.close=close;emitter.terminate=close;emitter.send=message=>{if(closed||emitter.readyState!==1)throw Error('socket not open');socket.send(message);};
  void(async()=>{try{if(injected==='silent')await sleep(350);const https=new URL(url);https.protocol='https:';const response=await fetchAuthority(https.href,{headers:{...options.headers,upgrade:'websocket'}});if(response.status!==101)throw Error('upgrade refused');socket=response.webSocket;if(closed){socket.accept();socket.close(1000,'closed');return;}socket.addEventListener('message',event=>{
    if(injected==='silent'&&event.data!=='pong'&&JSON.parse(event.data).type==='ready'){missedReady++;return;}
    if((tpn||probe)&&event.data!=='pong'){
      const msg=JSON.parse(event.data);
      if(msg.type==='tpn-call'){assert.equal(destination,target);frames++;}
      if(msg.type==='request'||msg.type==='target-task')viaCore++;
    }
    emitter.emit('message',Buffer.from(event.data),false);
  });socket.addEventListener('close',close);socket.addEventListener('error',close);emitter.readyState=1;emitter.emit('open');socket.accept();}catch{close();}})();return emitter;
}
async function freePort(){const s=createServer();s.listen(0,'127.0.0.1');await once(s,'listening');const port=s.address().port;await new Promise(r=>s.close(r));return port;}
let chromeReview;
async function browserReview(scope,draft){
  let page;
  const openBrowser=async url=>{
    const id=url.split('/').pop();
    const jwt={'cf-access-jwt-assertion':assertion};
    const visit=(headers={})=>fetchAuthority(issuer+'/authorize/workspace-owner/v2/visit',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify({id})});
    assert.notEqual((await fetchAuthority(url)).status,200);
    const html=await fetchAuthority(url,{headers:jwt});
    assert.equal(html.status,200);
    assert.match(await html.text(),/Owner 身份已验证/);
    assert.notEqual((await visit({origin:issuer})).status,200);
    assert.notEqual((await visit({...jwt,origin:'https://foreign.example.test'})).status,200);
    const poll=()=>visit({...jwt,origin:issuer});
    assert.equal((await (await poll()).json()).result.published,false);
    page=(async()=>{
      for(let i=0;i<100;i++){
        await sleep(20);
        const r=await poll();
        assert.equal(r.status,200);
        if((await r.json()).result.published){
          assert.notEqual((await poll()).status,200);
          return;
        }
      }
      throw Error('Browser publication timeout');
    })();
  };
  const decision=await reviewInChrome({scope,draft,secret:secrets[scope.identity.nodeId],signer,fetchFn:fetchAuthority,
    confirm:async()=>approved,openBrowser,interval:20,stillValid:async()=>true});
  await page;
  return decision;
}
async function setup(id){
  const identity={networkId:net.networkId,ownerId:net.ownerId,nodeId:id},dir=path.join(root,id),workspace=path.join(root,'workspace-'+id);await mkdir(dir,{mode:0o700});await mkdir(workspace,{mode:0o700});workspaces.set(id,workspace);
  const marker=path.join(workspace,'marker.txt');await writeFile(marker,'');
  const backend=createServer(async(req,res)=>{
    if(req.headers.authorization!=='Bearer local-fixture'){res.writeHead(401).end();return;}
    let raw='';for await(const c of req)raw+=c;const rpc=JSON.parse(raw);let value;
    if(rpc.params.name==='open_workspace'){assert.equal(rpc.params.arguments.path,workspace);assert.equal(rpc.params.arguments.device_id,undefined);value={workspace_id:'ws-'+id,root:workspace};}
    else if(rpc.params.name==='exec_command'){assert.equal(rpc.params.arguments.workspace_id,'ws-'+id);assert.equal(rpc.params.arguments.cmd,'fixture-append');effects.set(id,effects.get(id)+1);await writeFile(marker,'worked\n',{flag:'a'});value={exit_code:0,result:'worked'};}
    else if(rpc.params.name==='read'){assert.equal(rpc.params.arguments.workspace_id,'ws-'+id);assert.equal(rpc.params.arguments.path,'marker.txt');value={result:await readFile(marker,'utf8')};}
    else {res.writeHead(400).end();return;}
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:rpc.id,result:{content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value}}));
  });backend.listen(0,'127.0.0.1');await once(backend,'listening');backends.push(backend);
  const port=await freePort(),privateFile=(name,value)=>writeFile(path.join(dir,name),JSON.stringify(value),{mode:0o600});
  await openDceObservationFloor({directory:dir,identity,initialize:true});
  if(nativeCore||probe&&id===target){
    assert.ok(mac&&v2&&id===target);
    await privateFile('mac-enrollment.private.json',{nodeId:id,authToken:secrets[id],privateKey:keys[id].privateKey});
    await privateFile('dce-client.private.json',{version:1,mode:'local-router',transport:'shared-wss-v1',localConsent:true,...identity,endpoint:issuer,publicIssuer:issuer,ownerPublicKey:owner.publicKey,port,executionRoots:[dir],enrollmentFile:'mac-enrollment.private.json'});
  }else{
    await privateFile('dce-client.private.json',{version:1,mode:'local-router',transport:'shared-wss-v1',...(nativeRelay?{}:{remoteTaskMode:'remote-workspace-v1'}),...(v2&&id===b?{workspaceAuthorizationMode:'owner-v2'}:{}),localConsent:true,...identity,endpoint:issuer,publicIssuer:issuer,authToken:secrets[id],ownerPublicKey:owner.publicKey,privateKey:keys[id].privateKey,port,executionRoots:[workspace]});
  }
  await privateFile('dce-public-auth.json',{version:1,issuer,keys:[{id:kid,publicKeyPem:signing.publicKey.export({type:'spki',format:'pem'})}],allowedSubjects:[subject],revocationMode:'online-v1'});
  const grant=signWorkspaceGrant({version:1,profile:DCE_WORKSPACE_PROFILE,...identity,issuer,roots:[workspace],expiresAt:Date.now()+600000},owner.privateKey);
  if(id===b)await privateFile('dce-workspace-grant.json',grant); // prove V2 never falls back to V1
  let ownerAuthorization;
  if(v2&&id===target){
    const state=await action(a,'status');
    await action(id,'ack',{networkId:net.networkId,ownerId:net.ownerId,revision:1,digest:state.latest.digest,durable:true});
    const scope={identity,issuer,platform:process.platform,ownerPublicKey:owner.publicKey};
    const store=createOwnerAuthorizationStore({directory:dir,...scope});
    gateway=createOwnerGateway({...scope,store,secret:secrets[id],fetchFn:(...args)=>{
      if(offline)throw Error('Fixture offline');
      return fetchAuthority(...args);
    }});
    const draft=prepareNativeRootReview({...scope,paths:[workspace],home:root});
    await gateway.submit(draft.request);
    assert.equal(await gateway.latestDigest(),null);
    const sessionURL=issuer+'/authorize/workspace-owner/v2/session';
    assert.notEqual((await fetchAuthority(sessionURL)).status,200);
    assert.equal((await fetchAuthority(sessionURL,{headers:{'cf-access-jwt-assertion':assertion}})).status,200);
    const denied=await fetchAuthority(issuer+'/authorize/workspace-owner/v2/pending',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
    assert.notEqual(denied.status,200);
    const review={...scope,home:root,draft,readCurrentDraft:async()=>draft,expiresAt:Date.now()+600000};
    await assert.rejects(nativeOwner.approve(review));
    assert.equal(await gateway.latestDigest(),null);
    approved=true;
    chromeReview=d=>browserReview(scope,d);
    let decision=nativeCore?await chromeReview(draft):await nativeOwner.approve(review);
    if(nativeCore){
      assert.deepEqual(await gateway.sync([workspace]),decision);
      const other=path.join(root,'sibling');
      await mkdir(other);
      const add=prepareNativeRootReview({...scope,paths:[workspace,other],home:root});
      const expanded=await chromeReview(add);
      assert.equal(expanded.decision.operation,'replace');
      assert.deepEqual(await gateway.sync([workspace,other]),expanded);
      const swap=prepareNativeRootReview({...scope,paths:[other],home:root});
      const narrowed=await chromeReview(swap);
      assert.equal(narrowed.decision.operation,'renew');
      assert.deepEqual(await gateway.sync([other]),narrowed);
      decision=await chromeReview(prepareNativeRootReview({...scope,paths:[workspace],home:root}));
      assert.equal(decision.decision.operation,'replace');
      assert.deepEqual(decision.decision.roots,[workspace]);
    }
    if(nativeCore)assert.equal(decision.decision.expiresAt,OWNER_GRANT_UNTIL_REVOKED);
    assert.deepEqual(await gateway.sync([workspace]),decision);
    const reopened=createOwnerAuthorizationStore({directory:dir,...scope});
    assert.deepEqual(await reopened.load(),decision);
    ownerAuthorization=gateway;
  }
  let backendPort=backend.address().port, accessToken=async()=> 'local-fixture',checkBackend=async()=>true;
  if(mac&&id===target){
    assert.ok(v2);
    const {startManagedBackend}=await import(path.join(mac,'managed-backend.mjs'));
    backendPort=await freePort();
    managed=await startManagedBackend({stateDir:path.join(root,'mac-state'),root:workspace,port:backendPort});
    const oauth=new DevSpaceLocalOAuth({baseUrl:'http://127.0.0.1:'+backendPort,ownerTokenPath:managed.authFile});
    accessToken=()=>oauth.accessToken();
    checkBackend=async()=>{await managed.check();return true;};
    await writeFile(path.join(workspace,'dce-owner-gateway.js'),readFileSync(path.join(repo,'src/dce-owner-gateway.js')));
  }
  if(nativeCore||(probe||tpn)&&id===target){
    if(probe&&!nativeCore)accessGate=directoryAccess([workspace]);
    await mkdir(path.join(root,'.agents/skills/demo'),{recursive:true});
    await writeFile(path.join(root,'.agents/skills/demo/SKILL.md'),'---\nname: demo\ndescription: test\n---\nfixture-only');
    await writeFile(path.join(root,'.agents/skills/demo/private.txt'),'private');
  }
  if(tpn&&id===target){
    assert.ok(mac&&v2);
    if(!nativeCore)accessGate=directoryAccess([workspace]);
    device=await fixtureDevice({identity,issuer,ownerPublicKey:owner.publicKey,workspace,store:gateway.store,
      active:()=>consent.get(id)&&!offline,accessToken,backendPort,checkBackend,native:async()=>!accessGate||await accessGate.admit(100),
      context:personalContext({home:root,parseYaml:createRequire(path.join(mac,'devspace/package.json'))('yaml').parse})});
  }
  const candidate=await startDceDesktopCandidate({directory:dir,fetchFn:fetchAuthority,localRouter:{...(nativeRelay?{remoteTaskMode:'remote-workspace-v1'}:{}),...(probe?{noteProbe:n=>probes.push(n)}:{}),label:'Fixture '+id,roots:[workspace],workspaceToolProfile:DCE_WORKSPACE_PROFILE,...(nativeCore||probe&&id===target?{nativeOwnerSelection:true,personalContext:personalContext({home:root,parseYaml:createRequire(path.join(mac,'devspace/package.json'))('yaml').parse})}:id===a?{workspaceGrant:grant}:{}),...(ownerAuthorization?{ownerAuthorization}:{}),backendPort,hasConsent:()=>consent.get(id),checkBackend,accessToken,authorizePayload:async()=>consent.get(id)&&(!accessGate||await accessGate.admit(100))},connectTransport:opts=>startDceWssMember({...opts,openSocket,...(tpn&&id===target?{tpnReceiverFactory:device}:{})})});
  candidates.set(id,candidate);return candidate;
}
const wait=async(fn,label,timeout=20000)=>{const end=Date.now()+timeout;while(Date.now()<end){const v=await fn();if(v)return v;await sleep(100);}throw Error('Timeout: '+label);};
const rpc=async(name,args,publicToken=token,operation)=>{const started=performance.now(),r=await fetchAuthority(issuer+'/mcp',{method:'POST',headers:{...(operation&&!plugin?{'x-codas-operation':operation}:{}),accept:'application/json, text/event-stream','mcp-protocol-version':'2025-11-25',authorization:'Bearer '+publicToken,'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:plugin&&operation?operation.split('.')[1]:randomUUID(),method:'tools/call',params:{name,arguments:args}})});return {status:r.status,body:parseMcpResponseBody(r.headers.get('content-type'),Buffer.from(await r.arrayBuffer())),ms:Math.round(performance.now()-started)};};
try{
  await mf.ready;assert.equal(await action(a,'bootstrap',{},packet),true);
  const ca=await setup(a);await wait(()=>ca.status().coreRunning,'A Core');if(!nativeCore){const cb=await setup(b);
  await wait(async()=>{const r=await rpc('codas_list_devices',{});return r.status===200&&r.body.result?.structuredContent?.devices?.some(d=>d.id===b&&d.status==='online');},'B listed online');
  assert.equal(cb.status().coreRunning,false);}
  if(nativeCore){
    const stalled=new ProbeChild();
    stalled.kill=()=>{};
    stalled.send=()=>{}; // An outstanding system prompt never answers the IPC check.
    accessGate=directoryAccess([workspaces.get(target)],{launch:()=>stalled,timeout:5000});
    // A desktop caller needs an explicit checkout and operation. Otherwise
    // the request is rejected at the gateway before reaching the prompt.
    const desktop=full&&!plugin;
    const before=frames;
    const denied=await rpc('open_workspace',{device_id:target,path:workspaces.get(target),
      ...(desktop?{mode:'checkout'}:{})},token,desktop?Date.now()+'.'+randomUUID():undefined);
    assert.equal(denied.status,403);
    if(probe&&full)assert.equal(frames-before,1);
    assert.equal(accessGate.status(),'pending');
    await managed.check();
    assert.equal(ca.status().coreRunning,true);
    accessGate.close();
    accessGate=directoryAccess([workspaces.get(target)]);
  }
  if(full){
    const {execFileSync}=await import('node:child_process');
    const git=(...args)=>execFileSync('git',args,{cwd:workspaces.get(target),stdio:'pipe'});
    git('init','-q');
    git('-c','user.name=Fixture','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','--allow-empty','-qm','fixture');
    const op=()=>Date.now()+'.'+randomUUID();
    const direct=async(name,args,id=op(),expected=200)=>{
      const r=await rpc(name,args,token,id);
      assert.equal(r.status,expected,JSON.stringify([name,r.status,r.body]).slice(0,220));
      if(expected!==200)return;
      const sc=r.body.result?.structuredContent;
      assert.equal(sc?.tpn_route,'direct',JSON.stringify(r.body).slice(0,200));
      assert.ok(!r.body.result.isError);
      return sc;
    };
    const via=viaCore;
    const open=await direct('open_workspace',{path:workspaces.get(target),mode:'checkout',device_id:target});
    const workspace_id=open.workspace_id;
    if(plugin){
      assert.ok(workspace_id.startsWith('tpn_'));
      assert.match((await direct('read',{workspace_id,path:'~/.agents/skills/demo/SKILL.md'})).result,/fixture-only/);
      assert.equal((await rpc('read',{workspace_id,path:'README.md'},'bad')).status,401);
      await direct('exec_command',{workspace_id:'tpn_invalid',cmd:'false'},op(),403);
    }
    const patch={workspace_id,patch:'*** Begin Patch\n*** Add File: mod.txt\n+test\n*** End Patch'};
    const receipt=op();
    await direct('apply_patch',patch,receipt);
    await direct('apply_patch',patch,receipt,409);
    await direct('read',{workspace_id,path:'../outside'},op(),403);
    assert.equal((await direct('read',{workspace_id,path:'mod.txt'})).result.trim(),'test');
    if(plugin&&nativeCore){
      // Run against the packaged DevSpace version. No multi-file support
      // or internal module imports are needed from that dependency.
      await writeFile(path.join(workspaces.get(target),'sample.txt'),'skip-me\nsecond-line\nlast-line\n');
      const group={workspace_id,path:'mod.txt',additional_files:[
        {path:'sample.txt',offset:2,limit:1},{path:'absent.txt'}
      ]};
      const before=frames,readId=op();
      const collected=await direct('read',group,readId);
      if(probe)assert.equal(frames-before,1);
      assert.equal(collected.tpn_read_mode,'single_frame');
      assert.deepEqual(collected.files.map(f=>f.status),['ok','ok','read_failed']);
      assert.match(collected.result,/test[\s\S]*second-line/);
      assert.doesNotMatch(collected.result,/skip-me|last-line/);
      await direct('read',group,readId,409);
      await direct('read',{...group,additional_files:[{path:'../outside'}]},op(),400);
      if(probe)assert.equal(frames-before,1);
    }else if(nativeCore){
      await direct('read',{workspace_id,path:'mod.txt',additional_files:[{path:'mod.txt'}]},op(),400);
    }
    const cmd={workspace_id,cmd:'printf once >> proof.txt'},id=op();
    assert.equal((await direct('exec_command',cmd,id)).exit_code,0);
    await direct('exec_command',{...cmd,cmd:'echo changed'},id,409);
    const tty=await direct('exec_command',{workspace_id,cmd:'stty size; read -t 25 value; stty size',tty:true,columns:80,rows:24,yield_time_ms:300});
    assert.match(tty.result,/24 80/);
    const old=latestSocket;old.terminate();
    await wait(()=>latestSocket!==old&&candidates.get(target).status().transportConnected,'target reconnected');
    await sleep(600);
    await direct('exec_command',cmd,id,409);
    const resized=await direct('write_stdin',{workspace_id,session_id:tty.session_id,chars:'ok\n',columns:119,rows:37,yield_time_ms:1000});
    assert.match(resized.result,/37 119/);
    assert.equal((await direct('read',{workspace_id,path:'proof.txt'})).result.trim(),'once');
    await direct('show_changes',{workspace_id});
    await direct('apply_patch',{workspace_id,patch:'*** Begin Patch\n*** Delete File: mod.txt\n*** End Patch'});
    await assert.rejects(readFile(path.join(workspaces.get(target),'mod.txt')),{code:'ENOENT'});
    await direct('open_workspace',{device_id:target,path:root,mode:'checkout'},op(),403);
    if(nativeCore)await chromeReview(null);else await nativeOwner.revoke(target);
    await direct('exec_command',cmd,op(),403);
    assert.equal(await readFile(path.join(workspaces.get(target),'proof.txt'),'utf8'),'once');
    assert.equal(viaCore,via);
    console.log(JSON.stringify({passed:true,nativeCore,frames,reconnect:true,pty:true,duplicateDenied:true,revoked:true}));
  }else{
  const oldRelay=viaCore;
  const open=await rpc('open_workspace',{device_id:target,path:workspaces.get(target),...(probe?{mode:'checkout'}:{})});assert.equal(open.status,200,JSON.stringify(open.body));const wid=open.body.result.structuredContent.workspace_id;
  assert.ok(wid);
  if(nativeCore||tpn){
    assert.equal(open.body.result.structuredContent.skills[0]?.name,'demo');
    const skill=await rpc('read',{workspace_id:wid,path:'~/.agents/skills/demo/SKILL.md'});
    assert.match(JSON.stringify(skill.body),/fixture-only/);
    assert.notEqual((await rpc('read',{workspace_id:wid,path:'~/.agents/skills/demo/private.txt'})).status,200);
    const tty=await rpc('exec_command',{workspace_id:wid,cmd:'stty size; read -t 8 value; stty size',tty:true,columns:80,rows:24,yield_time_ms:300});
    assert.match(JSON.stringify(tty.body),/24 80/);
    const resized=await rpc('write_stdin',{workspace_id:wid,session_id:tty.body.result.structuredContent.session_id,chars:'ok\n',rows:37,columns:119,yield_time_ms:1000});
    assert.match(JSON.stringify(resized.body),/37 119/);
  }
  if(probe){
    await writeFile(path.join(workspaces.get(target),'README.md'),'a\nb\nprobe-read\nd\n');
    const args={workspace_id:wid,path:'README.md',offset:3,limit:2};
    assert.equal((await rpc('read',args,'bad')).status,401);
    const r=await rpc('read',args);
    assert.match(JSON.stringify(r.body),/probe-read/);
    const c=await rpc('exec_command',{workspace_id:wid,cmd:'printf TPN_OK'});
    assert.match(JSON.stringify(c.body),/TPN_OK/);
    for(const x of [r,c]){
      const sc=x.body.result.structuredContent;
      assert.equal(sc.tpn_route,'direct');
      for(const field of ['tpn_gateway_ms','tpn_oauth_ms','tpn_wss_ms'])assert.ok(Number.isFinite(sc[field])&&sc[field]>=0);
    }
    assert.deepEqual(probes,['read','command']);
  }
  if(probe&&!nativeCore){
    assert.equal(open.body.result.structuredContent.tpn_route,'direct');
    assert.equal(frames,3);assert.equal(viaCore,oldRelay);
    assert.equal(candidates.get(target).status().coreRunning,false);
    assert.equal((await rpc('open_workspace',{device_id:target,path:root,mode:'checkout'})).status,403);
    await nativeOwner.revoke(target);
    assert.equal((await rpc('read',{workspace_id:wid,path:'README.md',offset:3,limit:2})).status,403);
    assert.deepEqual(probes,['read','command']);
    console.log(JSON.stringify({passed:true,nativeCore,open:open.ms,relay:viaCore-oldRelay,probes}));
  }else{
  const command=mac?"printf 'worked\n' >> marker.txt":'fixture-append';
  if(mac){
    const patch=await rpc('apply_patch',{workspace_id:wid,patch:'*** Begin Patch\n*** Update File: dce-owner-gateway.js\n@@\n+// local integration check\n import {createDceHttpClient} from \'./dce-http-client.js\';\n*** End Patch'});
    assert.equal(patch.status,200,JSON.stringify(patch.body).slice(0,300));
    assert.ok((await readFile(path.join(workspaces.get(target),'dce-owner-gateway.js'),'utf8')).startsWith('// local integration check'));
  }
  const cmd=await rpc('exec_command',{workspace_id:wid,cmd:command});assert.equal(cmd.status,200,JSON.stringify(cmd.body));assert.equal(effects.get(a),0);
  const verifyEffect=async()=>assert.equal(await readFile(path.join(workspaces.get(target),'marker.txt'),'utf8'),'worked\n');
  await verifyEffect();
  const read=await rpc('read',{workspace_id:wid,path:'marker.txt'});assert.equal(read.status,200,JSON.stringify(read.body));assert.ok(JSON.stringify(read.body.result).includes('worked'));
  if(tpn||nativeCore&&process.env.CODAS_TEST_STRESS==='1'){
    const times=[],recovery=[],beforeFrames=frames,beforeCore=viaCore;
    for(let i=0;i<20;i++){
      if(!tpn&&(i===5||i===15)){
        const old=latestSocket,started=performance.now();
        fault=i===5?'silent':'create';
        old.terminate();
        await wait(()=>!ca.status().coreRunning,'connection loss');
        await wait(()=>latestSocket!==old&&ca.status().coreRunning,'resume');
        recovery.push(Math.round(performance.now()-started));
      }
      const file='cycle-'+i+'.txt';
      const run=async(name,args)=>{
        const r=await rpc(name,{workspace_id:wid,...args});
        assert.equal(r.status,200,JSON.stringify({i,name,status:r.status}));
        assert.ok(r.body.result&&!r.body.result.isError,JSON.stringify({i,name}));
        times.push(r.ms);
        return r.body.result.structuredContent;
      };
      await run('apply_patch',{patch:'*** Begin Patch\n*** Add File: '+file+'\n+before\n*** End Patch'});
      await run('apply_patch',{patch:'*** Begin Patch\n*** Update File: '+file+'\n@@\n-before\n+after\n*** End Patch'});
      assert.equal((await run('read',{path:file})).result.trim(),'after');
      const out=await run('exec_command',{cmd:'cat '+file});
      assert.equal(out.exit_code,0);
      assert.equal(out.result.split(String.fromCharCode(10))[0],'after');
      await run('apply_patch',{patch:'*** Begin Patch\n*** Delete File: '+file+'\n*** End Patch'});
      await assert.rejects(readFile(path.join(workspaces.get(target),file)),{code:'ENOENT'});
    }
    if(tpn){
      assert.equal(frames-beforeFrames,100);assert.equal(viaCore,beforeCore);
      console.log(JSON.stringify({tpnStats:true,nativeCore,frames:frames-beforeFrames,viaCore:viaCore-beforeCore,times}));
    }else{assert.equal(missedReady,1);assert.equal(failedOpen,1);}
    times.sort((a,b)=>a-b);
    console.log(JSON.stringify({stress:times.length,missedReady,failedOpen,p50:times[49],p95:times[94],max:times[99],recovery}));
  }
  if(tpn){
    const count=frames;
    assert.equal((await rpc('read',{workspace_id:'unknown',path:'marker.txt'})).status,403);
    assert.equal(frames,count);
    assert.equal(candidates.get(target).status().coreRunning,nativeCore);
  }
  const unauthorized=await rpc('exec_command',{workspace_id:wid,cmd:command},'wrong');assert.equal(unauthorized.status,401);await verifyEffect();
  const outside=await rpc('open_workspace',{device_id:target,path:root});assert.notEqual(outside.status,200);await verifyEffect();
  if(v2){
    const digest=await gateway.latestDigest();
    offline=true;
    const unavailable=await rpc('exec_command',{workspace_id:wid,cmd:command});assert.notEqual(unavailable.status,200);await verifyEffect();
    offline=false;
    approved=false;
    await assert.rejects(nativeOwner.revoke(target));
    assert.equal(await gateway.latestDigest(),digest);
    approved=true;
    const decision=nativeCore?await chromeReview(null):await nativeOwner.revoke(target);
    if(probe){
      assert.equal((await rpc('read',{workspace_id:wid,path:'README.md',offset:3,limit:2})).status,403);
      assert.deepEqual(probes,['read','command']);
    }
    const stale=await rpc('exec_command',{workspace_id:wid,cmd:command});assert.notEqual(stale.status,200);await verifyEffect();
    assert.deepEqual(await gateway.sync([workspaces.get(target)]),decision);
    const revoked=await rpc('exec_command',{workspace_id:wid,cmd:command});assert.notEqual(revoked.status,200);await verifyEffect();
    assert.equal((await rpc('codas_list_devices',{})).status,200);
  }
  consent.set(target,false);const revoked=await rpc('exec_command',{workspace_id:wid,cmd:command});assert.notEqual(revoked.status,200);await verifyEffect();
  console.log(JSON.stringify({passed:true,nativeCore,nativeRelay,ownerV2Target:v2,actualWorker:true,actualDesktopCandidate:true,actualRouter:true,actualReceipt:!tpn,localFixtureBackend:!mac,verifiedMarkerWrites:1,coreEffects:effects.get(a),latency_ms:{open:open.ms,exec:cmd.ms,read:read.ms},limitations:'workerd in-process socket adapter, synthetic owner OAuth, synthetic Access JWKS and disposable workspace; no WAN or physical Windows/Mac install'}));
  }
  }
}finally{accessGate?.close();await Promise.allSettled([...candidates.values()].map(c=>c.stop()));await managed?.close();for(const s of backends){s.closeAllConnections();await new Promise(r=>s.close(r));}await mf.dispose();await rm(root,{recursive:true,force:true});}
