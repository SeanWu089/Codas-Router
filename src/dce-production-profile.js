import path from 'node:path';
import {lstat,readFile,realpath,readdir} from 'node:fs/promises';
import {createHash,createPublicKey,createPrivateKey,sign,verify} from 'node:crypto';
import {isNetworkId,isNodeId,publishNewPrivateFile} from './network-identity.js';
import {createDcePrivateStorage} from './dce-private-storage.js';
import {verifyDceJournalApproval} from './dce-journal-approval.js';
import {openDceRecoveryEnvelope} from './dce-recovery-envelope.js';
import {createPublicMcpAccess} from './dce-public-mcp-access.js';
import {openDceObservationFloor} from './dce-observation-floor.js';

const fail=()=>{throw Error('DCE_PROFILE_UNVERIFIED');};
const hash=(value,encoding='hex')=>createHash('sha256').update(value).digest(encoding);
const keys=(v,expected)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===expected.length&&expected.every(k=>Object.hasOwn(v,k));
const msg=payload=>Buffer.from(JSON.stringify(['codas-dce-production-profile-v1',payload]));
const key=(value,type)=>type==='public'
  ?createPublicKey({key:Buffer.from(value,'base64url'),type:'spki',format:'der'})
  :createPrivateKey({key:Buffer.from(value,'base64url'),type:'pkcs8',format:'der'});
const exists=async file=>{try{await lstat(file);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}};
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const under=(root,target)=>{const rel=path.relative(root,target);return rel===''||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep));};

// The operator signs deployment metadata; the device never issues its own
// membership, invents an authority URL or accepts a key supplied by the bundle.
export function signProductionProfile(payload,ownerPrivateKey){
  const k=key(ownerPrivateKey,'private');
  if(k.asymmetricKeyType!=='ed25519')fail();
  return {payload,signature:sign(null,msg(payload),k).toString('base64url')};
}

export async function verifyProductionProfile({bundle,trust,enrollment,legacyDevice,approvedRoots,clock=Date.now,allowExpired=false}){
  const p=bundle?.payload;
  if(!keys(bundle,['payload','signature'])||!keys(p,['version','networkId','ownerId','nodeId','legacyDeviceId','issuer','port','authVerifier','publicAuth','packet','epoch','expiresAt','executionRoots'])||
      !keys(trust,['version','networkId','ownerId','ownerPublicKey','issuer'])||
      p.version!==1||trust.version!==1||!isNetworkId(p.networkId)||!isNetworkId(p.ownerId)||p.networkId===p.ownerId||
      !isNodeId(p.nodeId)||p.networkId!==trust.networkId||p.ownerId!==trust.ownerId||p.issuer!==trust.issuer||
      !Number.isSafeInteger(p.epoch)||p.epoch<0||!Number.isSafeInteger(p.expiresAt)||(!allowExpired&&p.expiresAt<=clock())||
      p.expiresAt>clock()+86400000||!Number.isInteger(p.port)||p.port<1024||p.port>65535)fail();
  const issuer=new URL(p.issuer);
  if(issuer.protocol!=='https:'||issuer.origin!==p.issuer||issuer.username||issuer.password)fail();
  const owner=key(trust.ownerPublicKey,'public');
  if(owner.asymmetricKeyType!=='ed25519'||typeof bundle.signature!=='string'||!verify(null,msg(p),owner,Buffer.from(bundle.signature,'base64url')))fail();
  if(enrollment?.version!==1||enrollment.legacyDeviceId!==p.legacyDeviceId||legacyDevice?.id!==p.legacyDeviceId||
      legacyDevice.platform!=='win32'||enrollment.nodeId!==p.nodeId||!/^[a-f0-9]{64}$/.test(enrollment.authToken??'')||
      !/^[a-f0-9]{64}$/.test(p.authVerifier??'')||hash(enrollment.authToken)!==p.authVerifier||
      typeof enrollment.memberToken!=='string'||!enrollment.memberToken||enrollment.memberToken.length>1024)fail();
  const recovery=key(enrollment.privateKey,'private');
  if(recovery.asymmetricKeyType!=='x25519'||createPublicKey(recovery).export({type:'spki',format:'der'}).toString('base64url')!==enrollment.publicKey)fail();
  if(!verifyDceJournalApproval({packet:p.packet,ownerPublicKey:trust.ownerPublicKey,networkId:p.networkId,ownerId:p.ownerId}))fail();
  const ledger=openDceRecoveryEnvelope({envelope:p.packet.envelope,manifest:p.packet.manifest,nodeId:p.nodeId,localPrivateKey:enrollment.privateKey});
  const member=ledger.nodes.find(n=>n.nodeId===p.nodeId);
  if(!member||member.platform!=='win32'||member.revoked||!member.coreAllowed||member.credentialHash!==hash(enrollment.memberToken,'base64url'))fail();
  const auth=p.publicAuth;
  if(!keys(auth,['version','issuer','keys','allowedSubjects','revocationMode'])||auth.version!==1||auth.issuer!==p.issuer||
      auth.revocationMode!=='online-v1'||!Array.isArray(auth.keys)||!auth.keys.length||auth.keys.length>16||
      auth.keys.some(k=>!keys(k,['id','publicKeyPem'])||typeof k.publicKeyPem!=='string'||!k.publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----'))||
      new Set(auth.keys.map(k=>k.id)).size!==auth.keys.length||!Array.isArray(auth.allowedSubjects)||!auth.allowedSubjects.length||auth.allowedSubjects.length>32)fail();
  // Validate the exact existing OAuth trust format without contacting the issuer.
  createPublicMcpAccess({issuer:p.issuer,trustedKeys:new Map(auth.keys.map(k=>[k.id,k.publicKeyPem])),allowedSubjects:new Set(auth.allowedSubjects),statusReader:async()=>{throw Error('Provisioning does not authorize requests');}});
  if(!Array.isArray(approvedRoots)||!approvedRoots.length||!Array.isArray(legacyDevice.roots)||!legacyDevice.roots.length||
      !Array.isArray(p.executionRoots)||!p.executionRoots.length||p.executionRoots.length>16)fail();
  const canonical=async roots=>Promise.all(roots.map(async root=>{
    if(typeof root!=='string'||!path.isAbsolute(root))fail();
    const resolved=await realpath(root),s=await lstat(root);
    if(resolved!==root||!s.isDirectory()||s.isSymbolicLink())fail();
    return resolved;
  }));
  const [oldRoots,currentRoots,roots]=await Promise.all([canonical(legacyDevice.roots),canonical(approvedRoots),canonical(p.executionRoots)]);
  if(new Set(roots).size!==roots.length||!roots.every(r=>oldRoots.some(a=>under(a,r))&&currentRoots.some(a=>under(a,r))))fail();
  // Keep the current, explicitly accepted read-only fixture restriction.
  for(const root of roots){
    const marker=path.join(root,'marker.txt'),s=await lstat(marker);
    if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||await realpath(marker)!==marker)fail();
  }
  return {profile:{version:1,mode:'local-router',transport:'shared-wss-v1',localConsent:true,
    enrollmentFile:'production-enrollment.private.json',networkId:p.networkId,ownerId:p.ownerId,nodeId:p.nodeId,
    ownerPublicKey:trust.ownerPublicKey,endpoint:p.issuer,publicIssuer:p.issuer,port:p.port,executionRoots:roots},
    auth,baseline:{version:1,networkId:p.networkId,ownerId:p.ownerId,nodeId:p.nodeId,epoch:p.epoch,
      revision:p.packet.manifest.revision,digest:p.packet.manifest.digest}};
}

// Automatic materialization on a locally approved start, not enrollment.
// All input is locally provisioned; no credential leaves the device here.
// The profile is the last file published. Interrupted writes can resume
// without replacing any existing identity, floor, or trust configuration.
export async function prepareProductionDceProfile({directory,verifyPrivateDirectory,legacyDevice,approvedRoots,localConsent=false,clock=Date.now}){
  const enrollmentName='production-enrollment.private.json',profileName='dce-client.private.json';
  const file=name=>path.join(directory,name);
  const present=await exists(file(enrollmentName));
  if(!present){
    if(await exists(file('dce-production-bundle.json'))||await exists(file('dce-owner-trust.json')))fail();
    return {mode:'not-provisioned'};
  }
  if(localConsent!==true)throw Error('DCE_LOCAL_CONSENT_REQUIRED');
  const storage=createDcePrivateStorage({directory,verifyPrivateDirectory});
  const read=async(name,max=32768)=>{await storage.checkFile(file(name),max);return JSON.parse(await readFile(file(name),'utf8'));};
  await storage.check();
  if(await exists(file('router.json'))||await exists(file('device.private.json')))fail();
  const existing=await exists(file(profileName));
  if(!await exists(file('dce-owner-trust.json'))||!await exists(file('dce-production-bundle.json')))throw Error('DCE_PROVISIONING_REQUIRED');
  const enrollment=await read(enrollmentName,4096),trust=await read('dce-owner-trust.json'),bundle=await read('dce-production-bundle.json',400000);
  // A successfully installed profile can keep using an older signed receipt.
  // Expiry gates new activation; live Witness checks always gate actual work.
  const result=await verifyProductionProfile({bundle,trust,enrollment,legacyDevice,approvedRoots,
    clock,allowExpired:existing});
  const exact=async(name,value,max=32768)=>{
    if(!await exists(file(name))){try{await publishNewPrivateFile(file(name),value);}catch(e){if(e.code!=='EEXIST')throw e;}}
    if(!same(await read(name,max),value))fail();
  };
  const floorName='dce-observation.json',authName='dce-public-auth.json';
  if(!await exists(file(floorName))){
    if(existing||await exists(file(authName))||(await readdir(directory)).some(n=>/^dce-revision-\d+\.json$/.test(n)))fail();
    await exact(floorName,result.baseline,4096);
  }
  const floor=await openDceObservationFloor({directory,identity:result.baseline,verifyPrivateDirectory});
  const current=await floor.load();
  if(current.epoch<result.baseline.epoch||current.revision<result.baseline.revision||
      current.revision===result.baseline.revision&&current.digest!==result.baseline.digest)fail();
  if(existing){
    if(!same(await read(profileName),result.profile)||!same(await read(authName,400000),result.auth))fail();
    return {mode:'ready',created:false};
  }
  await exact(authName,result.auth,400000);
  await storage.flush();
  await exact(profileName,result.profile);
  await storage.flush();
  return {mode:'ready',created:true};
}

// Import is deliberately separate from runtime activation. The caller must
// receive an independent owner fingerprint through an authenticated channel;
// trusting an owner key merely because it came with the bundle is forbidden.
export async function stageProductionProvisioning({directory,verifyPrivateDirectory,trust,bundle,expectedOwnerFingerprint,legacyDevice,clock=Date.now}){
  if(!/^[a-f0-9]{64}$/.test(expectedOwnerFingerprint??'')||
      hash(Buffer.from(trust?.ownerPublicKey??'','base64url'))!==expectedOwnerFingerprint)fail();
  const storage=createDcePrivateStorage({directory,verifyPrivateDirectory});
  const file=name=>path.join(directory,name);
  await storage.check();
  if(await exists(file('router.json'))||await exists(file('device.private.json')))fail();
  const enrollmentFile=file('production-enrollment.private.json');
  await storage.checkFile(enrollmentFile,4096);
  const enrollment=JSON.parse(await readFile(enrollmentFile,'utf8'));
  await verifyProductionProfile({bundle,trust,enrollment,legacyDevice,approvedRoots:legacyDevice?.roots,clock});
  const items=[['dce-owner-trust.json',trust,32768],['dce-production-bundle.json',bundle,400000]];
  // Preflight both destinations before creating either. Preserve a conflicting
  // or partially installed configuration for explicit owner recovery.
  const check=async(name,value,max)=>{
    if(!await exists(file(name)))return false;
    await storage.checkFile(file(name),max);
    if(!same(JSON.parse(await readFile(file(name),'utf8')),value))fail();
    return true;
  };
  for(const [name,value,max] of items)await check(name,value,max);
  for(const [name,value,max] of items){
    if(!await check(name,value,max)){
      try{await publishNewPrivateFile(file(name),value);}catch(e){if(e.code!=='EEXIST')throw e;}
      await check(name,value,max);
    }
  }
  await storage.flush();
  return {mode:'staged',activationRequired:true};
}
