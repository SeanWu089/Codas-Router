// Assemble in a new private staging folder. No personal state or credentials.
import {stageRouterSource} from '../shared/stage-router-source.mjs';
import fs from 'node:fs';
import path from 'node:path';
const [runtime,out]=process.argv.slice(2);
const src=path.resolve(import.meta.dirname,'../../clients/macos/runtime');
fs.mkdirSync(out,{mode:0o700});
for(const name of ['controller','directory-access','personal-context','managed-backend','owner-session','owner-v2','smoke']){
  const file=name+'.mjs';
  let body=fs.readFileSync(path.join(name==='smoke'?runtime:src,file),'utf8');
  if(name==='smoke'){
    const point="  console.log('PASS bundled";
    if(!body.includes(point))throw Error('Review smoke entry');
    body=body.replace(point, String.raw`  const run=(name,args)=>call('tools/call',{name,arguments:{workspace_id:data.workspace_id,...args}});
  await run('apply_patch',{patch:'*** Begin Patch\n*** Add File: check.txt\n+runtime-ok\n*** End Patch'});
  const command=await run('exec_command',{cmd:'cat check.txt'});
  assert.equal(command.structuredContent.exit_code,0);
  assert.ok(command.structuredContent.result.includes('runtime-ok'));
  console.log('PASS patch and command');
`+point);
  }
  if(name==='controller'){
    if(!body.includes('const controller = fileURLToPath(import.meta.url);'))throw Error('Review controller entry');
    body=body.replace('const controller = fileURLToPath(import.meta.url);',"const controller = path.resolve(process.execPath,'../../controller.mjs');");
  }
  if(name==='managed-backend'){
    if(!body.includes('const runtimeDir = path.dirname(fileURLToPath(import.meta.url));'))throw Error('Review backend entry');
    body=body.replace('const runtimeDir = path.dirname(fileURLToPath(import.meta.url));',"const runtimeDir = path.resolve(process.execPath,'../..');");
  }
  fs.writeFileSync(path.join(out,file),body,{mode:0o600});
}
fs.copyFileSync(path.resolve(src,'../../shared/runtime/workspace-context.mjs'),path.join(out,'workspace-context.mjs'));
fs.mkdirSync(path.join(out,'router'));
// The host supplies the native binaries. Never inherit a stale JS Router.
const router=path.resolve(out,'router');
const hashes=await stageRouterSource(router);
for(const relative of process.argv.slice(4)){
  if(!Object.hasOwn(hashes,relative))throw Error('Unrecognized Router file');
}
const {dependencies}=JSON.parse(fs.readFileSync(path.resolve(src,'../../../package.json'),'utf8'));
fs.writeFileSync(path.join(router,'package.json'),JSON.stringify({
  name:'codas-network-router-preview',private:true,type:'module',dependencies
})+'\n',{flag:'wx'});
