// Exercise the actual detached host and native ACL adapter, with an isolated
// temporary LOCALAPPDATA and a synthetic worker. Never start a real Router.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {mkdtemp,mkdir,copyFile,writeFile,readFile,rm,stat} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const runtime=fileURLToPath(new URL('../',import.meta.url));
const eventually=async(fn,timeout=30000)=>{const end=Date.now()+timeout;while(Date.now()<end){const result=await fn();if(result)return result;await sleep(100);}assert.fail('condition timed out');};
test('Windows actual detached host survives three renderer processes and exits only on explicit stop',{skip:process.platform!=='win32',timeout:180000},async t=>{
  const root=await mkdtemp(path.join(process.cwd(),'codas-runtime-fixture-'));const bin=path.join(root,'runtime'),data=path.join(root,'local-data');await mkdir(bin);await mkdir(data);
  const record=path.join(data,'CodasWindowsRuntime','network-v2','session.json');
  for(const name of ['desktop-runtime-bridge.mjs','runtime-session.mjs','network-state-acl.mjs'])await copyFile(path.join(runtime,name),path.join(bin,name));
  await writeFile(path.join(bin,'desktop-worker.mjs'),`import {createInterface} from 'node:readline';let active=false;const send=v=>console.log(JSON.stringify(v));const r=createInterface({input:process.stdin});r.on('line',line=>{const m=JSON.parse(line);if(m.type==='start'&&!active){active=true;send({type:'state',value:'reconnecting'});}if(m.type==='stop')process.exit(0);});r.on('close',()=>process.exit(3));setInterval(()=>{if(active)send({type:'coreCandidate',value:{mode:'dce',coreEpoch:17,coreRole:'core',coreRunning:true,candidateRunning:true,executionEnabled:true,fixtureWorkerPid:process.pid}});},250);`);
  const env={...process.env};for(const key of Object.keys(env))if(key.toLowerCase()==='localappdata')delete env[key];env.LOCALAPPDATA=data;const clients=[];
  function launch(mode){const child=spawn(process.execPath,[path.join(bin,'desktop-runtime-bridge.mjs'),mode],{env,cwd:bin,windowsHide:true,stdio:['pipe','pipe','pipe']});const events=[];let stderr='';child.stderr.on('data',b=>stderr+=b.toString());child.stdin.on('error',()=>{});createInterface({input:child.stdout}).on('line',line=>events.push(JSON.parse(line)));const done=new Promise(resolve=>child.once('exit',code=>resolve(code)));const c={child,events,done,send:v=>child.stdin.write(JSON.stringify(v)+'\n'),get stderr(){return stderr;}};clients.push(c);return c;}
  async function stopFixture(){const c=launch('attach');await eventually(()=>c.events.some(e=>e.type==='runtimeAttached'),15000);c.send({type:'stop'});await c.done;}
  t.after(async()=>{for(const c of clients)c.child.stdin.end();if(await stat(record).then(()=>true,()=>false)){try{await stopFixture();}catch{}}for(const c of clients)if(c.child.exitCode===null)c.child.kill();await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:200});});
  let c=launch('start');c.send({type:'start',localConsent:true,authorizationMode:'session-v1'});const status=await eventually(()=>{const error=c.events.find(e=>e.type==='error');if(error)assert.fail('runtime start: '+error.code);if(c.child.exitCode!==null)assert.fail('runtime client exit: '+c.child.exitCode);return c.events.find(e=>e.type==='coreCandidate');},60000);const worker=status.value.fixtureWorkerPid;const host=JSON.parse(await readFile(record,'utf8')).pid;assert.ok(worker>0&&host>0&&worker!==host);c.child.stdin.end();assert.equal(await c.done,0);
  for(let i=0;i<3;i++){c=launch('attach');const receipt=await eventually(()=>c.events.find(e=>e.type==='runtimeAttached'));assert.equal(receipt.started,true);const snapshot=await eventually(()=>c.events.find(e=>e.type==='coreCandidate'));assert.equal(snapshot.value.fixtureWorkerPid,worker);assert.equal(snapshot.value.coreEpoch,17);assert.equal(JSON.parse(await readFile(record,'utf8')).pid,host);if(i<2){c.child.stdin.end();assert.equal(await c.done,0);}}
  const stop=launch('stop');assert.equal(await stop.done,0);assert.ok(stop.events.some(e=>e.type==='runtimeHostExited'&&e.verified));await c.done;await eventually(async()=>!(await stat(record).then(()=>true,()=>false)));const idle=launch('attach');assert.equal(await idle.done,0);assert.equal(idle.events.length,0);
});
