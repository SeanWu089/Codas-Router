import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,unlink} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createServer} from 'node:net';
import {createHash,randomBytes} from 'node:crypto';
import {newNetworkIdentity,newNodeId} from '../src/network-identity.js';
import {newDceRecoveryKeyPair} from '../src/dce-recovery-envelope.js';
import {newDceOwnerSigningKeys,approveDceJournalRevision} from '../src/dce-journal-approval.js';
import {applyDceJournalAction} from '../src/dce-journal-transition.js';
import {openDceObservationFloor} from '../src/dce-observation-floor.js';
import {startDceDesktopCandidate} from '../src/dce-desktop-candidate.js';
import {createWindowsPrivateDirectoryAdapter} from '../clients/windows/runtime/network-state-acl.mjs';
import {setTimeout as sleep} from 'node:timers/promises';

test('desktop candidate starts only from a private explicit profile and automatically replaces expired Core',{timeout:180000},async t=>{
  const root=await mkdtemp(path.join(process.platform==='win32'?process.cwd():os.tmpdir(),'dce-client-'));
  let directory=root,verifyPrivateDirectory,candidate;
  t.after(async()=>{await candidate?.stop();await rm(root,{recursive:true,force:true});});
  if(process.platform==='win32'){
    directory=path.join(root,'CodasWindowsNetworkPreview','network-v2');
    verifyPrivateDirectory=createWindowsPrivateDirectoryAdapter({environment:{...process.env,LOCALAPPDATA:root},appFolder:'CodasWindowsNetworkPreview',batchRead:true});
    await verifyPrivateDirectory(directory,{create:true});
  }
  const net=newNetworkIdentity(),a=net.coreNodeId,b=newNodeId(),identity={networkId:net.networkId,ownerId:net.ownerId,nodeId:b};
  const owner=newDceOwnerSigningKeys(),keys=Object.fromEntries([a,b].map(id=>[id,newDceRecoveryKeyPair()]));
  const memberToken=randomBytes(32).toString('hex'),authToken=randomBytes(32).toString('hex');
  const ledger={version:2,networkId:net.networkId,ownerId:net.ownerId,revision:1,nodes:[a,b].map((nodeId,i)=>({nodeId,label:'Synthetic '+i,platform:i?'win32':'darwin',credentialHash:createHash('sha256').update(i?memberToken:'source').digest('base64url'),coreAllowed:true,revoked:false}))};
  const packet=approveDceJournalRevision({ledger,ownerPrivateKey:owner.privateKey,recipientPublicKeys:{[a]:keys[a].publicKey,[b]:keys[b].publicKey}});
  const config={networkId:net.networkId,ownerId:net.ownerId,ownerPublicKey:owner.publicKey,bootstrapNodeId:a,domain:'https://dce.example.test'};
  const coords={networkId:net.networkId,ownerId:net.ownerId,revision:1,digest:packet.manifest.digest};
  let state,now=1000000,online=true,requests=0;
  const hash=x=>createHash('sha256').update(x).digest('hex');
  const request=(actor,action,payload={},p)=>{const token=randomBytes(32).toString('hex'),r=applyDceJournalAction({state,actor,action,payload,packet:p,config,now,newToken:token,newTokenHash:hash(token),presentedTokenHash:payload.claim?hash(payload.claim.fencingToken):undefined});state=r.state;return r.result;};
  assert.equal(request(a,'bootstrap',{},packet),true);assert.equal(request(a,'ack',{...coords,durable:true}),true);
  const source=request(a,'acquire',{...coords,observedEpoch:0});assert.equal(source.epoch,1);
  const fetchFn=async(url,opts)=>{requests++;assert.equal(opts.headers.authorization,'Bearer '+authToken);assert.equal(opts.headers['x-codassol-installation-id'],b);assert.equal(opts.redirect,'error');if(!online)throw Error('Offline');const {payload,packet}=JSON.parse(opts.body);return Response.json({result:request(b,new URL(url).pathname.split('/').at(-1),payload,packet)});};
  const options={directory,verifyPrivateDirectory,fetchFn,clock:()=>now};
  assert.equal(await startDceDesktopCandidate(options),null);assert.equal(requests,0);
  const server=createServer();await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});const port=server.address().port;await new Promise(r=>server.close(r));
  const filename=path.join(directory,'dce-client.private.json');
  const profile={version:1,localConsent:true,...identity,endpoint:'https://dce.example.test',authToken,ownerPublicKey:owner.publicKey,privateKey:keys[b].privateKey,port};
  await writeFile(filename,JSON.stringify({...profile,localConsent:false}),{mode:0o600});await assert.rejects(startDceDesktopCandidate(options),/configuration/);
  await writeFile(filename,JSON.stringify(profile));await assert.rejects(startDceDesktopCandidate(options),{code:'ENOENT'});assert.equal(requests,0);
  const floor=await openDceObservationFloor({...options,identity,initialize:true});
  const conflict=path.join(directory,'router.json');await writeFile(conflict,'{}',{mode:0o600});await assert.rejects(startDceDesktopCandidate(options),/Conflicting/);await unlink(conflict);
  candidate=await startDceDesktopCandidate(options);assert.equal(candidate.status().coreRole,'candidate');assert.equal(candidate.status().coreRunning,false);assert.equal(candidate.status().executionEnabled,false);
  const probe=token=>fetch('http://127.0.0.1:'+port+'/_codassol/network/member',{headers:{authorization:'Bearer '+token,connection:'close'},signal:AbortSignal.timeout(30000)});
  assert.equal((await probe(memberToken)).status,503);
  now+=31000; // No release or manual selection: the desktop timer must elect.
  const deadline=Date.now()+90000;while(!candidate.status().coreRunning&&Date.now()<deadline)await sleep(200);
  assert.equal(candidate.status().coreEpoch,2);assert.equal(request(a,'verify',{claim:source}),false);assert.equal((await floor.load()).epoch,2);
  let reply=await probe(memberToken);assert.equal(reply.status,200);assert.equal((await reply.json()).coreNodeId,b);assert.equal((await probe('invalid')).status,401);
  assert.equal((await fetch('http://127.0.0.1:'+port+'/mcp')).status,403);
  online=false;while(candidate.status().coreRunning&&Date.now()<deadline)await sleep(200);assert.equal(candidate.status().coreRunning,false);
  await candidate.stop();candidate=null;
});
