import { mkdir, readdir, copyFile, writeFile, readFile, lstat, cp } from 'node:fs/promises';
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
  // Bundle the exact locked pure-JS transport dependency closure. Do not
  // rely on repository or global node_modules when launched after installation.
  const lock=JSON.parse(await readFile(path.join(root,'package-lock.json'),'utf8'));
  const dependencies=lock.packages[''].dependencies;
  const packages=Object.entries(lock.packages).filter(([name])=>name.startsWith('node_modules/'));
  const modules=path.join(destination,'node_modules');
  await mkdir(modules);
  for(const [name,entry] of packages){
    if(!/^node_modules\/[a-z][a-z0-9-]*$/.test(name)||!entry.integrity||entry.optional)throw Error('Unexpected locked Router dependency');
    const input=path.join(root,name), output=path.join(destination,name);
    if(!(await lstat(input)).isDirectory())throw Error('Router dependency is not a directory: '+name);
    const pkg=JSON.parse(await readFile(path.join(input,'package.json'),'utf8'));
    if(pkg.name!==name.slice('node_modules/'.length)||pkg.version!==entry.version)throw Error('Router dependency version mismatch: '+name);
    await cp(input,output,{recursive:true,force:false,errorOnExist:true});
  }
  await writeFile(path.join(destination,'package.json'),JSON.stringify({
    name:'codas-network-router-preview',private:true,type:'module',dependencies
  })+'\n',{flag:'wx'});
  await writeFile(path.join(destination,'source-manifest.json'),JSON.stringify(hashes,null,2)+'\n',{flag:'wx'});
  return hashes;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const hashes=await stageNetworkRouter(process.argv[2]);
  console.log('Staged '+Object.keys(hashes).length+' reviewed source modules.');
}
