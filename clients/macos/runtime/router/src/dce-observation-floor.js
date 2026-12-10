import {readFile,open,unlink} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {isNetworkId,isNodeId,publishNewPrivateFile} from './network-identity.js';
import {replacePrivateFile} from './private-file-replace.js';
import {createDcePrivateStorage} from './dce-private-storage.js';

// POSIX reference. The caller holds a single local process guard; never
// recreate a missing floor automatically on reconnect or normal startup.
export async function openDceObservationFloor({directory,identity,initialize=false,verifyPrivateDirectory}={}){
  if(!isNetworkId(identity?.networkId)||!isNetworkId(identity?.ownerId)||!isNodeId(identity?.nodeId))throw Error('Private DCE floor required');
  const storage=createDcePrivateStorage({directory,verifyPrivateDirectory});
  const file=path.join(directory,'dce-observation.json');
  const {check,flush}=storage;
  const pin={networkId:identity.networkId,ownerId:identity.ownerId,nodeId:identity.nodeId};
  const valid=v=>v?.version===1&&Object.keys(pin).every(k=>v[k]===pin[k])&&Number.isSafeInteger(v.epoch)&&v.epoch>=0&&Number.isSafeInteger(v.revision)&&v.revision>=0&&(v.revision===0?v.digest===null:/^[A-Za-z0-9_-]{43}$/.test(v.digest??''));
  const load=async()=>{await storage.checkFile(file,4096);const v=JSON.parse(await readFile(file,'utf8'));if(!valid(v))throw Error('Invalid DCE floor');return v;};
  await check();if(initialize){await publishNewPrivateFile(file,{version:1,...pin,epoch:0,revision:0,digest:null});await flush();}await load();
  let queue=Promise.resolve();
  return Object.freeze({load,observe(status){const work=queue.then(async()=>{
    const old=await load(),next={version:1,...pin,epoch:status?.epoch,revision:status?.latest?.revision,digest:status?.latest?.digest};
    if(status?.protocol!==2||status.networkId!==pin.networkId||status.ownerId!==pin.ownerId||!valid(next)||next.revision<1||next.epoch<old.epoch||next.revision<old.revision||(next.revision===old.revision&&next.digest!==old.digest))throw Error('DCE authority rollback refused');
    if(next.epoch===old.epoch&&next.revision===old.revision)return old;
    const temp=file+'.'+randomUUID()+'.tmp';try{const h=await open(temp,'wx',0o600);try{await h.writeFile(JSON.stringify(next)+'\n');await h.sync();}finally{await h.close();}await replacePrivateFile(temp,file);await flush();}finally{await unlink(temp).catch(e=>{if(e.code!=='ENOENT')throw e;});}return next;
  });queue=work.catch(()=>{});return work;}});
}
