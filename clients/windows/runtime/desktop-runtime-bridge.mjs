// Shared Standard/Debug runtime entrypoint. Detached host owns one worker;
// renderer attach/detach never changes node consent or election state.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {randomBytes} from 'node:crypto';
import {lstat,readFile,writeFile,unlink} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {createWindowsPrivateDirectoryAdapter} from './network-state-acl.mjs';
import {hostRuntime,attachRuntime} from './runtime-session.mjs';

const folder='CodasWindowsRuntime';
const dir=path.join(process.env.LOCALAPPDATA||'',folder,'network-v2');
const record=path.join(dir,'session.json');
const here=path.dirname(fileURLToPath(import.meta.url));
const verify=createWindowsPrivateDirectoryAdapter({appFolder:folder,batchRead:true});
const exists=async file=>{try{await lstat(file);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}};
const emit=value=>{if(!process.stdout.destroyed)process.stdout.write(JSON.stringify(value)+'\n');};
async function host(){
  // The explicit start client already created and protected this directory.
  // Recheck the complete existing ACL in one batch before publishing.
  await verify(dir,{create:false});
  if(await exists(record))return;
  const child=spawn(process.execPath,['--use-env-proxy',path.join(here,'desktop-worker.mjs')],{cwd:here,windowsHide:true,stdio:['pipe','pipe','ignore']});
  const output=createInterface({input:child.stdout});const secret=randomBytes(32).toString('hex');let published=false,initialTimer,exitHandled=false,session;
  child.stdin.on('error',()=>{});
  const worker={pid:child.pid,onMessage:fn=>output.on('line',line=>{try{fn(JSON.parse(line));}catch{}}),onExit:fn=>{const once=code=>{if(!exitHandled){exitHandled=true;fn(code);}};child.once('exit',once);child.once('error',()=>once(null));},send:value=>{if(value.type==='start')clearTimeout(initialTimer);child.stdin.write(JSON.stringify(value)+'\n');}};
  try{
    session=await hostRuntime({worker,secret,onExit:verified=>{clearTimeout(initialTimer);if(published&&verified)void unlink(record).catch(()=>{});}});
    // Exclusive publication fences concurrent host launches. Do not overwrite a
    // stale or foreign record or kill an unknown process to recover it.
    await writeFile(record,JSON.stringify({version:1,pid:process.pid,port:session.port,secret}),{flag:'wx',mode:0o600});published=true;
    initialTimer=setTimeout(()=>session.stop(),60000);initialTimer.unref();
  }catch(error){session?.close();if(!session)child.kill();throw error;}
  process.on('SIGTERM',()=>session.stop());process.on('SIGINT',()=>session.stop());
}
async function client(mode){
  if(!(await exists(dir))){if(mode!=='start')return;await verify(dir,{create:true});}
  else await verify(dir,{create:false});
  if(!(await exists(record))){
    if(mode!=='start')return;
    const daemon=spawn(process.execPath,['--use-env-proxy',fileURLToPath(import.meta.url),'host'],{cwd:here,detached:true,windowsHide:true,stdio:'ignore'});
    daemon.on('error',()=>{});daemon.unref();
    // Cold native ACL verification can be slow on busy Windows hosts.
    for(let i=0;i<450&&!(await exists(record));i++)await sleep(100);
  }
  if(!(await exists(record)))throw Error('RUNTIME_HOST_UNAVAILABLE');
  await verify(dir,{create:false});
  const profile=JSON.parse(await readFile(record,'utf8'));
  if(profile.version!==1||!Number.isSafeInteger(profile.pid)||profile.pid<=0)throw Error('RUNTIME_HOST_UNAVAILABLE');
  let stopped=false,detaching=false,input;
  const attachment=await attachRuntime({port:profile.port,secret:profile.secret,onEvent:value=>{if(value.type==='runtimeHostExited'&&value.verified===true)stopped=true;emit(value);},onClose:()=>{if(!detaching&&!stopped){emit({type:'error',code:'RUNTIME_HOST_CHANNEL_LOST'});process.exitCode=2;}input?.close();process.stdin.pause();}});
  emit({type:'runtimeAttached',started:attachment.started,stopping:attachment.stopping});
  if(mode==='stop'){attachment.send({type:'stop'});return;}
  input=createInterface({input:process.stdin,terminal:false});
  input.on('line',line=>{if(line.length>65536)return;try{const msg=JSON.parse(line);if(['start','stop','approve'].includes(msg?.type))attachment.send(msg);}catch{}});
  const detach=()=>{detaching=true;attachment.detach();process.stdin.pause();};
  input.on('close',detach);process.stdin.on('error',detach);process.stdout.on('error',detach);
}
try{
  if(process.platform!=='win32'||!process.env.LOCALAPPDATA)throw Error('WINDOWS_REQUIRED');
  const mode=process.argv[2];
  if(mode==='host')await host();else if(['start','attach','stop'].includes(mode))await client(mode);else throw Error('RUNTIME_HOST_UNAVAILABLE');
}catch{if(process.argv[2]!=='host')emit({type:'error',code:'RUNTIME_HOST_UNAVAILABLE'});process.exitCode=2;}
