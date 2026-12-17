import {directoryAccess} from './directory-access.mjs';
import {personalContext} from './personal-context.mjs';
import {createRequire} from 'node:module';
import {publishNewPrivateFile} from './router/src/network-identity.js';
import {review,member} from './owner-v2.mjs';
import {unlink} from 'node:fs/promises';
import {DCE_WORKSPACE_PROFILE} from './router/src/dce-workspace-tools.js';
import {ownerGrantUntilRevoked} from './router/src/dce-owner-authorization.js';
import {restartAfterPortRelease} from './router/src/dce-native-restart.js';
import { spawn,spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDcePrivateStorage } from './router/src/dce-private-storage.js';
import { startDceDesktopCandidate } from './router/src/dce-desktop-candidate.js';
import { DevSpaceLocalOAuth } from './router/src/devspace-local-auth.js';
import { createDceHttpClient } from './router/src/dce-http-client.js';
import { createDceLocalReplica } from './router/src/dce-local-replica.js';
import { startManagedBackend } from './managed-backend.mjs';
import { LocalWorkspacePolicy,devspaceProtection } from './router/src/local-workspace-policy.js';

const root = path.join(os.homedir(),'Library','Application Support','Codas DCE Preview');
const configFile = path.join(root,'settings.json');
const statusFile = path.join(root,'status.json');
const requestFile = path.join(root,'requested-roots.json');
const controller = fileURLToPath(import.meta.url);
const label = 'com.codassol.dce-preview';
const domain = 'gui/'+process.getuid();
const job = domain+'/'+label;
const plist = path.join(os.homedir(),'Library','LaunchAgents',label+'.plist');
const backendPort = 29776;
const routerPort = 18765;

const exists = async file => {
  try { await lstat(file); return true; }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
};
const json = async file => JSON.parse(await readFile(file,'utf8'));
const print = value => console.log(JSON.stringify(value));

async function writeState(file,value) {
  const temp = file+'.'+randomUUID();
  await writeFile(temp,JSON.stringify(value)+'\n',{flag:'wx',mode:0o600});
  await rename(temp,file);
}

function launchctl(...args) {
  return spawnSync('/bin/launchctl',args,{stdio:'ignore',timeout:10000}).status === 0;
}
const loaded = () => launchctl('print',job);

function plainProxy(value) {
  const u = new URL(value);
  if (!['http:','https:'].includes(u.protocol) || !['127.0.0.1','[::1]','localhost'].includes(u.hostname) ||
      u.username || u.password || u.pathname !== '/' || u.search || u.hash) throw Error('PROXY_INVALID');
  return u;
}

async function checkProxy(u) {
  await new Promise((resolve,reject) => {
    const socket=createConnection({host:u.hostname.replace(/^\[|\]$/g,''),port:Number(u.port||(u.protocol==='https:'?443:80))});
    const fail=()=>{socket.destroy();reject(Error('PROXY_UNAVAILABLE'));};
    socket.setTimeout(2500,fail);
    socket.once('error',fail);
    socket.once('connect',()=>{socket.destroy();resolve();});
  });
}

async function readProfile(state) {
  if (!path.isAbsolute(state ?? '') || await realpath(state)!==state) throw Error('DCE_STATE_INVALID');
  const storage = createDcePrivateStorage({directory:state});
  const file = path.join(state,'dce-client.private.json');
  await storage.checkFile(file,32768);
  const raw = await readFile(file,'utf8');
  const profile = JSON.parse(raw);
  if (profile.localConsent!==true || profile.transport!=='shared-wss-v1' ||
      profile.mode!=='local-router' || profile.port!==routerPort ||
      profile.enrollmentFile!=='mac-enrollment.private.json' ||
      profile.publicIssuer!==profile.endpoint || new URL(profile.endpoint).origin!==profile.endpoint ||
      new URL(profile.endpoint).protocol!=='https:' ||
      !Array.isArray(profile.executionRoots) || profile.executionRoots.length!==1) throw Error('DCE_PROFILE_REQUIRED');
  const enrollmentFile=path.join(state,profile.enrollmentFile);
  await storage.checkFile(enrollmentFile,4096);
  const enrollment=await json(enrollmentFile);
  if (enrollment.nodeId!==profile.nodeId) throw Error('DCE_IDENTITY_MISMATCH');
  await storage.checkFile(path.join(state,'dce-public-auth.json'),4000000);
  await storage.checkFile(path.join(state,'dce-observation.json'),16384);
  const fixture=profile.executionRoots[0];
  if (!path.isAbsolute(fixture) || await realpath(fixture)!==fixture) throw Error('DCE_FIXTURE_INVALID');
  const marker=await lstat(path.join(fixture,'marker.txt'));
  if (!marker.isFile() || marker.isSymbolicLink() || marker.nlink!==1) throw Error('DCE_FIXTURE_INVALID');
  return {file,raw,profile,enrollment,fixture,storage};
}

function plistText(settings) {
  const esc = s => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  const string=s=>'<string>'+esc(s)+'</string>';
  const bypass=[process.env.NO_PROXY,process.env.no_proxy,'127.0.0.1','localhost','::1','10.0.0.0/8','172.16.0.0/12','192.168.0.0/16','.local'].filter(Boolean).join(',');
  const env={HTTP_PROXY:settings.proxy,HTTPS_PROXY:settings.proxy,http_proxy:settings.proxy,
    https_proxy:settings.proxy,NO_PROXY:bypass,no_proxy:bypass,NODE_USE_ENV_PROXY:'1'};
  const vars=Object.entries(env).map(([k,v])=>'<key>'+k+'</key>'+string(v)).join('');
  return '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>'+
    '<key>Label</key>'+string(label)+
    '<key>ProgramArguments</key><array>'+[process.execPath,'--use-env-proxy',controller,'serve'].map(string).join('')+
    '</array><key>EnvironmentVariables</key><dict>'+vars+
    '</dict><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>'+
    '</dict></plist>\n';
}

async function ownedPlist() {
  if (!await exists(plist)) return false;
  const s=await lstat(plist);
  if (!s.isFile() || s.isSymbolicLink() || s.uid!==process.getuid()) throw Error('LAUNCH_AGENT_REFUSED');
  const contents=await readFile(plist,'utf8');
  const escaped=controller.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  if (!contents.includes('<key>Label</key><string>'+label+'</string>') ||
      !contents.includes('<string>'+escaped+'</string>')) throw Error('LAUNCH_AGENT_REFUSED');
  return true;
}

async function freePort(port) {
  const probe=createServer();
  await new Promise((resolve,reject) => {
    probe.once('error',()=>reject(Error('PORT_IN_USE')));
    probe.listen(port,'127.0.0.1',resolve);
  });
  await new Promise(resolve=>probe.close(resolve));
}

async function start() {
  const settings=await json(configFile);
  await readProfile(settings.state);
  await checkProxy(plainProxy(settings.proxy));
  if (loaded()) {
    if (!await ownedPlist()) throw Error('LAUNCH_AGENT_REFUSED');
    return;
  }
  await freePort(routerPort);
  await freePort(backendPort);
  if (!await ownedPlist()) {
    await mkdir(path.dirname(plist),{recursive:true});
    await writeFile(plist,plistText(settings),{flag:'wx',mode:0o600});
  } else {
    await renamePlist(settings);
  }
  if (!launchctl('enable',job) || !launchctl('bootstrap',domain,plist)) throw Error('LAUNCH_AGENT_START_FAILED');
}

async function renamePlist(settings) {
  const temporary=plist+'.'+randomUUID();
  await writeFile(temporary,plistText(settings),{flag:'wx',mode:0o600});
  await rename(temporary,plist);
}

const ticket=path.join(root,'owner-launch.json');
const selectionFile=path.join(root,'owner-v2-selection.json');
function report(title,text){
  spawnSync(path.join(path.dirname(controller),'bin','OwnerResult'),[title,text],{stdio:'ignore',timeout:90000});
}
async function launchReview(){
  const settings=await json(configFile);
  await checkProxy(plainProxy(settings.proxy));
  const bypass=[process.env.NO_PROXY,process.env.no_proxy,'127.0.0.1','localhost','::1','10.0.0.0/8','172.16.0.0/12','192.168.0.0/16','.local'].filter(Boolean).join(',');
  const child=spawn(process.execPath,[controller,'native-review'],{detached:true,stdio:'ignore',
    env:{...process.env,HTTP_PROXY:settings.proxy,HTTPS_PROXY:settings.proxy,http_proxy:settings.proxy,https_proxy:settings.proxy,NO_PROXY:bypass,no_proxy:bypass,NODE_USE_ENV_PROXY:'1'}});
  child.unref();
}
async function nativeReview(){
  const settings=await json(configFile);
  const wasRunning=loaded();
  if(process.env.NODE_USE_ENV_PROXY!=='1'||process.env.HTTPS_PROXY!==settings.proxy||await exists(ticket))throw Error('PROXY_INVALID');
  await checkProxy(plainProxy(settings.proxy));
  const {profile,enrollment,raw,storage}=await readProfile(settings.state);
  const ownerFile=path.join(settings.state,'network.json');
  await review({profile,enrollment,root,directory:settings.state,
    readPaths:async()=>(await configurationStatus()).requestedRoots,
    unchanged:async()=>loaded()===wasRunning&&(await json(configFile)).state===settings.state&&(await readProfile(settings.state)).raw===raw,
    readOwner:async()=>{await storage.checkFile(ownerFile,1048576);return json(ownerFile);},
    save:state=>writeState(selectionFile,state)});
  const saved=await json(selectionFile);
  if(wasRunning){
    if(!await ownedPlist()||!launchctl('bootout',job))throw Error('BACKEND_RESTART_FAILED');
  }
  if(!saved&&!wasRunning){report('已撤销本机授权','当前未启用工作目录。');return;}
  const since=Date.now();
  if(wasRunning)await restartAfterPortRelease(start,{isLoaded:loaded});
  else await start();
  for(let i=0;i<45;i++){
    await new Promise(resolve=>setTimeout(resolve,1000));
    const v=await json(statusFile).catch(()=>null);
    if(!v?.connected||v.seen<since)continue;
    if(!saved&&!v.workspaceUntil){report('已撤销本机授权','工作目录已停用。');return;}
    if(saved&&v.grantDigest===saved.digest&&v.workspaceUntil>Date.now()){
      report('工作目录已生效',v.effectiveRoots.join('\n')+'\n'+(ownerGrantUntilRevoked(v.workspaceUntil)?'长期有效（直至主动撤销）':'到期时间 '+new Date(v.workspaceUntil).toLocaleString('zh-CN')));return;
    }
  }
  throw Error('BACKEND_NOT_VERIFIED');
}
import {channel} from 'node:diagnostics_channel';
function numericTimings(){
  const recent=[],pending=new WeakMap();
  const codes=new Map(['/v2/verify-state','/oauth/token-status','/v2/owner-current','/v2/status','/mcp','/healthz'].map((p,i)=>[p,i+1]));
  channel('undici:request:create').subscribe(({request})=>{
    const code=codes.get(request?.path);
    if(code)pending.set(request,[code,Date.now()]);
  });
  channel('undici:request:headers').subscribe(({request})=>{
    const row=pending.get(request);
    if(!row)return;
    recent.push([...row,Date.now()-row[1]]);
    if(recent.length>96)recent.shift();
  });
  return recent;
}
async function serve() {
  const timing=numericTimings(),tpnProbes={read:0,command:0};
  const settings=await json(configFile);
  plainProxy(settings.proxy);
  if (process.env.NODE_USE_ENV_PROXY!=='1' || process.env.HTTPS_PROXY!==settings.proxy) throw Error('PROXY_INVALID');
  const {file,raw,profile,enrollment,fixture,storage}=await readProfile(settings.state);
  let activation,adapter;
  if(await exists(selectionFile)){
    await createDcePrivateStorage({directory:root}).checkFile(selectionFile,65536);
    const saved=await json(selectionFile);
    if(saved){
      adapter=member(profile,enrollment,settings.state,root);
      const grant=await adapter.current(saved.selection);
      if(grant&&grant.digest===saved.digest)activation={grant,selection:saved.selection};
    }
  }
  const roots=activation?.grant.roots??[fixture];
  const access=activation?directoryAccess(roots):null;
  if(access)void access.probe();
  const identity={networkId:profile.networkId,ownerId:profile.ownerId,nodeId:profile.nodeId};
  const client=createDceHttpClient({endpoint:profile.endpoint,nodeId:profile.nodeId,secret:enrollment.authToken,timeoutMs:6000});
  const replica=createDceLocalReplica({directory:settings.state,identity,
    ownerPublicKey:profile.ownerPublicKey,localPrivateKey:enrollment.privateKey});
  let running=true,backend,candidate,timer,busy=false,tokenRequest,stopping;
  function stop() {
    if (stopping) return stopping;
    running=false;
    access?.close();
    clearInterval(timer);
    return stopping=(async()=>{try { await candidate?.stop(); } finally { await backend?.close(); }})();
  }
  process.once('SIGTERM',()=>{void stop();});
  process.once('SIGINT',()=>{void stop();});
  try {
    backend=await startManagedBackend({stateDir:path.join(root,activation?'devspace-owner-'+activation.grant.digest:'devspace-state'),root:roots,port:backendPort,
      isStopping:()=>!running,onExit:()=>{process.exitCode=1;void stop();}});
    const oauth=new DevSpaceLocalOAuth({baseUrl:'http://127.0.0.1:'+backendPort,ownerTokenPath:backend.authFile,
      fetchFn:(url,options)=>fetch(url,{redirect:'error',...options,signal:AbortSignal.timeout(5000)})});
    candidate=await startDceDesktopCandidate({directory:settings.state,localRouter:{
      ...(activation ? {personalContext:personalContext({home:os.homedir(),parseYaml:createRequire(new URL('./devspace/package.json',import.meta.url))('yaml').parse}),nativeOwnerSelection:true,remoteTaskMode:'remote-workspace-v1',ownerAuthorization:adapter.gateway,workspaceToolProfile:DCE_WORKSPACE_PROFILE} : {}),
      label:'Mac',roots,backendPort,proxy:settings.proxy,hasConsent:()=>running,
      async checkBackend(){
        await storage.checkFile(file,32768);
        if (!running || await readFile(file,'utf8')!==raw) return false;
        await backend.check();
        return running;
      },
      async authorizePayload(payload){
        if(!running)return false;
        if(!access||!['open_workspace','read','exec_command','apply_patch','write_stdin','show_changes'].includes(payload.params?.name))return true;
        return await access.admit() && running;
      },
      noteProbe:name=>{tpnProbes[name]++;},
      accessToken:()=>tokenRequest??=(oauth.accessToken().finally(()=>{tokenRequest=undefined;}))
    }});
    if (!candidate) throw Error('DCE_PROFILE_REQUIRED');
    const publish=async()=>{
      if (busy || !running) return;
      busy=true;
      try {
        const link=candidate.status();
        // One shared authenticated presence projection, not a Core-only guess.
        const view=link.transportConnected?await candidate.readDisplayView():undefined;
        const latest=candidate.status();
        const confirmed=latest.transportConnected && latest.coreRunning &&
          view?.coreId===identity.nodeId && latest.coreEpoch===view.epoch && !view.pending;
        const role=confirmed?'core':latest.coreRole==='core'?'recovering':latest.coreRole;
        let workspaceUntil,effectiveRoots=[];
        if(activation&&latest.transportConnected){
          const current=await adapter.current(activation.selection,candidate.currentOwnerDigest).catch(()=>null);
          if(access.status()==='ready'&&current?.digest===activation.grant.digest&&await backend.check().then(()=>true,()=>false)){
            workspaceUntil=current.expiresAt;
            effectiveRoots=current.roots;
          }
        }
        if (running) await writeState(statusFile,{tpnProbes,directoryAccess:access?.status(),timing,workspaceUntil,effectiveRoots,grantDigest:workspaceUntil?activation.grant.digest:undefined,seen:Date.now(),connected:latest.transportConnected,role,view:latest.transportConnected?view:undefined});
      }finally {busy=false;}
    };
    timer=setInterval(()=>{void publish().catch(()=>{});},3000);
    await publish();
  }catch(error) { await stop(); throw error; }
}

// Requests are deliberately separate from the effective, enrolled fixture scope.
// The public four-tool acceptance grant must not be broadened by editing a list.
async function configurationStatus() {
  let settings, approvedRoots=[], requestedRoots;
  const storage=createDcePrivateStorage({directory:root});
  if(await exists(configFile)){
    await storage.checkFile(configFile,32768);
    settings=await json(configFile);
    try { const {profile}=await readProfile(settings.state); approvedRoots=[...profile.executionRoots]; } catch {}
  }
  if(await exists(requestFile)){
    await storage.checkFile(requestFile,32768);
    const saved=await json(requestFile);
    if(saved.version!==1 || !Array.isArray(saved.paths) || saved.paths.length>16 || !saved.paths.every(p=>typeof p==='string'&&path.isAbsolute(p))) throw Error('ROOT_REQUEST_INVALID');
    requestedRoots=saved.paths;
  }
  let proxy=settings?.proxy;
  if(!proxy){
    const result=spawnSync('/usr/sbin/scutil',['--proxy'],{encoding:'utf8',timeout:3000});
    const text=result.stdout??'';
    const host=text.match(/HTTPProxy\s*:\s*(\S+)/)?.[1];
    const port=text.match(/HTTPPort\s*:\s*(\d+)/)?.[1];
    if(/HTTPEnable\s*:\s*1/.test(text)&&host&&port) {
      try{const u=plainProxy('http://'+host+':'+port);await checkProxy(u);proxy=u.origin;}catch{}
    }
  }
  return {state:settings?.state??'',proxy:proxy??'',approvedRoots,requestedRoots:requestedRoots??(approvedRoots.length?approvedRoots:[path.join(os.homedir(),'Desktop')])};
}

async function saveRootRequest(raw) {
  let values;
  try{values=JSON.parse(raw);}catch{throw Error('ROOT_REQUEST_INVALID');}
  if(!Array.isArray(values)||values.length>16||values.some(p=>typeof p!=='string'||p.length>4096))throw Error('ROOT_REQUEST_INVALID');
  const info=await configurationStatus();
  const protectedRoots=[root,path.join(os.homedir(),'.codassol'),path.join(os.homedir(),'.ssh'),devspaceProtection(os.homedir(),root),path.join(os.homedir(),'Library')];
  if(info.state) protectedRoots.push(info.state);
  const policy=new LocalWorkspacePolicy({protectedRoots});
  let paths=[];
  for(const value of values){
    // Exact already-enrolled paths are retained as-is. New requests are checked
    // with the existing canonical directory and protected-root policy.
    if(info.approvedRoots.includes(value)){paths.push(value);continue;}
    try{paths.push(policy.grantRoot(value).path);}catch(error){throw Error(error.code??'ROOT_REQUEST_INVALID');}
  }
  if(new Set(paths).size!==paths.length)throw Error('ROOT_REQUEST_INVALID');
  await writeState(requestFile,{version:1,paths});
}

async function main() {
  process.umask(0o077);
  await mkdir(root,{recursive:true,mode:0o700});
  await createDcePrivateStorage({directory:root}).check();
  const [op,state,proxy]=process.argv.slice(2);
  if(op==='native-review'){await nativeReview();return;}
  if (op==='configure') {
    if (loaded()) throw Error('STOP_BEFORE_CONFIGURE');
    const directory=await realpath(state);
    await readProfile(directory);
    const u=plainProxy(proxy);
    await checkProxy(u);
    await writeState(configFile,{state:directory,proxy:u.origin});
  } else if (op==='request-roots') {
    await saveRootRequest(state);
    await launchReview();
  } else if (op==='start') {
    await start();
  } else if (op==='stop') {
    if(await exists(ticket))await unlink(ticket);
    if (await ownedPlist()) {
      if (!launchctl('disable',job)) throw Error('LAUNCH_AGENT_STOP_FAILED');
      if (loaded()&&!launchctl('bootout',job)) throw Error('LAUNCH_AGENT_STOP_FAILED');
    }
  } else if (op==='approve-local') {
    await launchReview();
  } else if (op==='serve') {
    await serve();
    return;
  } else if (op!=='status') {
    throw Error('UNKNOWN_OPERATION');
  }
  const configured=await exists(configFile);
  const enabled=await ownedPlist()&&loaded();
  const value=enabled&&await exists(statusFile)?await json(statusFile):{};
  const fresh=typeof value.seen==='number'&&Date.now()-value.seen<15000;
  const active=fresh&&value.connected===true&&value.workspaceUntil>Date.now()&&Array.isArray(value.effectiveRoots)&&value.effectiveRoots.length;
  const info=await configurationStatus();
  if(active)info.approvedRoots=value.effectiveRoots;
  print({configured,enabled,directoryAccess:fresh?value.directoryAccess:undefined,workspaceUntil:active?value.workspaceUntil:undefined,workspaceUntilRevoked:active&&ownerGrantUntilRevoked(value.workspaceUntil),connected:fresh&&value.connected===true,role:fresh?value.role:undefined,
    view:fresh?value.view:undefined,...info});
}

try { await main(); }
catch (error) {
  const raw=error.message;
  if(process.argv[2]==='native-review'&&raw!=='DCE_OWNER_CONSENT_REQUIRED'){
    const messages={ROOT_CHOICE_TIMEOUT:'目录选择超时，未更改授权。请重新选择需要保留的全部目录。',OWNER_CONFIRM_TIMEOUT:'Chrome 已认证，但 Mac 确认窗口等待 2 分钟后超时。授权未更改。请重新申请，认证后切回 Mac 确认目录并完成系统身份验证。',OWNER_CONFIRM_FAILED:'Mac 确认窗口未能正常运行。授权未更改。',OWNER_LOGIN_REQUIRED:'未完成 Owner 登录或审批请求。请重新保存目录申请并登录。',BACKEND_DRAIN_TIMEOUT:'旧服务尚未退出。请稍后启动服务，无需重新授权。',BACKEND_NOT_VERIFIED:'后台尚未确认权限。请检查连接后重新启动服务。',BACKEND_RESTART_FAILED:'无法重启后台。请手动停止后启动。',PROXY_UNAVAILABLE:'本机代理不可用。'};
    report('尚未确认工作目录生效',messages[raw]??('请检查网络、Owner 身份和目录选择。 '+(/^[A-Z_]+$/.test(raw)?raw:'OWNER_UNAVAILABLE')));
  }
  print({error:/^[A-Z][A-Z_]+$/.test(raw)?raw:'LOCAL_RUNTIME_UNAVAILABLE'});
  process.exitCode=1;
}
