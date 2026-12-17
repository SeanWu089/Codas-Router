import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,copyFile,rm,readFile,readdir} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';

test('changed Preview identity blocks both plan and apply before candidate execution or service stop',{skip:process.platform!=='darwin'},async t=>{
  const home=await mkdtemp(path.join(os.tmpdir(),'Preview identity '));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const scripts=fileURLToPath(new URL('../scripts/mac/',import.meta.url));
  const current=path.join(home,'Applications','Codas DCE Preview.app');
  const next=path.join(home,'Next.app');
  const run=(file,...args)=>spawnSync(file,args,{encoding:'utf8',env:{HOME:home,PATH:'/usr/bin:/bin'}});
  for(const app of [current,next]){
    const dir=path.join(app,'Contents');
    await mkdir(path.join(dir,'MacOS'),{recursive:true});
    await mkdir(path.join(dir,'Resources'));
    await copyFile('/usr/bin/true',path.join(dir,'MacOS','Preview'));
    await writeFile(path.join(dir,'Info.plist'),'<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Preview</string><key>CFBundleIdentifier</key><string>com.codassol.codasDcePreview</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>');
    await writeFile(path.join(dir,'Resources','version'),app===current?'one':'two');
    const sign=run('/usr/bin/codesign','--force','--sign','-',app);
    assert.equal(sign.status,0,sign.stderr);
  }
  const compare=(a,b)=>run('/bin/bash',scripts+'dce-signing-continuity.sh',a,b);
  const same=compare(current,current);
  assert.equal(same.status,0,same.stderr);
  assert.equal(compare(current,next).status,3);
  for(const phase of ['--plan','--apply']){
    const r=run('/bin/bash',scripts+'dce-preview-update.sh',phase,next);
    assert.notEqual(r.status,0);
    assert.match(r.stderr,/SIGNING_IDENTITY_CHANGED/);
  }
  assert.equal(await readFile(path.join(current,'Contents/Resources/version'),'utf8'),'one');
  assert.deepEqual(await readdir(path.join(home,'Applications')),['Codas DCE Preview.app']);
  await writeFile(path.join(next,'Contents/Resources/version'),'altered');
  assert.match(compare(current,next).stderr,/CANDIDATE_SIGNATURE_UNVERIFIED/);
});
