import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign,randomUUID} from 'node:crypto';
import {mkdtemp,realpath,mkdir,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {newNetworkIdentity} from '../src/network-identity.js';
import {prepareNativeRootReview} from '../src/dce-native-root-review.js';
import {reviewInChrome} from '../src/dce-owner-chrome.js';
import {OWNER_GRANT_UNTIL_REVOKED,verifyOwnerDecision,ownerDecisionDigest,currentOwnerAuthorization,validateOwnerDecisionTransition} from '../src/dce-owner-authorization.js';

test('native browser review grants until revoked, renews only with consent and survives years',async t=>{
  const home=await realpath(await mkdtemp(path.join(os.tmpdir(),'codas-chrome-long-grant-')));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const root=path.join(home,'project');await mkdir(root);
  const n=newNetworkIdentity(),identity={networkId:n.networkId,ownerId:n.ownerId,nodeId:n.coreNodeId};
  const keys=generateKeyPairSync('ed25519'),ownerPublicKey=keys.publicKey.export({type:'spki',format:'der'}).toString('base64url');
  const scope={identity,issuer:'https://fixture.example.test',platform:process.platform==='win32'?'win32':'darwin',home,protectedRoots:[],ownerPublicKey};
  let previous=null,pending=null,requestId=null,signs=0,consent=true;
  const id=randomUUID();
  const signer={publicKey:async()=>ownerPublicKey,sign:async bytes=>{signs++;return sign(null,bytes,keys.privateKey).toString('base64url');}};
  const fetchFn=async(url,opts)=>{
    const action=new URL(url).pathname.split('/').at(-1),{payload}=JSON.parse(opts.body);
    let result;
    if(action==='owner-request'){pending=payload.request;result={accepted:true};}
    else if(action==='owner-pair'){requestId=payload.requestId;result={id};}
    else if(action==='owner-pair-state')result={ready:true,requestId,previous};
    else if(action==='owner-stage'){
      const packet=payload.decision,d=validateOwnerDecisionTransition(previous,packet,ownerPublicKey);
      if(d.operation!=='revoke')assert.deepEqual(d.request,pending);
      previous=packet;result={digest:ownerDecisionDigest(packet,ownerPublicKey)};
    }else if(action==='owner-current')result={digest:ownerDecisionDigest(previous,ownerPublicKey)};
    else throw Error('unexpected action '+action);
    return Response.json({result});
  };
  const draft=()=>prepareNativeRootReview({...scope,paths:[root]});
  const run=d=>reviewInChrome({scope,secret:'a'.repeat(64),draft:d,stillValid:async()=>true,signer,fetchFn,interval:1,openBrowser:async()=>{},confirm:async r=>{
    if(r.operation!=='revoke'){assert.equal(r.expiresAt,OWNER_GRANT_UNTIL_REVOKED);assert.equal(r.untilRevoked,true);assert.deepEqual(r.roots,[root]);}return consent;
  }});
  const p=await run(draft()),d=verifyOwnerDecision(p,ownerPublicKey);
  assert.equal(d.expiresAt,OWNER_GRANT_UNTIL_REVOKED);
  const current=clock=>currentOwnerAuthorization({...scope,localRoots:[root],store:{load:async()=>previous},latestDigest:async()=>ownerDecisionDigest(previous,ownerPublicKey),clock});
  assert.ok(await current(()=>d.issuedAt+3600001));
  assert.ok(await current(()=>d.issuedAt+3650*86400000));
  assert.equal(await current(()=>d.expiresAt),null);
  consent=false;await assert.rejects(run(draft()),/CONSENT_REQUIRED/);assert.equal(signs,1);
  consent=true;const renewed=await run(draft());assert.equal(renewed.decision.operation,'renew');assert.equal(renewed.decision.sequence,2);
  const revoked=await run(null);assert.equal(revoked.decision.operation,'revoke');assert.equal(await current(Date.now),null);
});
