import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {newNetworkIdentity,newNodeId} from '../../src/network-identity.js';
import {newDceRecoveryKeyPair} from '../../src/dce-recovery-envelope.js';
import {newDceOwnerSigningKeys,approveDceJournalRevision} from '../../src/dce-journal-approval.js';
import {parseWssMessage} from '../../src/dce-wss-protocol.js';

const root=fileURLToPath(new URL('../../',import.meta.url)),net=newNetworkIdentity(),a=net.coreNodeId,b=newNodeId(),ids=[a,b],owner=newDceOwnerSigningKeys(),keys=Object.fromEntries(ids.map(id=>[id,newDceRecoveryKeyPair()]));
const hash=v=>createHash('sha256').update(v).digest('hex'),secrets=Object.fromEntries(ids.map(id=>[id,randomBytes(32).toString('hex')])),publicToken=randomBytes(32).toString('hex');
const ledger={version:2,networkId:net.networkId,ownerId:net.ownerId,revision:1,nodes:ids.map((nodeId,i)=>({nodeId,label:'Fixture '+i,platform:i?'win32':'android',credentialHash:createHash('sha256').update(nodeId).digest('base64url'),coreAllowed:true,revoked:false}))};
const packet=approveDceJournalRevision({ledger,ownerPrivateKey:owner.privateKey,recipientPublicKeys:Object.fromEntries(ids.map(id=>[id,keys[id].publicKey]))});
const domain='https://dce.example.test',bindings={DCE_NETWORK_ID:net.networkId,DCE_OWNER_ID:net.ownerId,DCE_OWNER_PUBLIC_KEY:owner.publicKey,DCE_BOOTSTRAP_NODE_ID:a,DCE_PUBLIC_DOMAIN:domain,DCE_MCP_GATEWAY_ORIGIN:domain,DCE_MCP_GATEWAY_MODE:'shared-wss-v1',DCE_OAUTH_MODE:'independent-v1',DCE_OWNER_CONSENT_MODE:'cloudflare-access-v1',DCE_NODE_TOKEN_HASHES:JSON.stringify(Object.fromEntries(ids.map(id=>[id,hash(secrets[id])]))),FIXTURE_PUBLIC_TOKEN:publicToken};
for(const k of ['DCE_OAUTH_SIGNING_KEY','DCE_OAUTH_KEY_ID','DCE_OAUTH_OWNER_SUBJECT','DCE_OWNER_ACCESS_TEAM','DCE_OWNER_ACCESS_AUDIENCE','DCE_OWNER_ACCESS_IDENTITY','DCE_OAUTH_REDIRECT_ORIGINS'])bindings[k]='synthetic-fixture';
// Miniflare v5 accepts an explicit module manifest. Include only the static
// local dependency closure of the fixture Worker, not the entire repository.
const modules=[],visited=new Set();function addModule(file){if(visited.has(file))return;visited.add(file);const contents=readFileSync(file,'utf8');modules.push({type:'ESModule',path:file,contents});for(const match of contents.matchAll(/(?:\bfrom\s*|\bimport\s*)['"](\.[^'"\n]+)['"]/g))addModule(path.resolve(path.dirname(file),match[1]));}
addModule(path.join(root,'scripts/transport-comparison/runtime-fixture-worker.mjs'));
const options={name:'dce-wss-fixture',modules,modulesRoot:root,compatibilityDate:'2026-10-12',compatibilityFlags:['nodejs_compat'],bindings,durableObjects:{DCE_JOURNAL:{className:'CodasDceJournal',useSQLite:true},DCE_OAUTH_AUTHORITY:'FixtureOAuth'},cf:false,host:'127.0.0.1'};
import {randomUUID,generateKeyPairSync} from 'node:crypto';
import {mkdtemp,realpath,writeFile,mkdir,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {once,EventEmitter} from 'node:events';
import os from 'node:os';
import {ownerPlatformBindings} from '../shared/dce-owner-platforms.mjs';
import {startDceDesktopCandidate} from '../../src/dce-desktop-candidate.js';
import {startDceWssMember} from '../../src/dce-wss-member.js';
import {openDceObservationFloor} from '../../src/dce-observation-floor.js';
import {signWorkspaceGrant,workspaceGrantDigest} from '../../src/dce-workspace-grant.js';

// Real Worker, journal, signed file and desktop candidate. The native Windows
// UI, OAuth issuer and DevSpace process are represented by local fixtures.
const directory=await realpath(await mkdtemp(path.join(os.tmpdir(),'codas-tpn-')));
const workspace=path.join(directory,'project'),identity={networkId:net.networkId,ownerId:net.ownerId,nodeId:b};
const profile='workspace-lite-v1',expiresAt=Date.now()+120000;
const grant=signWorkspaceGrant({version:1,profile,...identity,issuer:domain,roots:[workspace],expiresAt},owner.privateKey);
const signedPins={[b]:{digest:workspaceGrantDigest(grant),expiresAt}};
const platforms=ownerPlatformBindings({profile:{...identity,ownerPublicKey:owner.publicKey},
  floor:{...identity,version:1,revision:ledger.revision,digest:packet.manifest.digest},ledger,packet,signedPins});
Object.assign(bindings,{
  DCE_WORKSPACE_TOOL_PROFILE:profile,DCE_WORKSPACE_OWNER_MODE:'owner-v2',
  DCE_OWNER_NODE_PLATFORMS:JSON.stringify(platforms),
  DCE_TPN_CLIENT:'desktop-v1',DCE_TPN_CONNECTOR:'plugin-v1',DCE_TPN_PROBE_HOST:new URL(domain).hostname,
  DCE_TPN_SIGNED_GRANT_PINS:JSON.stringify(signedPins)
});
const mf=new Miniflare(convertV4MiniflareOptions(options));
const deviceHeaders=id=>({authorization:'Bearer '+secrets[id],'x-codassol-installation-id':id});
const action=async(id,name,payload={},p)=>{const r=await mf.dispatchFetch(domain+'/v2/'+name,{method:'POST',headers:{...deviceHeaders(id),'content-type':'application/json'},body:JSON.stringify({payload,...(p?{packet:p}:{})})});assert.equal(r.status,200,name+' '+await r.clone().text());return (await r.json()).result;};
const call=(token=publicToken,body='{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"codas_dce_status","arguments":{}}}')=>mf.dispatchFetch(domain+'/mcp',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json','x-untrusted':'no'},body});
const frames=[],performed=[];
const compatibility=process.env.CODAS_TEST_SINGLE_READ_TARGET==='1';
const delivered=[];
let candidate,consent=true,joined=false,coreSocket;
const backend=createServer(async(req,res)=>{
  assert.equal(req.headers.authorization,'Bearer local-fixture');
  let raw='';for await(const chunk of req)raw+=chunk;
  const {params:{name,arguments:args},id}=JSON.parse(raw);
  assert.equal(args.device_id,undefined);
  if(name==='open_workspace')assert.equal(args.path,workspace);
  else assert.equal(args.workspace_id,'fixture');
  if(name==='read'){
    assert.equal(args.additional_files,undefined);
    delivered.push(args.path);
  }
  performed.push(name);
  const sc=name==='open_workspace'?{root:workspace,workspace_id:'fixture',instruction:'Keep local guidance.'}:
    name==='exec_command'?{running:true,session_id:77}:{result:'fixture'};
  res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
    jsonrpc:'2.0',id,result:{structuredContent:sc,content:[{type:'text',text:name==='open_workspace'?'Opened workspace fixture.\nKeep local guidance.':name==='read'?'text '+args.path:JSON.stringify(sc)}]}}));
});
const connect=async id=>{
  const res=await mf.dispatchFetch(domain+'/v2/connect',{headers:{...deviceHeaders(id),upgrade:'websocket'}});
  assert.equal(res.status,101);
  return res.webSocket;
};
const reads=[],http=[],changes=[],latency={};
let transport;
function openSocket(){
  const ws=new EventEmitter();
  ws.readyState=0;ws.bufferedAmount=0;
  void connect(b).then(peer=>{
    ws.send=data=>{
      if(data!=='ping'&&JSON.parse(data).type==='tpn-join'){
        assert.ok(!data.includes(workspace));
        const join=JSON.parse(data);
        assert.equal(join.readFiles,1);
        if(compatibility){delete join.readFiles;data=JSON.stringify(join);}
        joined=true;
      }
      if(data!=='ping'&&JSON.parse(data).type==='control-read')reads.push(JSON.parse(data).action);
      peer.send(data);
    };
    ws.close=ws.terminate=()=>{
      if(ws.readyState===3)return;
      ws.readyState=3;peer.close(1000,'fixture');ws.emit('close');
    };
    peer.addEventListener('message',({data})=>{
      if(data!=='pong'){
        const frame=parseWssMessage(data);
        assert.ok(!data.includes(publicToken));
        if(frame.type==='control-change')changes.push(frame.kind);
        if(!['ready','control-result','control-change'].includes(frame.type))frames.push(frame.type);
      }
      ws.emit('message',Buffer.from(data),false);
    });
    ws.readyState=1;ws.emit('open');peer.accept();
  });
  return ws;
}
const rpc=async(name,args,status=200,id=randomUUID())=>{
  const started=performance.now();
  const res=await call(publicToken,JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}}));
  const data=await res.json();
  assert.equal(res.status,status,JSON.stringify(data).slice(0,200));
  if(status!==200)return data;
  const sc=data.result.structuredContent;
  if(name==='open_workspace'){
    const text=data.result.content[0].text;
    assert.match(text,/^Opened workspace tpn_fixture\.\nKeep local guidance\./);
    assert.match(text,/Prefer read for one file/);
  }
  latency[name]=Math.round(performance.now()-started);
  assert.equal(sc.tpn_route,'direct');
  assert.ok(Number.isFinite(sc.tpn_gateway_ms));
  assert.ok(Number.isFinite(sc.tpn_journal_ms));
  assert.ok(Number.isFinite(sc.tpn_target_ms.total));
  assert.ok(Number.isFinite(sc.tpn_reserve_ms) && sc.tpn_reserve_ms>=0 && sc.tpn_reserve_ms<=sc.tpn_wss_ms);
  return sc;
};
try{
  await mf.ready;
  const listed=await call(publicToken,JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}}));
  const catalog=(await listed.json()).result.tools;
  assert.equal(catalog.length,8);
  assert.equal(catalog.find(t=>t.name==='read').inputSchema.properties.additional_files.maxItems,3);
  assert.equal(catalog.find(t=>t.name==='exec_command').annotations.readOnlyHint,false);
  await mkdir(workspace);
  await action(a,'bootstrap',{},packet);
  const coords={networkId:net.networkId,ownerId:net.ownerId,revision:1,digest:packet.manifest.digest};
  for(const id of ids)await action(id,'ack',{...coords,durable:true});
  const claim=await action(a,'acquire',{...coords,observedEpoch:0});
  assert.equal(claim.epoch,1);
  coreSocket=await connect(a);
  coreSocket.addEventListener('message',({data})=>{
    if(data!=='pong'&&JSON.parse(data).type!=='ready')frames.push('via-core');
  });
  coreSocket.accept();
  const open={path:workspace,device_id:b};
  assert.equal((await rpc('open_workspace',open,503)).error,'tpn_target_unavailable');
  const write=(name,data)=>writeFile(path.join(directory,name),JSON.stringify(data),{mode:0o600});
  const slot=createServer();slot.listen(0,'127.0.0.1');await once(slot,'listening');
  const port=slot.address().port;await new Promise(resolve=>slot.close(resolve));
  backend.listen(0,'127.0.0.1');await once(backend,'listening');
  await openDceObservationFloor({directory,identity,initialize:true});
  await write('dce-client.private.json',{version:1,mode:'local-router',transport:'shared-wss-v1',
    ...identity,endpoint:domain,publicIssuer:domain,ownerPublicKey:owner.publicKey,port,
    authToken:secrets[b],privateKey:keys[b].privateKey,executionRoots:[workspace],localConsent:true});
  const {publicKey}=generateKeyPairSync('ed25519');
  await write('dce-public-auth.json',{version:1,issuer:domain,keys:[{id:'fixture-key',
    publicKeyPem:publicKey.export({type:'spki',format:'pem'})}],allowedSubjects:['fixture-owner'],revocationMode:'online-v1'});
  await write('dce-workspace-grant.json',grant);
  candidate=await startDceDesktopCandidate({directory,fetchFn:(...args)=>{http.push(new URL(args[0]).pathname);return mf.dispatchFetch(...args);},
    connectTransport:opts=>transport=startDceWssMember({...opts,openSocket}),
    localRouter:{roots:[workspace],label:'Signed fixture',workspaceToolProfile:profile,remoteTaskMode:'remote-workspace-v1',
      hasConsent:()=>consent,backendPort:backend.address().port,accessToken:async()=> 'local-fixture',
      checkBackend:async()=>true,authorizePayload:async()=>consent}});
  for(let n=0;n<100&&!joined;n++)await delay(25);
  assert.ok(joined);
  for(let i=0;i<50&&candidate.status().coreRole!=='candidate';i++)await delay(25);
  assert.equal(candidate.status().coreRole,'candidate');
  const before=reads.length;
  const views=await Promise.all(Array.from({length:10},()=>candidate.readDisplayView()));
  assert.ok(views.every(v=>v.coreId===a));
  assert.deepEqual(reads.slice(before),['snapshot']);
  const leaderPresence=view=>view.devices.find(d=>d.id===a)?.presence;
  assert.equal(leaderPresence(views[0]),'unknown');
  const pong=new Promise(resolve=>coreSocket.addEventListener('message',({data})=>{if(data==='pong')resolve();}));
  coreSocket.send('ping');
  await Promise.race([pong,delay(1500).then(()=>{throw Error('auto-pong missing');})]);
  const seen=changes.filter(x=>x==='presence').length;
  await action(a,'renew',{claim});
  for(let i=0;i<50&&changes.filter(x=>x==='presence').length===seen;i++)await delay(20);
  assert.equal(changes.filter(x=>x==='presence').length,seen+1);
  assert.equal(leaderPresence(await candidate.readDisplayView()),'online');
  assert.deepEqual(reads.slice(before),['snapshot','snapshot']);
  const idle=[reads.length,http.length];
  await action(a,'renew',{claim});
  await delay(80);
  assert.ok(changes.includes('lease'));
  if(process.env.CODAS_IDLE_CHECK){
    for(let i=0;i<3;i++){
      await delay(11000);
      assert.equal((await candidate.readDisplayView()).coreId,a);
      assert.ok(await action(a,'renew',{claim}));
    }
    await delay(100);
    console.log(JSON.stringify({idleSeconds:33,controlReads:reads.length-idle[0],http:http.length-idle[1]}));
  }
  assert.equal((await candidate.readDisplayView()).coreId,a);
  assert.deepEqual([reads.length,http.length],idle);
  await assert.rejects(transport.controlRead('release',{claim}));
  assert.equal(await transport.controlRead('verify-state',{...coords,observedEpoch:1,claim}),false);
  assert.equal((await transport.controlRead('status')).leaderNodeId,a);
  await rpc('open_workspace',{...open,path:directory},403);
  await rpc('open_workspace',{...open,mode:'unsupported'},400);
  const {workspace_id,instruction}=await rpc('open_workspace',open);
  assert.match(instruction,/^Keep local guidance\./);
  assert.match(instruction,/Reuse the workspace_id/);
  assert.match(instruction,/independent read-only checks/);
  assert.match(instruction,/separate approval/);
  assert.match(instruction,/Prefer read for one file/);
  assert.match(instruction,/additional_files/);
  assert.equal(workspace_id,'tpn_fixture');
  await rpc('exec_command',{workspace_id:'fixture',cmd:'fixture'},403);
  const key=randomUUID(),cmd={workspace_id,cmd:'fixture'};
  await rpc('exec_command',cmd,200,key);
  await rpc('exec_command',cmd,409,key);
  await mf.unsafeEvictDurableObject('dce-wss-fixture','CodasDceJournal',{name:'codas-dce-v2-primary',webSockets:'hibernate'});
  await rpc('write_stdin',{workspace_id,session_id:77,chars:''});
  await rpc('read',{workspace_id,path:'README.md'});
  const mark=frames.length;
  const group={workspace_id,path:'a.txt',additional_files:[{path:'b.txt',limit:1},{path:'c.txt',offset:2}]};
  const groupId=randomUUID();
  const output=await rpc('read',group,200,groupId);
  assert.equal(output.tpn_read_mode,compatibility?'sequential':'single_frame');
  assert.deepEqual(output.files.map(r=>r.status),['ok','ok','ok']);
  assert.match(output.result,/text a\.txt[\s\S]*text b\.txt[\s\S]*text c\.txt/);
  await rpc('read',group,409,groupId);
  await rpc('read',{...group,additional_files:[{path:'../no.txt'}]},400);
  await rpc('read',{...group,additional_files:[{path:'d.txt'}]},409,groupId);
  assert.equal(frames.length-mark,compatibility?3:1);
  assert.deepEqual(delivered,['README.md','a.txt','b.txt','c.txt']);
  await rpc('apply_patch',{workspace_id,patch:'fixture'});
  await rpc('show_changes',{workspace_id});
  await write('dce-workspace-grant.json',{...grant,signature:'invalid'});
  await rpc('exec_command',cmd,403);
  assert.deepEqual(performed,['open_workspace','exec_command','write_stdin','read','read','read','read','apply_patch','show_changes']);
  assert.deepEqual(frames,Array(8+(compatibility?3:1)).fill('tpn-call'));
  assert.equal((await candidate.readNetworkView()).coreId,a);
  const takeover=Date.now();
  const expiry=process.env.CODAS_EXPIRE_LEASE==='1';
  if(expiry){coreSocket.close(1000,'lost leader');coreSocket=null;}
  else await action(a,'release',{claim});
  const deadline=takeover+(expiry?35000:3000);
  while(Date.now()<deadline&&!candidate.status().coreRunning)await delay(25);
  console.log(JSON.stringify({expiry,takeoverMs:Date.now()-takeover}));
  assert.ok(changes.includes('authority'));
  assert.ok(candidate.status().coreRunning);
  assert.equal((await candidate.readDisplayView()).coreId,b);
  if(process.env.CODAS_CORE_RENEW){
    const mark=http.length;
    await delay(14000);
    assert.equal(candidate.status().coreRunning,true);
    assert.deepEqual(http.slice(mark),['/v2/renew']);
  }
  console.log(JSON.stringify({latency,reads,http,changes}));
  console.log(JSON.stringify({result:'PASS',direct:frames.length,viaCore:0,performed}));
}finally{
  consent=false;
  await candidate?.stop();coreSocket?.close(1000,'done');
  backend.closeAllConnections();backend.close();await mf.dispose();
  await rm(directory,{recursive:true,force:true});
}
