import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {tpnJournal} from '../src/tpn-journal.js';
import {session} from '../scripts/mac/codas-client.mjs';

test('connector retransmission keeps a stable receipt across operation IDs and restart',async()=>{
 const db=new DatabaseSync(':memory:');
 const storage={sql:{exec:(sql,...params)=>db.prepare(sql).all(...params)},sync:async()=>{}};
 const rpcKey=randomUUID();
 let now=Date.now();
 const send=cmd=>tpnJournal(storage,()=>now).reserve('actor',now+'.'+randomUUID(),'Mac','grant',{cmd},rpcKey);
 try {
   const first=await send('pwd');
   now+=1000;
   assert.equal((await send('pwd')).error,'operation_reserved');
   first.finish('completed');
   assert.equal((await send('pwd')).error,'operation_completed');
   assert.equal((await send('ls')).error,'operation_conflict');
 } finally { db.close(); }
});
test('receipt survives journal restart, never replays after expiry and never persists command text',async()=>{
 const db=new DatabaseSync(':memory:');
 const storage={sql:{exec:(sql,...params)=>db.prepare(sql).all(...params)},sync:async()=>{}};
 let now=Date.now();
 const make=()=>tpnJournal(storage,()=>now);
 let j=make();
 const op=now+'.'+randomUUID();
 const reserve=(cmd='private')=>j.reserve('first',op,'A','d',{cmd});
 const r=await reserve();
 j=make();
 assert.equal((await reserve()).error,'operation_reserved');
 assert.equal((await reserve('other')).error,'operation_conflict');
 r.finish('completed');
 assert.equal((await reserve()).error,'operation_completed');
 assert.equal(JSON.stringify(db.prepare('SELECT * FROM tpn_operations').all()).includes('private'),false);
 assert.equal(j.bind('a','A','d'),true);
 assert.equal(j.bind('a','B','d'),false);
 assert.equal(make().lookup('a').node,'A');
 now+=86400001;
 assert.equal(j.lookup('a'),undefined);
 assert.equal((await reserve()).error,'invalid_operation');
 db.close();
});
test('one login, rotate before expiry, no replay on disconnect and revoke current refresh family',async()=>{
 let now=Date.now(),logins=0,rotations=0,calls=0,revoke=0;
 const post=async(path,p,t,op)=>{
   if(path==='/token'){
     if(rotations++)assert.equal(p.get('refresh_token'),'r1');
     return {access_token:'a'+rotations,refresh_token:'r'+rotations,expires_in:60};
   }
   if(path==='/revoke'){assert.equal(p.get('token'),'r2');revoke++;return;}
   if(path==='/oauth/token-status')throw Error('HTTP_401');
   assert.ok(op);assert.equal(t,'a'+rotations);
   if(++calls===2)throw Error('interrupted');
   return {jsonrpc:'2.0',id:p.id,result:{}};
 };
 const api=session('https://fixture.example',post,async()=>{logins++;return {};},()=>now);
 const call=()=>api.call({jsonrpc:'2.0',method:'tools/call',params:{name:'exec_command',arguments:{cmd:'echo test'}},id:1});
 await call();now+=32000;await assert.rejects(call(),/interrupted/);
 await api.close();
 assert.deepEqual([logins,rotations,calls,revoke],[1,2,2,1]);
});

import {LocalWorkspacePolicy,devspaceProtection} from '../src/local-workspace-policy.js';
import {mkdtempSync,realpathSync,mkdirSync,writeFileSync,lstatSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
test('only exact pinned linked checkout is eligible for native review',t=>{
 const home=realpathSync(mkdtempSync(tmpdir()+'/review-'));
 t.after(()=>rmSync(home,{recursive:true,force:true}));
 const root=home+'/.devspace/worktrees/review',source=home+'/Desktop/project',meta=source+'/.git/worktrees/review';
 for(const p of [root,meta,root+'/src',home+'/.devspace/worktrees/other'])mkdirSync(p,{recursive:true});
 const policy=new LocalWorkspacePolicy({home,protectedRoots:[devspaceProtection(home,home)]});
 assert.throws(()=>policy.grantRoot(root));
 const {dev,ino}=lstatSync(root);
 writeFileSync(home+'/review-worktree.json',JSON.stringify({dev,ino,root,source}),{mode:0o600});
 writeFileSync(root+'/.git','gitdir: '+meta);
 assert.throws(()=>policy.grantRoot(root));
 writeFileSync(meta+'/gitdir',root+'/.git');
 for(const v of [home+'/.devspace',root+'/src',home+'/.devspace/worktrees',home+'/.devspace/worktrees/other'])assert.throws(()=>policy.grantRoot(v));
 assert.equal(policy.grantRoot(root).path,root);
 writeFileSync(meta+'/gitdir','moved');
 assert.throws(()=>policy.openWorkspace(root));
});
