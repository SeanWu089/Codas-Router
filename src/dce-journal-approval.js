import {createPublicKey,createPrivateKey,generateKeyPairSync,sign,verify} from 'node:crypto';
import {dceLedgerManifest,validateDceLedgerSuccessor} from './dce-membership-ledger.js';
import {createDceRecoveryEnvelope,dceEnvelopeDigest} from './dce-recovery-envelope.js';

const enc=(key,type)=>key.export({type,format:'der'}).toString('base64url');
export function newDceOwnerSigningKeys(){const k=generateKeyPairSync('ed25519');return {publicKey:enc(k.publicKey,'spki'),privateKey:enc(k.privateKey,'pkcs8')};}
const message=packet=>Buffer.from(JSON.stringify(['codas-dce-owner-approval-v1',packet.previousDigest,packet.manifest,dceEnvelopeDigest(packet.envelope)]));

// Owner signing key is separate from every device's recovery/lease keys.
// This local administrative function is not a remote device permission.
export function approveDceJournalRevision({previous,ledger,recipientPublicKeys,ownerPrivateKey}={}){
  if(previous)validateDceLedgerSuccessor(previous,ledger);
  else if(ledger?.revision!==1)throw Error('Initial DCE revision must be 1');
  const packet={previousDigest:previous?dceLedgerManifest(previous).digest:null,manifest:dceLedgerManifest(ledger),envelope:createDceRecoveryEnvelope({ledger,recipientPublicKeys})};
  const key=createPrivateKey({key:Buffer.from(ownerPrivateKey,'base64url'),type:'pkcs8',format:'der'});
  if(key.asymmetricKeyType!=='ed25519')throw Error('Owner signing key required');
  return {...packet,signature:sign(null,message(packet),key).toString('base64url')};
}
export function verifyDceJournalApproval({packet,ownerPublicKey,networkId,ownerId}={}){
  try{
    const m=packet?.manifest,e=packet?.envelope;
    if(!m||!e||m.networkId!==networkId||m.ownerId!==ownerId||
        !(m.revision===1?packet.previousDigest===null:/^[A-Za-z0-9_-]{43}$/.test(packet.previousDigest??''))||
        !['networkId','ownerId','revision','digest'].every(k=>m[k]===e[k])||
        Buffer.byteLength(JSON.stringify(packet))>320000||!Array.isArray(e.wraps)||!Array.isArray(m.eligible)||
        JSON.stringify(e.wraps.map(w=>w.nodeId))!==JSON.stringify(m.eligible))return false;
    const key=createPublicKey({key:Buffer.from(ownerPublicKey,'base64url'),type:'spki',format:'der'});
    return key.asymmetricKeyType==='ed25519'&&verify(null,message(packet),key,Buffer.from(packet.signature,'base64url'));
  }catch{return false;}
}
