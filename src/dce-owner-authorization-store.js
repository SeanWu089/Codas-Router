import path from 'node:path';
import {readdir,readFile} from 'node:fs/promises';
import {createDcePrivateStorage} from './dce-private-storage.js';
import {publishNewPrivateFile,isNetworkId,isNodeId} from './network-identity.js';
import {verifyOwnerDecision,ownerDecisionDigest,validateOwnerDecisionTransition} from './dce-owner-authorization.js';

// One protected append-only log per enrolled target, separate from network
// membership and election state. Native host supplies its verified private
// directory. Cross-host authority still needs a transactional Witness store.
export function createOwnerAuthorizationStore({directory,identity,issuer,platform,ownerPublicKey,verifyPrivateDirectory}={}){
  if(!isNetworkId(identity?.networkId)||!isNetworkId(identity?.ownerId)||!isNodeId(identity?.nodeId)||
    !['darwin','win32','android'].includes(platform))throw Error('DCE_OWNER_STORE_IDENTITY_REQUIRED');
  const storage=createDcePrivateStorage({directory,verifyPrivateDirectory});
  const prefix='workspace-owner-decision-';
  const match=/^workspace-owner-decision-([1-9][0-9]*)\.json$/;
  const file=n=>path.join(directory,prefix+n+'.json');
  function bound(packet){
    const d=verifyOwnerDecision(packet,ownerPublicKey),r=d.request;
    if(r.networkId!==identity.networkId||r.ownerId!==identity.ownerId||r.nodeId!==identity.nodeId||
      r.issuer!==issuer||r.platform!==platform)throw Error('DCE_OWNER_STORE_IDENTITY_MISMATCH');
    return d;
  }
  function chain(previous,next){
    bound(next);if(previous)bound(previous);
    validateOwnerDecisionTransition(previous,next,ownerPublicKey);
  }
  async function load(){
    await storage.check();
    const names=await readdir(directory);
    const sequence=names.map(n=>match.exec(n)).filter(Boolean).map(m=>Number(m[1])).sort((a,b)=>a-b);
    if(sequence.length>10000||sequence.some((n,i)=>!Number.isSafeInteger(n)||n!==i+1))throw Error('DCE_OWNER_STORE_CHAIN_INVALID');
    let previous=null;
    for(const n of sequence){
      const name=file(n);
      await storage.checkFile(name,131072);
      const packet=JSON.parse(await readFile(name,'utf8'));
      if(bound(packet).sequence!==n)throw Error('DCE_OWNER_STORE_CHAIN_INVALID');
      chain(previous,packet);previous=packet;
    }
    return previous;
  }
  async function compareAndSwap(expected,next){
    const previous=await load();
    const current=previous?ownerDecisionDigest(previous,ownerPublicKey):null;
    if(expected!==current)return false;
    chain(previous,next);
    const n=bound(next).sequence,name=file(n);
    try{await publishNewPrivateFile(name,next);}catch(e){if(e.code==='EEXIST')return false;throw e;}
    await storage.flush();
    await storage.checkFile(name,131072);
    const written=JSON.parse(await readFile(name,'utf8'));
    if(ownerDecisionDigest(written,ownerPublicKey)!==ownerDecisionDigest(next,ownerPublicKey))throw Error('DCE_OWNER_STORE_WRITE_UNVERIFIED');
    return true;
  }
  return Object.freeze({load,compareAndSwap});
}
