// End-to-end opt-in product composition in the local Cloudflare runtime.
// Synthetic issuer/credentials and local fixture DevSpace, never production.
import assert from 'node:assert/strict';
import {randomBytes,randomUUID,createHash,generateKeyPairSync,sign} from 'node:crypto';
import {EventEmitter,once} from 'node:events';
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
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
import {openDceObservationFloor} from '../../src/dce-observation-floor.js';
import {startDceDesktopCandidate} from '../../src/dce-desktop-candidate.js';
import {startDceWssMember} from '../../src/dce-wss-member.js';
import {DCE_WORKSPACE_PROFILE} from '../../src/dce-workspace-tools.js';

const repo=fileURLToPath(new URL('../../',import.meta.url)),root=await realpath(await mkdtemp(path.join(tmpdir(),'codas-product-remote-')));
const net=newNetworkIdentity(),a=net.coreNodeId,b=newNodeId(),ids=[a,b],owner=newDceOwnerSigningKeys(),keys=Object.fromEntries(ids.map(id=>[id,newDceRecoveryKeyPair()]));
const hash=v=>createHash('sha256').update(v).digest('hex'),secrets=Object.fromEntries(ids.map(id=>[id,randomBytes(32).toString('hex')]));
const issuer='https://dce.example.test',signing=generateKeyPairSync('ed25519'),kid='fixture-key-remote',subject='fixture-owner',jti=randomUUID(),seconds=Math.floor(Date.now()/1000);
const b64=o=>Buffer.from(JSON.stringify(o)).toString('base64url'),head=b64({alg:'EdDSA',typ:'at+jwt',kid}),claims=b64({iss:issuer,aud:issuer+'/mcp',sub:subject,jti,iat:seconds,nbf:seconds,exp:seconds+3600,scope:'mcp:invoke'}),signed=head+'.'+claims,token=signed+'.'+sign(null,Buffer.from(signed),signing.privateKey).toString('base64url');
const ledger={version:2,networkId:net.networkId,ownerId:net.ownerId,revision:1,nodes:ids.map((nodeId,i)=>({nodeId,label:'Fixture '+i,platform:'darwin',credentialHash:randomBytes(32).toString('base64url'),coreAllowed:true,revoked:false}))};
const packet=approveDceJournalRevision({ledger,ownerPrivateKey:owner.privateKey,recipientPublicKeys:Object.fromEntries(ids.map(id=>[id,keys[id].publicKey]))});
const bindings={DCE_NETWORK_ID:net.networkId,DCE_OWNER_ID:net.ownerId,DCE_OWNER_PUBLIC_KEY:owner.publicKey,DCE_BOOTSTRAP_NODE_ID:a,DCE_PUBLIC_DOMAIN:issuer,DCE_MCP_GATEWAY_ORIGIN:issuer,DCE_MCP_GATEWAY_MODE:'shared-wss-v1',DCE_REMOTE_TASK_MODE:'remote-workspace-v1',DCE_WORKSPACE_TOOL_PROFILE:DCE_WORKSPACE_PROFILE,DCE_OAUTH_MODE:'independent-v1',DCE_OWNER_CONSENT_MODE:'cloudflare-access-v1',DCE_NODE_TOKEN_HASHES:JSON.stringify(Object.fromEntries(ids.map(id=>[id,hash(secrets[id])]))),FIXTURE_PUBLIC_TOKEN:token,FIXTURE_TOKEN_STATUS:JSON.stringify({issuer,resource:issuer+'/mcp',subject,tokenId:jti})};
for(const k of ['DCE_OAUTH_SIGNING_KEY','DCE_OAUTH_KEY_ID','DCE_OAUTH_OWNER_SUBJECT','DCE_OWNER_ACCESS_TEAM','DCE_OWNER_ACCESS_AUDIENCE','DCE_OWNER_ACCESS_IDENTITY','DCE_OAUTH_REDIRECT_ORIGINS'])bindings[k]='synthetic-fixture';
const modules=[],visited=new Set();function addModule(file){if(visited.has(file))return;visited.add(file);const contents=readFileSync(file,'utf8');modules.push({type:'ESModule',path:file,contents});for(const match of contents.matchAll(/(?:\bfrom\s*|\bimport\s*)['"](\.[^'"\n]+)['"]/g))addModule(path.resolve(path.dirname(file),match[1]));}
addModule(path.join(repo,'scripts/transport-comparison/runtime-fixture-worker.mjs'));
const mf=new Miniflare(convertV4MiniflareOptions({name:'dce-remote-workspace-fixture',modules,modulesRoot:repo,compatibilityDate:'2026-10-12',compatibilityFlags:['nodejs_compat'],bindings,durableObjects:{DCE_JOURNAL:{className:'CodasDceJournal',useSQLite:true},DCE_OAUTH_AUTHORITY:'FixtureOAuth'},cf:false,host:'127.0.0.1'}));
const candidates=new Map(),backends=[],workspaces=new Map(),effects=new Map(ids.map(id=>[id,0])),consent=new Map(ids.map(id=>[id,true]));
const fetchAuthority=(url,opts)=>mf.dispatchFetch(url,opts);
const action=async(id,name,payload={},p)=>{const r=await fetchAuthority(issuer+'/v2/'+name,{method:'POST',headers:{authorization:'Bearer '+secrets[id],'x-codassol-installation-id':id,'content-type':'application/json'},body:JSON.stringify({payload,...(p?{packet:p}:{})})});assert.equal(r.status,200,name);return (await r.json()).result;};
// Adapt only the socket API to workerd's in-process WebSocket object. All
// protocol, native candidate, Router, grant and target receipt code is real.
function openSocket(url,options){
  const emitter=new EventEmitter();let socket,closed=false;emitter.readyState=0;emitter.bufferedAmount=0;
  const close=()=>{if(closed)return;closed=true;emitter.readyState=3;try{socket?.close(1000,'closed');}catch{}queueMicrotask(()=>emitter.emit('close'));};
  emitter.close=close;emitter.terminate=close;emitter.send=message=>{if(closed||emitter.readyState!==1)throw Error('socket not open');socket.send(message);};
  void(async()=>{try{const https=new URL(url);https.protocol='https:';const response=await fetchAuthority(https.href,{headers:{...options.headers,upgrade:'websocket'}});if(response.status!==101)throw Error('upgrade refused');socket=response.webSocket;if(closed){socket.accept();socket.close(1000,'closed');return;}socket.addEventListener('message',event=>emitter.emit('message',Buffer.from(event.data),false));socket.addEventListener('close',close);socket.addEventListener('error',close);emitter.readyState=1;socket.accept();}catch{close();}})();return emitter;
}
async function freePort(){const s=createServer();s.listen(0,'127.0.0.1');await once(s,'listening');const port=s.address().port;await new Promise(r=>s.close(r));return port;}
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
  await privateFile('dce-client.private.json',{version:1,mode:'local-router',transport:'shared-wss-v1',remoteTaskMode:'remote-workspace-v1',localConsent:true,...identity,endpoint:issuer,publicIssuer:issuer,authToken:secrets[id],ownerPublicKey:owner.publicKey,privateKey:keys[id].privateKey,port,executionRoots:[workspace]});
  await privateFile('dce-public-auth.json',{version:1,issuer,keys:[{id:kid,publicKeyPem:signing.publicKey.export({type:'spki',format:'pem'})}],allowedSubjects:[subject],revocationMode:'online-v1'});
  const grant=signWorkspaceGrant({version:1,profile:DCE_WORKSPACE_PROFILE,...identity,issuer,roots:[workspace],expiresAt:Date.now()+600000},owner.privateKey);
  if(id===b)await privateFile('dce-workspace-grant.json',grant);
  const candidate=await startDceDesktopCandidate({directory:dir,fetchFn:fetchAuthority,localRouter:{label:'Fixture '+id,roots:[workspace],workspaceToolProfile:DCE_WORKSPACE_PROFILE,...(id===a?{workspaceGrant:grant}:{}),backendPort:backend.address().port,hasConsent:()=>consent.get(id),checkBackend:async()=>true,accessToken:async()=> 'local-fixture',authorizePayload:async()=>consent.get(id)},connectTransport:opts=>startDceWssMember({...opts,openSocket})});
  candidates.set(id,candidate);return candidate;
}
const wait=async(fn,label,timeout=20000)=>{const end=Date.now()+timeout;while(Date.now()<end){const v=await fn();if(v)return v;await sleep(100);}throw Error('Timeout: '+label);};
const rpc=async(name,args,publicToken=token)=>{const started=performance.now(),r=await fetchAuthority(issuer+'/mcp',{method:'POST',headers:{authorization:'Bearer '+publicToken,'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:args}})});return {status:r.status,body:await r.json(),ms:Math.round(performance.now()-started)};};
try{
  await mf.ready;assert.equal(await action(a,'bootstrap',{},packet),true);
  const ca=await setup(a);await wait(()=>ca.status().coreRunning,'A Core');const cb=await setup(b);
  await wait(async()=>{const r=await rpc('codassol_list_devices',{});return r.status===200&&r.body.result?.structuredContent?.devices?.some(d=>d.id===b&&d.status==='online');},'B listed online');
  assert.equal(cb.status().coreRunning,false);
  const open=await rpc('open_workspace',{device_id:b,path:workspaces.get(b)});assert.equal(open.status,200,JSON.stringify(open.body));assert.equal(open.body.result.structuredContent.workspace_id,'ws-'+b);
  const cmd=await rpc('exec_command',{workspace_id:'ws-'+b,cmd:'fixture-append'});assert.equal(cmd.status,200,JSON.stringify(cmd.body));assert.equal(effects.get(a),0);assert.equal(effects.get(b),1);
  const read=await rpc('read',{workspace_id:'ws-'+b,path:'marker.txt'});assert.equal(read.status,200,JSON.stringify(read.body));assert.equal(read.body.result.structuredContent.result,'worked\n');
  const unauthorized=await rpc('exec_command',{workspace_id:'ws-'+b,cmd:'fixture-append'},'wrong');assert.equal(unauthorized.status,401);assert.equal(effects.get(b),1);
  const outside=await rpc('open_workspace',{device_id:b,path:root});assert.notEqual(outside.status,200);assert.equal(effects.get(b),1);
  consent.set(b,false);const revoked=await rpc('exec_command',{workspace_id:'ws-'+b,cmd:'fixture-append'});assert.notEqual(revoked.status,200);assert.equal(effects.get(b),1);
  console.log(JSON.stringify({passed:true,actualWorker:true,actualDesktopCandidate:true,actualRouter:true,actualReceipt:true,localFixtureBackend:true,nonCoreEffects:effects.get(b),coreEffects:effects.get(a),latency_ms:{open:open.ms,exec:cmd.ms,read:read.ms},limitations:'workerd in-process socket adapter, synthetic owner OAuth and local fixture DevSpace; no WAN or physical Windows/Mac install'}));
}finally{await Promise.allSettled([...candidates.values()].map(c=>c.stop()));for(const s of backends){s.closeAllConnections();await new Promise(r=>s.close(r));}await mf.dispose();await rm(root,{recursive:true,force:true});}
