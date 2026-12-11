import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { stageNetworkRouter } from '../scripts/windows/stage-network-router.mjs';

test('Windows preview stages standalone Router from same source and no private state', async t=>{
  const temp = await mkdtemp(path.join(os.tmpdir(),'codas-network-package-'));
  t.after(()=>rm(temp,{recursive:true,force:true}));
  const dest=path.join(temp,'network-router');
  const hashes=await stageNetworkRouter(dest);
  assert.ok(hashes['onboarding-controller.js']);
  assert.ok(hashes['network-identity.js']);
  assert.ok(hashes['dce-desktop-candidate.js']);
  assert.ok(hashes['dce-production-profile.js']);
  assert.ok(hashes['dce-production-issuer.js']);
  assert.equal(typeof (await import(pathToFileURL(path.join(dest,'src','dce-production-profile.js')).href)).prepareProductionDceProfile,'function');
  assert.equal(typeof (await import(pathToFileURL(path.join(dest,'src','dce-production-profile.js')).href)).stageProductionProvisioning,'function');
  assert.equal(typeof (await import(pathToFileURL(path.join(dest,'src','dce-desktop-candidate.js')).href)).startDceDesktopCandidate,'function');
  assert.deepEqual((await readdir(dest)).sort(),['node_modules','package.json','source-manifest.json','src']);
  assert.deepEqual(JSON.parse(await readFile(path.join(dest,'source-manifest.json'))),hashes);
  const require=createRequire(path.join(dest,'src','dce-wss-member.js'));
  const lock=JSON.parse(await readFile(new URL('../package-lock.json',import.meta.url)));
  for(const [name,entry] of Object.entries(lock.packages).filter(([key])=>key.startsWith('node_modules/'))){
    const pkg=JSON.parse(await readFile(path.join(dest,name,'package.json')));
    assert.equal(pkg.version,entry.version);
  }
  for(const name of ['ws','https-proxy-agent']){
    const relative=path.relative(await realpath(path.join(dest,'node_modules')),await realpath(require.resolve(name)));
    assert.ok(!relative.startsWith('..')&&!path.isAbsolute(relative),name+' must resolve inside staged runtime');
  }
  assert.equal(typeof (await import(pathToFileURL(path.join(dest,'src','dce-wss-member.js')).href)).startDceWssMember,'function');
  assert.equal(typeof (await import(pathToFileURL(path.join(dest,'src','onboarding-controller.js')).href)).OnboardingController,'function');
  await assert.rejects(stageNetworkRouter(dest),{code:'EEXIST'});
});
