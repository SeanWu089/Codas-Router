import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {realpath,mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {newNetworkIdentity} from './router/src/network-identity.js';
import {approveLocal,checkLaunch,consumeLaunch} from './owner-session.mjs';
function fixture(){
 const identity=newNetworkIdentity(),k=generateKeyPairSync('ed25519');
 const profile={networkId:identity.networkId,ownerId:identity.ownerId,nodeId:identity.coreNodeId,
  ownerPublicKey:k.publicKey.export({type:'spki',format:'der'}).toString('base64url'),publicIssuer:'https://example.test',
  executionRoots:['/fixture'],mode:'local-router',transport:'shared-wss-v1',localConsent:true};
 const owner={identity,ownerPublicKey:k.publicKey.export({type:'spki',format:'pem'}),ownerPrivateKey:k.privateKey.export({type:'pkcs8',format:'pem'})};
 return {profile,clock:()=>1800000000000,readOwner:async()=>owner,unchanged:async()=>true,confirm:async()=>true};
}
test('Mac signed session is short, pinned and bound to the enrolled device',async t=>{
 const f=fixture(),p=f.profile;
 const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'mac-grant-')));
 t.after(()=>rm(root,{recursive:true,force:true}));
 p.executionRoots=[root];
 const g=await approveLocal(f);
 assert.equal(await checkLaunch(g,p,f.clock),f.clock()+3600000);
 await consumeLaunch(root,g,p,f.clock);
 await assert.rejects(consumeLaunch(root,g,p,f.clock),{code:"EEXIST"});
 await assert.rejects(checkLaunch(g,p,()=>f.clock()+180001));
 await assert.rejects(checkLaunch(g,p,()=>f.clock()+3600000));
 await assert.rejects(checkLaunch(g,{...p,nodeId:fixture().profile.nodeId},f.clock));
 g.payload.expiresAt++;
 await assert.rejects(checkLaunch(g,p,f.clock));
});
test('cancel before opening signer',async()=>{
 let reads=0;
 await assert.rejects(approveLocal({...fixture(),confirm:async()=>false,readOwner:async()=>{reads++}}),/CONSENT/);
 assert.equal(reads,0);
});
test('wrong owner and changes during review fail closed',async()=>{
 const f=fixture(),other=fixture();
 await assert.rejects(approveLocal({...f,readOwner:other.readOwner}),/MISMATCH/);
 let n=0;
 await assert.rejects(approveLocal({...f,unchanged:async()=>++n===1}));
});
