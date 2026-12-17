import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {generateKeyPairSync} from 'node:crypto';
import {releaseStore} from '../clients/macos/runtime/release-store.mjs';

test('signed Mac release selection, rollback and corrupt file rejection',{skip:process.platform==='win32'},t=>{
  const parent=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'release test ')));
  t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
  const root=path.join(parent,'store'),host=path.join(parent,'host');
  fs.mkdirSync(root,{mode:0o700});
  fs.mkdirSync(host+'/router/src',{recursive:true});
  for(const n of ['controller','directory-access','personal-context','managed-backend','workspace-context','owner-session','owner-v2','smoke'])
    fs.writeFileSync(host+'/'+n+'.mjs','export {};',{mode:0o600});
  fs.writeFileSync(host+'/router/package.json','{}',{mode:0o600});
  const keys=generateKeyPairSync('ed25519'),store=releaseStore(root,host,keys.publicKey);
  const a=store.install(host,keys.privateKey);
  store.activate(a);
  fs.writeFileSync(host+'/router/src/change.js','export {};',{mode:0o600});
  assert.throws(()=>store.install(host,generateKeyPairSync('ed25519').privateKey));
  const b=store.install(host,keys.privateKey);
  assert.notEqual(a,b);
  store.activate(b,a);
  assert.deepEqual(store.current(),{id:b,previous:a});
  store.activate(a,b);
  assert.equal(store.current().id,a);
  assert.throws(()=>store.activate('../host'));
  fs.appendFileSync(store.check(b)+'/controller.mjs','// modified');
  assert.throws(()=>store.activate(b,a));
  assert.equal(store.current().id,a);
  const link=store.check(a)+'/devspace';
  fs.unlinkSync(link);
  fs.symlinkSync(parent,link);
  assert.throws(()=>store.current());
});
