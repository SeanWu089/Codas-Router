import path from 'node:path';
import {lstat,readFile} from 'node:fs/promises';
import {createDcePrivateStorage} from './dce-private-storage.js';
import {isNetworkId,isNodeId} from './network-identity.js';
import {createDceHttpClient} from './dce-http-client.js';
import {createDceLocalReplica} from './dce-local-replica.js';
import {openDceObservationFloor} from './dce-observation-floor.js';
import {createDceNodeSupervisor} from './dce-node-supervisor.js';
import {startDceMembershipService} from './dce-membership-service.js';

// Explicitly provisioned preview only. No legacy-state migration, automatic
// enrollment, fresh observation floor, task execution or Tunnel mutation.
export async function startDceDesktopCandidate({directory,verifyPrivateDirectory,fetchFn=fetch,clock=Date.now,allowLoopbackHttp=false}={}){
  const file=path.join(directory,'dce-client.private.json');
  try{await lstat(file);}catch(e){if(e.code==='ENOENT')return null;throw e;}
  const storage=createDcePrivateStorage({directory,verifyPrivateDirectory});
  await storage.checkFile(file,32768);
  const c=JSON.parse(await readFile(file,'utf8'));
  const {networkId,ownerId,nodeId,endpoint,authToken,ownerPublicKey,privateKey,port}=c;
  if(c.version!==1||c.localConsent!==true||!isNetworkId(networkId)||!isNetworkId(ownerId)||!isNodeId(nodeId)||typeof ownerPublicKey!=='string'||typeof privateKey!=='string'||!Number.isInteger(port)||port<1024||port>65535)throw Error('Invalid desktop candidate configuration');
  // Never start a second authority over an existing onboarding state.
  try{await lstat(path.join(directory,'router.json'));throw Error('Conflicting network state');}catch(e){if(e.code!=='ENOENT')throw e;}
  const identity={networkId,ownerId,nodeId};
  const client=createDceHttpClient({endpoint,nodeId,secret:authToken,fetchFn,allowLoopbackHttp});
  const floor=await openDceObservationFloor({directory,identity,verifyPrivateDirectory});
  const replica=createDceLocalReplica({directory,identity,ownerPublicKey,localPrivateKey:privateKey,verifyPrivateDirectory});
  let enabled=true;
  const supervisor=createDceNodeSupervisor({identity,client,replica,floor,clock,localConsent:()=>enabled,runtimeReady:()=>enabled,renewWithinMs:18000});
  const service=await startDceMembershipService({identity,supervisor,port,intervalMs:1000});
  return Object.freeze({status(){const s=service.status();return {mode:'dce',networkId,nodeId,coreRunning:enabled&&s.mayServe===true,coreRole:enabled&&s.mayServe?'core':enabled?s.role:'recovering',candidateRunning:enabled,executionEnabled:false,...(s.mayServe?{coreEpoch:s.epoch}:{})};},async stop(){enabled=false;await service.stop();}});
}
