// Both desktop packages use this checkout's reviewed Router modules.
import {mkdir,readdir,copyFile,readFile,lstat} from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';

const root=fileURLToPath(new URL('../../',import.meta.url));
export async function stageRouterSource(destination) {
  if(!path.isAbsolute(destination)||!(await lstat(destination)).isDirectory())throw Error('Staging directory required');
  const source = path.join(root,'src');
  if (!(await lstat(source)).isDirectory()) throw Error('Unexpected Router source');
  // Only tracked-style source modules, never state, private profiles or ZIPs.
  const entries = (await readdir(source,{withFileTypes:true})).filter(e=>e.name.endsWith('.js'));
  if (entries.some(e=>!e.isFile() || !/^[a-z][a-z0-9-]*\.js$/.test(e.name))) {
    throw new Error('Unexpected source entry');
  }
  for (const module of ['onboarding-controller','dce-desktop-candidate','dce-wss-member','dce-workspace-grant','tpn-target','tpn-probe']) {
    if (!entries.some(e=>e.name===module+'.js')) throw Error('Missing shared Router module: '+module);
  }
  const dir = path.join(destination,'src');
  await mkdir(dir);
  const hashes = {};
  // Include only the static dependencies of election and OAuth, never private state.
  const ingress = ['cloudflare-witness-core.js','public-oauth-pkce.js','refresh-token-rotation.js',
    'oauth-dynamic-clients.js','local-refresh-authority.js'];
  if (!(await lstat(path.join(source,'ingress'))).isDirectory()) throw Error('Unexpected ingress directory');
  await mkdir(path.join(dir,'ingress'));
  const files = [...entries.map(e=>e.name), ...ingress.map(name=>'ingress/'+name)];
  for (const name of files.sort()) {
    const input = path.join(source,name), output = path.join(dir,name);
    if (!(await lstat(input)).isFile()) throw new Error('Source changed');
    await copyFile(input,output,constants.COPYFILE_EXCL);
    hashes[name] = createHash('sha256').update(await readFile(output)).digest('hex');
    if (hashes[name] !== createHash('sha256').update(await readFile(input)).digest('hex')) {
      throw new Error('Staging integrity check failed');
    }
  }
  return hashes;
}
