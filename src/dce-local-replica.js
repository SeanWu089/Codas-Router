import {readFile,readdir} from 'node:fs/promises';
import path from 'node:path';
import {publishNewPrivateFile,isNodeId,isNetworkId} from './network-identity.js';
import {dceLedgerManifest} from './dce-membership-ledger.js';
import {openDceRecoveryEnvelope} from './dce-recovery-envelope.js';
import {verifyDceJournalApproval} from './dce-journal-approval.js';
import {createDcePrivateStorage} from './dce-private-storage.js';

// Local reference: verify and persist an independently retrieved signed
// revision before ACK. Never persist the recipient private key here.
export function createDceLocalReplica({directory,identity,ownerPublicKey,localPrivateKey,verifyPrivateDirectory}={}){
  if(!isNodeId(identity?.nodeId)||!isNetworkId(identity?.networkId)||!isNetworkId(identity?.ownerId))throw Error('Private DCE replica required');
  const storage=createDcePrivateStorage({directory,verifyPrivateDirectory});const {check}=storage;
  const filename=revision=>path.join(directory,`dce-revision-${revision}.json`);
  const load=async(revision,digest)=>{
    if(!Number.isSafeInteger(revision)||revision<1)throw Error('Invalid replica revision');
    const file=filename(revision);await storage.checkFile(file,300000);
    const ledger=JSON.parse(await readFile(file,'utf8')),m=dceLedgerManifest(ledger);
    if(m.networkId!==identity.networkId||m.ownerId!==identity.ownerId||m.revision!==revision||m.digest!==digest)throw Error('Replica coordinates mismatch');return ledger;
  };
  return Object.freeze({load,async accept(packet){
    await check();
    if(!verifyDceJournalApproval({packet,ownerPublicKey,networkId:identity.networkId,ownerId:identity.ownerId}))throw Error('Unapproved replica packet');
    const m=packet.manifest,ledger=openDceRecoveryEnvelope({envelope:packet.envelope,manifest:m,nodeId:identity.nodeId,localPrivateKey});
    const revisions=(await readdir(directory)).map(name=>/^dce-revision-(\d+)\.json$/.exec(name)).filter(Boolean).map(match=>Number(match[1]));
    if(revisions.some(r=>r>m.revision))throw Error('Replica revision rollback refused');
    try{await publishNewPrivateFile(filename(m.revision),ledger);}catch(e){if(e.code!=='EEXIST')throw e;}
    await load(m.revision,m.digest);await storage.flush();
    return {networkId:m.networkId,ownerId:m.ownerId,revision:m.revision,digest:m.digest,durable:true};
  }});
}
