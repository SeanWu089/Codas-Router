import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,readdir,rm,realpath} from 'node:fs/promises';
import {createHash,randomBytes} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {existingDceSelection,selectionFolder} from '../src/dce-existing-state.js';
import {newNetworkIdentity} from '../src/network-identity.js';
import {newDceOwnerSigningKeys,approveDceJournalRevision} from '../src/dce-journal-approval.js';
import {newDceRecoveryKeyPair} from '../src/dce-recovery-envelope.js';
import {createWindowsPrivateDirectoryAdapter} from '../clients/windows/runtime/network-state-acl.mjs';

async function fixture(t){
  const localAppData=await realpath(await mkdtemp(path.join(process.platform==='win32'?process.cwd():os.tmpdir(),'dce-selection-')));
  t.after(()=>rm(localAppData,{recursive:true,force:true}));
  const folder='CodasDceBeta20000101',directory=path.join(localAppData,folder,'network-v2');
  const verifyPrivateDirectory=appFolder=>process.platform==='win32'?
    createWindowsPrivateDirectoryAdapter({environment:{...process.env,LOCALAPPDATA:localAppData},appFolder,isolatedBeta:true,batchRead:true}):
    async(dir,{create})=>{assert.equal(dir,path.join(localAppData,appFolder,'network-v2'));if(create)await mkdir(dir,{recursive:true,mode:0o700});};
  await verifyPrivateDirectory(folder)(directory,{create:true});
  const net=newNetworkIdentity(),identity={networkId:net.networkId,ownerId:net.ownerId,nodeId:net.coreNodeId};
  const owner=newDceOwnerSigningKeys(),keys=newDceRecoveryKeyPair(),token=randomBytes(32).toString('hex');
  const endpoint='https://fixture.example.test',enrollment={version:1,...identity,...keys,authToken:token};
  const ledger={version:2,networkId:identity.networkId,ownerId:identity.ownerId,revision:1,nodes:[
    {nodeId:identity.nodeId,label:'Fixture',platform:'win32',coreAllowed:true,revoked:false,credentialHash:createHash('sha256').update(randomBytes(32)).digest('base64url')}]};
  const packet=approveDceJournalRevision({ledger,ownerPrivateKey:owner.privateKey,recipientPublicKeys:{[identity.nodeId]:keys.publicKey}});
  const profile={version:1,...identity,ownerPublicKey:owner.publicKey,endpoint,publicIssuer:endpoint,port:18765,mode:'local-router',transport:'shared-wss-v1',localConsent:true,enrollmentFile:'device.private.json'};
  const floor={version:1,...identity,epoch:5,revision:1,digest:packet.manifest.digest};
  const put=(name,v)=>writeFile(path.join(directory,name),JSON.stringify(v),{mode:0o600});
  await put('dce-client.private.json',profile);await put('device.private.json',enrollment);await put('dce-observation.json',floor);
  let status={protocol:2,...identity,epoch:6,pending:null,latest:{revision:1,digest:packet.manifest.digest},acknowledged:[identity.nodeId]},httpStatus=200;
  const fetchFn=async(url,options)=>{assert.equal(options.headers.authorization,'Bearer '+token);return new Response(JSON.stringify({result:url.endsWith('/status')?status:packet}),{status:httpStatus,headers:{'content-type':'application/json'}});};
  const options={localAppData,verifyPrivateDirectory,fetchFn};
  return {folder,directory,options,profile,put,changeStatus:v=>status={...status,...v},rejectAuth:()=>httpStatus=401};
}
test('adopts original state in place, publishes only a pin and restores identical selection',async t=>{
  const f=await fixture(t);
  await assert.rejects(existingDceSelection(f.options),/DCE_PROVISIONING_REQUIRED/);
  const snapshot=await Promise.all((await readdir(f.directory)).sort().map(n=>readFile(path.join(f.directory,n),'utf8')));
  const selected=await existingDceSelection({...f.options,folder:f.folder});
  assert.equal(selected.directory,f.directory);assert.equal(selected.pin.nodeId,f.profile.nodeId);
  const pin=JSON.parse(await readFile(path.join(f.options.localAppData,selectionFolder,'network-v2','selection.json'),'utf8'));
  assert.equal(Object.hasOwn(pin,'authToken'),false);assert.equal(Object.hasOwn(pin,'privateKey'),false);
  assert.deepEqual((await existingDceSelection(f.options)).pin,pin);
  assert.deepEqual(await Promise.all((await readdir(f.directory)).sort().map(n=>readFile(path.join(f.directory,n),'utf8'))),snapshot);
});
test('rejects unavailable authentication, rollback, pending revision and alternate folders without fallback',async t=>{
  const f=await fixture(t);
  await assert.rejects(existingDceSelection({...f.options,folder:'../other'}),/DCE_PROFILE_UNVERIFIED/);
  f.changeStatus({epoch:4});await assert.rejects(existingDceSelection({...f.options,folder:f.folder}),/DCE_PROFILE_UNVERIFIED/);
  f.changeStatus({epoch:6,pending:{}});await assert.rejects(existingDceSelection({...f.options,folder:f.folder}),/DCE_PROFILE_UNVERIFIED/);
  f.changeStatus({pending:null});await existingDceSelection({...f.options,folder:f.folder});
  f.rejectAuth();await assert.rejects(existingDceSelection(f.options),/DCE authority unavailable or request refused/);
});
test('a locally changed identity or owner pin is refused after selection',async t=>{
  const f=await fixture(t);await existingDceSelection({...f.options,folder:f.folder});
  await f.put('dce-client.private.json',{...f.profile,ownerPublicKey:newDceOwnerSigningKeys().publicKey});
  await assert.rejects(existingDceSelection(f.options),/DCE_PROFILE_UNVERIFIED/);
});
test('existing signed eligible member can select before its durable ACK without mutating authority',async t=>{
  const f=await fixture(t);
  f.changeStatus({acknowledged:[]});
  const selected=await existingDceSelection({...f.options,folder:f.folder});
  assert.equal(selected.acknowledged,false);
  assert.equal((await existingDceSelection(f.options)).acknowledged,false);
  f.changeStatus({acknowledged:[f.profile.nodeId]});
  assert.equal((await existingDceSelection(f.options)).acknowledged,true);
});
