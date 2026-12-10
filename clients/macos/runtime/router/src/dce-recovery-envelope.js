import {createCipheriv,createDecipheriv,createHash,createPublicKey,createPrivateKey,diffieHellman,generateKeyPairSync,hkdfSync,randomBytes} from 'node:crypto';
import {dceLedgerManifest,validateDceLedger} from './dce-membership-ledger.js';
import {isNodeId} from './network-identity.js';
import {dceTaskSubmission} from './dce-task-identity.js';

// One random content key per immutable revision; independently wrap it for
// each authorized candidate using X25519 + HKDF + AES-256-GCM. The journal
// sees only ciphertext and public authorization metadata, never private keys.
// Public-key pins must come from separately trusted owner provisioning.
const MAX_BYTES=240000;
const b64=b=>Buffer.from(b).toString('base64url');
function decode(s,length){if(typeof s!=='string'||!/^[A-Za-z0-9_-]+$/.test(s)||s.length>MAX_BYTES*2)throw Error('Invalid recovery encoding');const b=Buffer.from(s,'base64url');if(b64(b)!==s||(length!==undefined&&b.length!==length))throw Error('Invalid recovery encoding');return b;}
const hash=s=>createHash('sha256').update(s).digest('base64url');
const encodePublic=k=>b64(k.export({type:'spki',format:'der'}));
const publicKey=s=>{const k=createPublicKey({key:decode(s),type:'spki',format:'der'});if(k.asymmetricKeyType!=='x25519')throw Error('X25519 key required');return k;};
const privateKey=s=>{const k=createPrivateKey({key:decode(s),type:'pkcs8',format:'der'});if(k.asymmetricKeyType!=='x25519')throw Error('X25519 key required');return k;};
export function newDceRecoveryKeyPair(){const k=generateKeyPairSync('x25519');return {publicKey:encodePublic(k.publicKey),privateKey:b64(k.privateKey.export({type:'pkcs8',format:'der'}))};}
const context=(m,id)=>Buffer.from(JSON.stringify(['codas-dce-journal-v1',m.networkId,m.ownerId,m.revision,m.digest,id]));
function seal(key,plain,aad){const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',key,iv);c.setAAD(aad);return b64(Buffer.concat([iv,c.update(plain),c.final(),c.getAuthTag()]));}
function open(key,s,aad){const b=decode(s);if(b.length<29)throw Error('Invalid recovery ciphertext');const d=createDecipheriv('aes-256-gcm',key,b.subarray(0,12));d.setAAD(aad);d.setAuthTag(b.subarray(-16));return Buffer.concat([d.update(b.subarray(12,-16)),d.final()]);}
function wrappingKey(secret,aad){return Buffer.from(hkdfSync('sha256',secret,Buffer.alloc(0),aad,32));}
export function createDceRecoveryEnvelope({ledger,recipientPublicKeys}={}){
  const snapshot=validateDceLedger(ledger),m=dceLedgerManifest(snapshot);
  const ids=Object.keys(recipientPublicKeys??{}).sort();
  if(ids.length!==m.eligible.length||ids.some((id,i)=>id!==m.eligible[i]))throw Error('Recovery recipient set must match eligible candidates');
  if(new Set(ids.map(id=>encodePublic(publicKey(recipientPublicKeys[id])))).size!==ids.length)throw Error('Recovery keys must be unique per device');
  const key=randomBytes(32),ephemeral=generateKeyPairSync('x25519');
  const wraps=ids.map(nodeId=>{const pub=recipientPublicKeys[nodeId],aad=context(m,nodeId),shared=diffieHellman({privateKey:ephemeral.privateKey,publicKey:publicKey(pub)});return {nodeId,keyFingerprint:hash(pub),wrappedKey:seal(wrappingKey(shared,aad),key,aad)};});
  const envelope={version:1,networkId:m.networkId,ownerId:m.ownerId,revision:m.revision,digest:m.digest,ephemeralPublicKey:encodePublic(ephemeral.publicKey),wraps,ciphertext:seal(key,Buffer.from(JSON.stringify(snapshot)),context(m,'ledger'))};
  if(Buffer.byteLength(JSON.stringify(envelope))>MAX_BYTES)throw Error('Recovery envelope exceeds journal limit');
  return envelope;
}
export function openDceRecoveryEnvelope({envelope,manifest,nodeId,localPrivateKey}={}){
  if(!manifest||!isNodeId(nodeId)||!manifest.eligible?.includes(nodeId)||envelope?.version!==1||
    !['networkId','ownerId','revision','digest'].every(k=>envelope[k]===manifest[k])||!Array.isArray(envelope.wraps)||
    Buffer.byteLength(JSON.stringify(envelope))>MAX_BYTES)throw Error('Recovery coordinates or eligibility mismatch');
  const priv=privateKey(localPrivateKey),ownPublic=encodePublic(createPublicKey(priv)),matches=envelope.wraps.filter(w=>w.nodeId===nodeId);
  if(matches.length!==1||matches[0].keyFingerprint!==hash(ownPublic))throw Error('Recovery key mismatch');
  const aad=context(manifest,nodeId),shared=diffieHellman({privateKey:priv,publicKey:publicKey(envelope.ephemeralPublicKey)});
  const key=open(wrappingKey(shared,aad),matches[0].wrappedKey,aad);if(key.length!==32)throw Error('Invalid recovered key');
  const ledger=validateDceLedger(JSON.parse(open(key,envelope.ciphertext,context(manifest,'ledger')).toString('utf8')));
  const m=dceLedgerManifest(ledger);if(JSON.stringify(m)!==JSON.stringify(manifest))throw Error('Recovered ledger differs from approved manifest');
  return ledger;
}
export function dceEnvelopeDigest(envelope){return hash(JSON.stringify(envelope));}

// Target-only task payload recovery. A successor coordinates by original
// ID; it need not receive plaintext or a fleet-wide decryption key.
const taskContext=(s,pin)=>Buffer.from(JSON.stringify(['codas-dce-task-payload-v1',s.id,s.networkId,s.targetNodeId,s.expiresAt,s.digest,pin]));
export function sealDceTaskPayload({task,targetPublicKey,keyFingerprint}={}){
  const submission=dceTaskSubmission(task),pub=publicKey(targetPublicKey);
  if(hash(encodePublic(pub))!==keyFingerprint)throw Error('Task recovery key pin mismatch');
  const ephemeral=generateKeyPairSync('x25519'),aad=taskContext(submission,keyFingerprint);
  const key=wrappingKey(diffieHellman({privateKey:ephemeral.privateKey,publicKey:pub}),aad);
  // JSON string encoding preserves even escaped/unpaired UTF-16 sequences.
  const envelope={version:1,keyFingerprint,ephemeralPublicKey:encodePublic(ephemeral.publicKey),ciphertext:seal(key,Buffer.from(JSON.stringify(task.payload)),aad)};
  if(!validDceTaskPayload(envelope,keyFingerprint))throw Error('Task recovery envelope too large');
  return envelope;
}
export function validDceTaskPayload(e,keyFingerprint){
  try{return e?.version===1&&Object.keys(e).length===4&&/^[A-Za-z0-9_-]{43}$/.test(keyFingerprint??'')&&e.keyFingerprint===keyFingerprint&&typeof e.ephemeralPublicKey==='string'&&e.ephemeralPublicKey.length<=100&&!!publicKey(e.ephemeralPublicKey)&&typeof e.ciphertext==='string'&&e.ciphertext.length<=140000&&decode(e.ciphertext).length>=29;}catch{return false;}
}
export function openDceTaskPayload({submission,envelope,localPrivateKey,nodeId}={}){
  const priv=privateKey(localPrivateKey),pin=hash(encodePublic(createPublicKey(priv)));
  if(submission?.targetNodeId!==nodeId||!validDceTaskPayload(envelope,pin))throw Error('Task recovery recipient mismatch');
  const aad=taskContext(submission,pin),key=wrappingKey(diffieHellman({privateKey:priv,publicKey:publicKey(envelope.ephemeralPublicKey)}),aad);
  const payload=JSON.parse(open(key,envelope.ciphertext,aad).toString('utf8'));
  if(JSON.stringify(dceTaskSubmission({...submission,payload}))!==JSON.stringify(submission))throw Error('Task payload digest mismatch');
  return payload;
}
