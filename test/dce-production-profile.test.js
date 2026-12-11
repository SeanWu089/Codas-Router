import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,realpath,readdir,unlink} from 'node:fs/promises';
import {createHash,createPublicKey,randomBytes} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {newNetworkIdentity} from '../src/network-identity.js';
import {newDceOwnerSigningKeys,approveDceJournalRevision} from '../src/dce-journal-approval.js';
import {newDceRecoveryKeyPair} from '../src/dce-recovery-envelope.js';
import {prepareProductionDceProfile,signProductionProfile,verifyProductionProfile,stageProductionProvisioning} from '../src/dce-production-profile.js';
import {createWindowsPrivateDirectoryAdapter} from '../clients/windows/runtime/network-state-acl.mjs';

const hash=(x,e='hex')=>createHash('sha256').update(x).digest(e);
async function fixture(t){
  const temp=await realpath(await mkdtemp(path.join(process.platform==='win32'?process.cwd():os.tmpdir(),'dce-production-')));
  t.after(()=>rm(temp,{recursive:true,force:true}));
  let directory=path.join(temp,'private'),verifyPrivateDirectory;
  if(process.platform==='win32'){
    directory=path.join(temp,'CodasWindowsNetworkPreview','network-v2');
    verifyPrivateDirectory=createWindowsPrivateDirectoryAdapter({environment:{...process.env,LOCALAPPDATA:temp},appFolder:'CodasWindowsNetworkPreview',batchRead:true});
    await verifyPrivateDirectory(directory,{create:true});
  }else await mkdir(directory,{mode:0o700});
  const root=path.join(temp,'workspace'),scope=path.join(root,'fixture');
  await mkdir(scope,{recursive:true});await writeFile(path.join(scope,'marker.txt'),'synthetic only');
  const outside=path.join(temp,'outside');await mkdir(outside);await writeFile(path.join(outside,'marker.txt'),'not granted');
  const owner=newDceOwnerSigningKeys(),recovery=newDceRecoveryKeyPair(),network=newNetworkIdentity();
  const nodeId=network.coreNodeId,networkId=network.networkId,ownerId=network.ownerId;
  const legacyDevice={id:'synthetic-legacy',platform:'win32',roots:[root]};
  const enrollment={version:1,legacyDeviceId:legacyDevice.id,nodeId,...recovery,authToken:randomBytes(32).toString('hex'),memberToken:randomBytes(32).toString('hex')};
  const ledger={version:2,networkId,ownerId,revision:1,nodes:[{nodeId,label:'Fixture',platform:'win32',coreAllowed:true,revoked:false,credentialHash:hash(enrollment.memberToken,'base64url')}]};
  const packet=approveDceJournalRevision({ledger,ownerPrivateKey:owner.privateKey,recipientPublicKeys:{[nodeId]:recovery.publicKey}});
  const issuer='https://example.test',trust={version:1,networkId,ownerId,ownerPublicKey:owner.publicKey,issuer};
  const pem=createPublicKey({key:Buffer.from(owner.publicKey,'base64url'),type:'spki',format:'der'}).export({type:'spki',format:'pem'});
  const now=10000000,payload={version:1,networkId,ownerId,nodeId,legacyDeviceId:legacyDevice.id,issuer,port:18765,authVerifier:hash(enrollment.authToken),
    publicAuth:{version:1,issuer,keys:[{id:'fixture-key',publicKeyPem:pem}],allowedSubjects:['fixture-user'],revocationMode:'online-v1'},
    packet,epoch:5,expiresAt:now+3600000,executionRoots:[scope]};
  const bundle=signProductionProfile(payload,owner.privateKey);
  const put=(name,value)=>writeFile(path.join(directory,name),JSON.stringify(value),{mode:0o600});
  const load=async name=>JSON.parse(await readFile(path.join(directory,name),'utf8'));
  await put('production-enrollment.private.json',enrollment);
  const options={directory,verifyPrivateDirectory,legacyDevice,approvedRoots:[root],localConsent:true,clock:()=>now};
  const provision=async()=>{await put('dce-owner-trust.json',trust);await put('dce-production-bundle.json',bundle);};
  return {options,payload,owner,trust,enrollment,legacyDevice,bundle,put,load,provision,outside,directory,scope,now};
}
test('production provisioning requires existing owner trust, signed bundle and explicit local consent',async t=>{
  const f=await fixture(t);
  await assert.rejects(prepareProductionDceProfile(f.options),/DCE_PROVISIONING_REQUIRED/);
  await f.provision();
  await assert.rejects(prepareProductionDceProfile({...f.options,localConsent:false}),/DCE_LOCAL_CONSENT_REQUIRED/);
  assert.equal((await readdir(f.directory)).length,3);
});
test('signed production profile materializes locally, preserves original enrollment and is idempotent',async t=>{
  const f=await fixture(t);await f.provision();
  assert.deepEqual(await prepareProductionDceProfile(f.options),{mode:'ready',created:true});
  const profile=await f.load('dce-client.private.json');
  assert.equal(profile.enrollmentFile,'production-enrollment.private.json');
  assert.equal(profile.nodeId,f.enrollment.nodeId);
  assert.deepEqual(profile.executionRoots,[f.scope]);
  assert.equal(Object.hasOwn(profile,'authToken'),false);
  assert.deepEqual(await f.load('production-enrollment.private.json'),f.enrollment);
  const floor=await f.load('dce-observation.json');assert.equal(floor.epoch,5);
  await f.put('dce-observation.json',{...floor,epoch:9});
  assert.deepEqual(await prepareProductionDceProfile({...f.options,clock:()=>f.now+7200000}),{mode:'ready',created:false});
  assert.equal((await f.load('dce-observation.json')).epoch,9);
  await unlink(path.join(f.directory,'dce-observation.json'));
  await assert.rejects(prepareProductionDceProfile(f.options),/DCE_PROFILE_UNVERIFIED/);
});
test('tampered, wrong-owner, mismatched identity, expired and expanded-root bundles fail closed',async t=>{
  const f=await fixture(t);
  const base={bundle:f.bundle,trust:f.trust,enrollment:f.enrollment,legacyDevice:f.legacyDevice,approvedRoots:f.options.approvedRoots,clock:f.options.clock};
  await assert.rejects(verifyProductionProfile({...base,bundle:{...f.bundle,payload:{...f.payload,port:18766}}}));
  await assert.rejects(verifyProductionProfile({...base,trust:{...f.trust,ownerPublicKey:newDceOwnerSigningKeys().publicKey}}));
  await assert.rejects(verifyProductionProfile({...base,legacyDevice:{...f.legacyDevice,id:'wrong-device'}}));
  await assert.rejects(verifyProductionProfile({...base,clock:()=>f.payload.expiresAt}));
  await assert.rejects(verifyProductionProfile({...base,bundle:signProductionProfile({...f.payload,executionRoots:[f.outside]},f.owner.privateKey)}));
  await assert.rejects(verifyProductionProfile({...base,bundle:signProductionProfile({...f.payload,publicAuth:{...f.payload.publicAuth,revocationMode:'offline'}},f.owner.privateKey)}));
  await assert.rejects(verifyProductionProfile({...base,enrollment:{...f.enrollment,authToken:randomBytes(32).toString('hex')}}));
});
test('interrupted staging resumes without replacing an existing trust file or floor',async t=>{
  const f=await fixture(t);await f.provision();
  const result=await verifyProductionProfile({bundle:f.bundle,trust:f.trust,enrollment:f.enrollment,legacyDevice:f.legacyDevice,approvedRoots:f.options.approvedRoots,clock:f.options.clock});
  await f.put('dce-observation.json',result.baseline);
  await f.put('dce-public-auth.json',{...result.auth,allowedSubjects:['unexpected']});
  await assert.rejects(prepareProductionDceProfile(f.options),/DCE_PROFILE_UNVERIFIED/);
  assert.equal((await f.load('dce-public-auth.json')).allowedSubjects[0],'unexpected');
  assert.equal((await readdir(f.directory)).includes('dce-client.private.json'),false);
  await unlink(path.join(f.directory,'dce-public-auth.json'));
  assert.deepEqual(await prepareProductionDceProfile(f.options),{mode:'ready',created:true});
});
test('a legacy device without any DCE provisioning state keeps its existing mode',async t=>{
  const f=await fixture(t);
  await unlink(path.join(f.directory,'production-enrollment.private.json'));
  assert.deepEqual(await prepareProductionDceProfile(f.options),{mode:'not-provisioned'});
});

test('explicit owner import checks independent fingerprint, is idempotent, and does not activate',async t=>{
  const f=await fixture(t);
  const opts={directory:f.directory,verifyPrivateDirectory:f.options.verifyPrivateDirectory,trust:f.trust,bundle:f.bundle,
    legacyDevice:f.legacyDevice,clock:f.options.clock,expectedOwnerFingerprint:hash(Buffer.from(f.trust.ownerPublicKey,'base64url'))};
  await assert.rejects(stageProductionProvisioning({...opts,expectedOwnerFingerprint:'0'.repeat(64)}));
  assert.deepEqual(await readdir(f.directory),['production-enrollment.private.json']);
  assert.deepEqual(await stageProductionProvisioning(opts),{mode:'staged',activationRequired:true});
  assert.deepEqual(await stageProductionProvisioning(opts),{mode:'staged',activationRequired:true});
  assert.equal((await readdir(f.directory)).includes('dce-client.private.json'),false);
  await assert.rejects(prepareProductionDceProfile({...f.options,localConsent:false}));
  assert.deepEqual(await prepareProductionDceProfile(f.options),{mode:'ready',created:true});
});
test('owner import preserves an existing conflicting bundle and refuses partial overwrite',async t=>{
  const f=await fixture(t);
  await f.put('dce-production-bundle.json',{unexpected:true});
  await assert.rejects(stageProductionProvisioning({directory:f.directory,verifyPrivateDirectory:f.options.verifyPrivateDirectory,
    trust:f.trust,bundle:f.bundle,legacyDevice:f.legacyDevice,clock:f.options.clock,
    expectedOwnerFingerprint:hash(Buffer.from(f.trust.ownerPublicKey,'base64url'))}));
  assert.deepEqual(await f.load('dce-production-bundle.json'),{unexpected:true});
  assert.equal((await readdir(f.directory)).includes('dce-owner-trust.json'),false);
});
