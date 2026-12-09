import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { stageNetworkRouter } from '../scripts/windows/stage-network-router.mjs';

test('Windows preview stages standalone Router from same source and no private state', async t=>{
  const temp = await mkdtemp(path.join(os.tmpdir(),'codas-network-package-'));
  t.after(()=>rm(temp,{recursive:true,force:true}));
  const dest=path.join(temp,'network-router');
  const hashes=await stageNetworkRouter(dest);
  assert.ok(hashes['onboarding-controller.js']);
  assert.ok(hashes['network-identity.js']);
  assert.ok(hashes['dce-desktop-candidate.js']);
  assert.equal(typeof (await import(pathToFileURL(path.join(dest,'src','dce-desktop-candidate.js')).href)).startDceDesktopCandidate,'function');
  assert.deepEqual((await readdir(dest)).sort(),['package.json','source-manifest.json','src']);
  assert.deepEqual(JSON.parse(await readFile(path.join(dest,'source-manifest.json'))),hashes);
  assert.equal(typeof (await import(pathToFileURL(path.join(dest,'src','onboarding-controller.js')).href)).OnboardingController,'function');
  await assert.rejects(stageNetworkRouter(dest),{code:'EEXIST'});
});
