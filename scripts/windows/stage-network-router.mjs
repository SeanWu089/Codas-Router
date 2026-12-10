import { mkdir, readdir, copyFile, writeFile, readFile, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const root = fileURLToPath(new URL('../../', import.meta.url));
export async function stageNetworkRouter(destination) {
  if (!path.isAbsolute(destination)) throw new Error('Absolute staging destination required');
  const source = path.join(root,'src');
  // Only tracked-style source modules, never state, private profiles or ZIPs.
  const entries = (await readdir(source,{withFileTypes:true})).filter(e=>e.name.endsWith('.js'));
  if (entries.some(e=>!e.isFile() || !/^[a-z][a-z0-9-]*\.js$/.test(e.name))) {
    throw new Error('Unexpected source entry');
  }
  if (!entries.some(e=>e.name==='onboarding-controller.js')) throw new Error('Missing onboarding controller');
  await mkdir(destination); // Must be a newly created directory.
  const dir = path.join(destination,'src');
  await mkdir(dir);
  const hashes = {};
  for (const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))) {
    const input = path.join(source,entry.name), output = path.join(dir,entry.name);
    if (!(await lstat(input)).isFile()) throw new Error('Source changed');
    await copyFile(input,output,constants.COPYFILE_EXCL);
    hashes[entry.name] = createHash('sha256').update(await readFile(output)).digest('hex');
    if (hashes[entry.name] !== createHash('sha256').update(await readFile(input)).digest('hex')) {
      throw new Error('Staging integrity check failed');
    }
  }
  await writeFile(path.join(destination,'package.json'),JSON.stringify({
    name:'codas-network-router-preview',private:true,type:'module'
  })+'\n',{flag:'wx'});
  await writeFile(path.join(destination,'source-manifest.json'),JSON.stringify(hashes,null,2)+'\n',{flag:'wx'});
  return hashes;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const hashes=await stageNetworkRouter(process.argv[2]);
  console.log('Staged '+Object.keys(hashes).length+' reviewed source modules.');
}
