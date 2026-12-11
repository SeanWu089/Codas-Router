// Owner-side issuance from a committed, owner-signed journal snapshot and
// separately approved device registry. No new membership or live mutation.
import {createHash,createPrivateKey,createPublicKey} from 'node:crypto';
import path from 'node:path';
import {isNodeId,isNetworkId} from './network-identity.js';
import {verifyDceJournalApproval} from './dce-journal-approval.js';
import {signProductionProfile} from './dce-production-profile.js';
import {createPublicMcpAccess} from './dce-public-mcp-access.js';
const fail=()=>{throw Error('DCE_OWNER_PROVISIONING_REFUSED');};
const hash=v=>createHash('sha256').update(v).digest('base64url');
const exact=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const publicDer=(key)=>key.export({type:'spki',format:'der'}).toString('base64url');

export function issueExistingDeviceProfile({trust,journal,verifiers,approvedDevice,publicAuth,ownerPrivateKey,clock=Date.now,ttlMs=3600000}){
  // The caller supplies local administrative state, not a client request.
  const {networkId,ownerId,ownerPublicKey,issuer}=trust??{};
  const d=approvedDevice,e=journal?.election,packet=journal?.committed,m=packet?.manifest;
  if(trust?.version!==1||!isNetworkId(networkId)||!isNetworkId(ownerId)||networkId===ownerId||
    journal?.ownerPublicKey!==ownerPublicKey||e?.protocol!==2||e.domain!==issuer||e.durability!=='journal'||
    e.pending!==null||journal.pendingPacket!==null||!exact(e.manifest,m)||
    !verifyDceJournalApproval({packet,ownerPublicKey,networkId,ownerId})||
    !Number.isSafeInteger(e.authority?.epoch)||e.authority.epoch<0)fail();
  const url=new URL(issuer);
  if(url.protocol!=='https:'||url.origin!==issuer)fail();
  const privateKey=createPrivateKey({key:Buffer.from(ownerPrivateKey,'base64url'),type:'pkcs8',format:'der'});
  if(privateKey.asymmetricKeyType!=='ed25519'||publicDer(createPublicKey(privateKey))!==ownerPublicKey)fail();
  if(!d||d.version!==1||d.approved!==true||d.platform!=='win32'||!isNodeId(d.nodeId)||
    typeof d.legacyDeviceId!=='string'||!d.legacyDeviceId||d.legacyDeviceId.length>128||
    !/^[a-f0-9]{64}$/.test(d.authVerifier??'')||!Object.hasOwn(verifiers??{},d.nodeId)||verifiers[d.nodeId]!==d.authVerifier||
    !m.members.includes(d.nodeId)||!m.eligible.includes(d.nodeId)||m.revoked.includes(d.nodeId)||
    !Number.isInteger(d.port)||d.port<1024||d.port>65535||
    !Array.isArray(d.executionRoots)||!d.executionRoots.length||d.executionRoots.length>16||
    new Set(d.executionRoots).size!==d.executionRoots.length||!d.executionRoots.every(r=>typeof r==='string'&&/^[A-Za-z]:[\\\\/]/.test(r)&&path.win32.normalize(r)===r))fail();
  const recoveryKey=createPublicKey({key:Buffer.from(d.publicKey,'base64url'),type:'spki',format:'der'});
  const wrap=packet.envelope.wraps.filter(w=>w.nodeId===d.nodeId);
  if(recoveryKey.asymmetricKeyType!=='x25519'||publicDer(recoveryKey)!==d.publicKey||wrap.length!==1||wrap[0].keyFingerprint!==hash(d.publicKey))fail();
  if(publicAuth?.version!==1||publicAuth.issuer!==issuer||publicAuth.revocationMode!=='online-v1'||
    Object.keys(publicAuth).sort().join(',')!=='allowedSubjects,issuer,keys,revocationMode,version'||
    !Array.isArray(publicAuth.keys)||publicAuth.keys.length<1||publicAuth.keys.length>16||
    publicAuth.keys.some(k=>Object.keys(k).sort().join(',')!=='id,publicKeyPem'||typeof k.publicKeyPem!=='string'||!k.publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----'))||
    new Set(publicAuth.keys.map(k=>k.id)).size!==publicAuth.keys.length||
    !Array.isArray(publicAuth.allowedSubjects)||publicAuth.allowedSubjects.length<1||publicAuth.allowedSubjects.length>32)fail();
  createPublicMcpAccess({issuer,trustedKeys:new Map(publicAuth.keys.map(k=>[k.id,k.publicKeyPem])),
    allowedSubjects:new Set(publicAuth.allowedSubjects),statusReader:async()=>false});
  const now=clock();
  if(!Number.isSafeInteger(now)||!Number.isSafeInteger(ttlMs)||ttlMs<60000||ttlMs>86400000)fail();
  const payload={version:1,networkId,ownerId,nodeId:d.nodeId,legacyDeviceId:d.legacyDeviceId,issuer,port:d.port,
    authVerifier:d.authVerifier,publicAuth,packet,epoch:e.authority.epoch,expiresAt:now+ttlMs,executionRoots:d.executionRoots};
  return signProductionProfile(payload,ownerPrivateKey);
}
