import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,readFile,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {newNetworkIdentity,newNodeId} from '../src/network-identity.js';
import {newDceRecoveryKeyPair} from '../src/dce-recovery-envelope.js';
import {newDceOwnerSigningKeys,approveDceJournalRevision} from '../src/dce-journal-approval.js';
import {openDceLocalJournal} from '../src/dce-local-journal.js';
import {openDceObservationFloor} from '../src/dce-observation-floor.js';
import {openDceTargetExecutor} from '../src/dce-target-executor.js';
import {dceTaskSubmission} from '../src/dce-task-identity.js';
import {createDceWorkspaceToolPolicy} from '../src/dce-workspace-tool-policy.js';
import {DCE_WORKSPACE_PROFILE} from '../src/dce-workspace-tools.js';
import {createDceRemoteTaskBroker,createDceRemoteTaskReceiver} from '../src/dce-remote-task-broker.js';
import {createDceRemoteWorkspaceDispatch} from '../src/dce-remote-workspace-dispatch.js';
import {DeviceRegistry} from '../src/device-registry.js';
import {WorkspaceBindingStore} from '../src/workspace-bindings.js';
import {RoutingPolicy} from '../src/routing-policy.js';
import {WebSocket,WebSocketServer} from 'ws';
import {once} from 'node:events';

test('non-Core target executes bounded local workspace work through independent task start; replay and stale authority denied',{skip:process.platform==='win32'},async t=>{
  const root=await realpath(await mkdtemp(path.join(tmpdir(),'codas-target-')));let journal,target;
  t.after(async()=>{await target?.close();journal?.close();await rm(root,{recursive:true,force:true});});
  const n=newNetworkIdentity(),a=n.coreNodeId,b=newNodeId(),identity={networkId:n.networkId,ownerId:n.ownerId,nodeId:b};
  const ids=[a,b],keys=Object.fromEntries(ids.map(id=>[id,newDceRecoveryKeyPair()])),owner=newDceOwnerSigningKeys(),secrets=Object.fromEntries(ids.map(id=>[id,randomBytes(32).toString('hex')]));
  const ledger={version:2,networkId:n.networkId,ownerId:n.ownerId,revision:1,nodes:ids.map((nodeId,i)=>({nodeId,label:'Fixture '+i,platform:'darwin',credentialHash:randomBytes(32).toString('base64url'),coreAllowed:true,revoked:false}))};
  const packet=approveDceJournalRevision({ledger,ownerPrivateKey:owner.privateKey,recipientPublicKeys:Object.fromEntries(ids.map(id=>[id,keys[id].publicKey]))});
  const authority=path.join(root,'authority'),stateDir=path.join(root,'state'),workspace=path.join(root,'workspace');
  await Promise.all([authority,stateDir,workspace].map(p=>mkdir(p,{mode:0o700})));
  let now=1000000,consent=true,effects=0;
  journal=openDceLocalJournal({directory:authority,ownerPublicKey:owner.publicKey,initialLedger:ledger,initialPacket:packet,domain:'https://fixture.example.test',deviceSecrets:secrets,clock:()=>now});
  const act=(id,action,payload={})=>journal.request({actor:id,secret:secrets[id],action,payload});
  const coords={networkId:n.networkId,ownerId:n.ownerId,revision:packet.manifest.revision,digest:packet.manifest.digest};
  assert.equal(act(a,'ack',{...coords,durable:true}),true);const claim=act(a,'acquire',{...coords,observedEpoch:0});assert.equal(claim.epoch,1);
  const floor=await openDceObservationFloor({directory:stateDir,identity,initialize:true});
  const policy=await createDceWorkspaceToolPolicy({profile:DCE_WORKSPACE_PROFILE,nodeId:b,roots:[workspace],active:()=>consent,authorizeNative:async()=>consent});
  const marker=path.join(workspace,'marker.txt');
  const prepareLocal=async payload=>async()=>{
    effects++;const {name,arguments:args}=payload.params;let value;
    if(name==='open_workspace')value={workspace_id:'target-fixture',root:workspace,agents_files:[{path:'AGENTS.md',content:'x'.repeat(80000)}]};
    else if(name==='exec_command'){
      assert.equal(args.cmd,'fixture-command');await promisify(execFile)(process.execPath,['-e',"require('fs').appendFileSync('marker.txt','target\\n')"],{cwd:workspace});value={exit_code:0,result:'executed'};
    }else if(name==='read')value={result:await readFile(path.join(workspace,args.path),'utf8')};
    else throw Error('Unexpected fixture tool');
    return {jsonrpc:'2.0',id:payload.id,result:{structuredContent:value}};
  };
  target=await openDceTargetExecutor({identity,directory:stateDir,initialize:true,client:{nodeId:b,request:async(...args)=>act(b,...args)},floor,policy,localConsent:()=>consent,prepareLocal,clock:()=>now});
  const peer={networkId:n.networkId,nodeId:a,epoch:1};
  // Real loopback WebSockets; synthetic enrolled peer identities and local
  // SQLite Witness. This is not the production TLS/authentication boundary.
  const sockets=new Map(),clients=[];const server=new WebSocketServer({host:'127.0.0.1',port:0});
  t.after(async()=>{for(const s of clients)s.terminate();for(const s of server.clients)s.terminate();await new Promise(r=>server.close(r));});
  await once(server,'listening');
  const broker=createDceRemoteTaskBroker({networkId:n.networkId,clock:()=>now,readRoute:()=>{const s=act(a,'status');return s?.leaderNodeId?{nodeId:s.leaderNodeId,epoch:s.epoch,revision:s.latest.revision,digest:s.latest.digest}:null;},findSocket:id=>sockets.get(id),authorizeSubmission:async({submission})=>{const accepted=act(a,'task-submit',{...coords,observedEpoch:1,claim,submission});return accepted?.digest===submission.digest;}});
  const receiver=createDceRemoteTaskReceiver({identity,executor:target,active:()=>clients[1]?.readyState===WebSocket.OPEN,clock:()=>now});
  for(const id of ids){const incoming=once(server,'connection'),ws=new WebSocket('ws://127.0.0.1:'+server.address().port);clients.push(ws);const [remote]=await incoming;await once(ws,'open');sockets.set(id,remote);remote.on('message',raw=>broker.receive(remote,raw.toString()));remote.on('close',()=>broker.close(remote));}
  clients[1].on('message',async raw=>{const reply=await receiver(raw.toString());if(reply&&clients[1].readyState===WebSocket.OPEN)clients[1].send(reply);});
  const transfer=x=>broker.dispatch(sockets.get(a),{...x,expiresAt:now+20000});
  function task(name,args){return {id:randomUUID(),networkId:n.networkId,targetNodeId:b,coreNodeId:a,epoch:1,revision:1,ledgerDigest:coords.digest,expiresAt:now+120000,payload:JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:args}})};}
  function submit(x){const submission=dceTaskSubmission(x);assert.deepEqual(act(a,'task-submit',{...coords,observedEpoch:1,claim,submission}),submission);return x;}
  const open=submit(task('open_workspace',{path:workspace,device_id:b}));assert.equal((await target.execute(open,peer)).state,'completed');
  const command=submit(task('exec_command',{workspace_id:'target-fixture',cmd:'fixture-command'}));
  assert.equal((await target.execute(command,{...peer,nodeId:b})).state,'denied');
  assert.equal((await target.execute(command,peer)).state,'completed');
  assert.equal((await target.execute(command,peer)).state,'completed');assert.equal(await readFile(marker,'utf8'),'target\n');
  const read=submit(task('read',{workspace_id:'target-fixture',path:'marker.txt'}));assert.equal(JSON.parse((await target.execute(read,peer)).result).result.structuredContent.result,'target\n');
  const remoteCommand={...task('exec_command',{workspace_id:'target-fixture',cmd:'fixture-command'}),expiresAt:now+20000};
  assert.equal((await broker.dispatch(sockets.get(b),remoteCommand)).state,'denied');
  assert.equal((await transfer(remoteCommand)).state,'completed');
  assert.equal((await transfer(remoteCommand)).state,'completed');
  assert.equal(await readFile(marker,'utf8'),'target\ntarget\n');
  const remoteRead=await transfer(task('read',{workspace_id:'target-fixture',path:'marker.txt'}));
  assert.equal(JSON.parse(remoteRead.result).result.structuredContent.result,'target\ntarget\n');
  const devices=new DeviceRegistry();devices.register({id:a,platform:'darwin',presence:'static',roots:[stateDir]});devices.register({id:b,platform:'darwin',presence:'static',roots:[workspace]});
  const bindings=await new WorkspaceBindingStore().load(),runtime={localDeviceId:a,devices,bindings,routing:new RoutingPolicy({devices,bindings})};
  const grant=Object.freeze({fixture:true});
  const dispatch=createDceRemoteWorkspaceDispatch({identity:{networkId:n.networkId,nodeId:a},runtime,readRoute:()=>({nodeId:a,epoch:1,revision:1,digest:coords.digest}),authorizePublic:async context=>context===grant,dispatchTask:async(task,context)=>context===grant?broker.dispatch(sockets.get(a),task):{state:'denied'},clock:()=>now});
  const rpc=(name,args)=>({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:args}});
  assert.equal((await dispatch(rpc('open_workspace',{path:workspace,device_id:b}),{})).state,'denied');
  const routedOpen=await dispatch(rpc('open_workspace',{path:workspace,device_id:b}),grant);assert.equal(routedOpen.state,'completed');assert.equal(routedOpen.message.result.structuredContent.agents_files[0].content.length,80000);
  const workspaceId=routedOpen.message.result.structuredContent.workspace_id;assert.equal(bindings.get(workspaceId).deviceId,b);
  assert.equal((await dispatch(rpc('exec_command',{workspace_id:workspaceId,cmd:'fixture-command'}),grant)).state,'completed');
  const routedRead=await dispatch(rpc('read',{workspace_id:workspaceId,path:'marker.txt'}),grant);assert.equal(routedRead.message.result.structuredContent.result,'target\ntarget\ntarget\n');
  assert.equal((await dispatch(rpc('read',{workspace_id:'unbound',path:'marker.txt'}),grant)).state,'denied');
  const outside=submit(task('open_workspace',{path:root,device_id:b}));assert.equal((await target.execute(outside,peer)).state,'denied');
  const stale=submit(task('exec_command',{workspace_id:'target-fixture',cmd:'fixture-command'}));
  consent=false;assert.equal((await target.execute(stale,peer)).state,'denied');consent=true;
  now+=31000;assert.equal(act(b,'ack',{...coords,durable:true}),true);assert.equal(act(b,'acquire',{...coords,observedEpoch:1}).epoch,2);
  assert.notEqual((await target.execute(stale,peer)).state,'completed');assert.equal(effects,8);assert.equal(await readFile(marker,'utf8'),'target\ntarget\ntarget\n');
});
