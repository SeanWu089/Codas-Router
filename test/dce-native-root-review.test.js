import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync, sign} from 'node:crypto';
import {mkdtemp,realpath,mkdir,rename,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {newNetworkIdentity} from '../src/network-identity.js';
import {verifyOwnerDecision} from '../src/dce-owner-authorization.js';
import {prepareNativeRootReview,revalidateNativeRootReview,issueReviewedNativeRootDecision} from '../src/dce-native-root-review.js';

async function fixture(t){
 const home=await realpath(await mkdtemp(path.join(os.tmpdir(),'codas-native-review-'))); t.after(()=>rm(home,{recursive:true,force:true}));
 const a=path.join(home,'project-a'),b=path.join(home,'project-b'),secret=path.join(home,'private');
 for(const p of [a,b,secret])await mkdir(p);
 const net=newNetworkIdentity(),identity={networkId:net.networkId,ownerId:net.ownerId,nodeId:net.coreNodeId};
 const keys=generateKeyPairSync('ed25519'),ownerPublicKey=keys.publicKey.export({type:'spki',format:'der'}).toString('base64url');
 let now=1800000000000,signs=0;const clock=()=>now;
 const scope={home,identity,issuer:'https://fixture.example.test',platform:process.platform==='win32'?'win32':'darwin',protectedRoots:[secret],clock};
 let draft=prepareNativeRootReview({...scope,paths:[a,b]});
 const signer={publicKey:async()=>ownerPublicKey,sign:async bytes=>{signs++;return sign(null,bytes,keys.privateKey).toString('base64url');}};
 const issue=(extra={})=>issueReviewedNativeRootDecision({...scope,draft,readCurrentDraft:async()=>draft,authorizeRequest:async()=>true,confirm:async()=>true,ownerPublicKey,signer,expiresAt:clock()+3600000,...extra});
 return {a,b,secret,scope,ownerPublicKey,issue,get draft(){return draft;},set draft(v){draft=v;},get signs(){return signs;},advance(ms){now+=ms;}};
}
test('native root draft is canonical and review signs only the exact authenticated selection',async t=>{
 const f=await fixture(t);assert.deepEqual(f.draft.request.roots,[f.a,f.b]);assert.equal(f.signs,0);
 assert.deepEqual(revalidateNativeRootReview({...f.scope,draft:f.draft}).roots,[f.a,f.b]);
 const packet=await f.issue({confirm:async review=>{assert.deepEqual(review.roots,[f.a,f.b]);assert.ok(review.permissionWarning);return true;}});
 assert.deepEqual(verifyOwnerDecision(packet,f.ownerPublicKey).roots,[f.a,f.b]);assert.equal(f.signs,1);
});
test('declined, unavailable authority, changed draft and expired request never sign',async t=>{
 const f=await fixture(t);await assert.rejects(f.issue({confirm:async()=>false}));await assert.rejects(f.issue({authorizeRequest:async()=>false}));
 await assert.rejects(f.issue({confirm:async()=>{f.draft={...f.draft,version:2};return true;}}));assert.equal(f.signs,0);
 f.draft=prepareNativeRootReview({...f.scope,paths:[f.a]});f.advance(16*60000);await assert.rejects(f.issue());assert.equal(f.signs,0);
});
test('replaced directory identity, protected directories and overlapping roots are refused',async t=>{
 const f=await fixture(t);assert.throws(()=>prepareNativeRootReview({...f.scope,paths:[f.secret]}));assert.throws(()=>prepareNativeRootReview({...f.scope,paths:[f.a,f.a]}));assert.throws(()=>prepareNativeRootReview({...f.scope,paths:[f.scope.home]}));
 await assert.rejects(f.issue({confirm:async()=>{await rename(f.a,f.a+'-old');await mkdir(f.a);return true;}}));assert.equal(f.signs,0);
});
test('tampered request roots, wrong identity and empty selection cannot be authorized',async t=>{
 const f=await fixture(t);const draft=structuredClone(f.draft);draft.request.roots=[f.a];assert.throws(()=>revalidateNativeRootReview({...f.scope,draft}));assert.throws(()=>revalidateNativeRootReview({...f.scope,draft:f.draft,identity:{}}));assert.throws(()=>prepareNativeRootReview({...f.scope,paths:[]}));await assert.rejects(f.issue({draft}));assert.equal(f.signs,0);
});
