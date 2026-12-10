// Foreground member for an owner-managed, isolated DCE service.
import path from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import { loadConfig } from '../src/config.js';
import { createDcePrivateStorage } from '../src/dce-private-storage.js';
import { startDceDesktopCandidate } from '../src/dce-desktop-candidate.js';
import { DevSpaceLocalOAuth } from '../src/devspace-local-auth.js';
import { createWindowsPrivateDirectoryAdapter } from '../clients/windows/runtime/network-state-acl.mjs';
import { BACKEND_PORT, prepareBackendState } from '../clients/windows/runtime/managed-backend.mjs';

const PORT = 18765;
const windows = process.platform === 'win32';
const [directory, ...extra] = process.argv.slice(2);
let running = true;
let candidate, observer;

async function stop() {
  running = false;
  clearInterval(observer);
  await candidate?.stop();
}

function reportStartupFailure(error) {
  const category = ['EADDRINUSE', 'EACCES', 'EPERM', 'ENOENT', 'ERR_MODULE_NOT_FOUND'].includes(error?.code)
    ? error.code : 'configuration_or_runtime_refused';
  console.error(JSON.stringify({event:'dce-native-start-failed',category}));
  process.exitCode = 1;
}

async function main() {
  if ((!windows && process.platform !== 'darwin') || !path.isAbsolute(directory ?? '') || extra.length) {
    throw Error('Explicit native member profile directory required');
  }
  const appFolder = path.basename(path.dirname(directory));
  const verifyPrivateDirectory = windows
    ? createWindowsPrivateDirectoryAdapter({appFolder,isolatedBeta:true,batchRead:true})
    : undefined;
  const storage = createDcePrivateStorage({directory,verifyPrivateDirectory});
  const profilePath = path.join(directory,'dce-client.private.json');
  await storage.checkFile(profilePath,32768);
  const profileSource = await readFile(profilePath,'utf8');
  const profile = JSON.parse(profileSource);
  const enrollmentFile = windows ? 'device.private.json' : 'mac-enrollment.private.json';
  if (profile.mode !== 'local-router' || profile.transport !== 'shared-wss-v1' ||
      profile.localConsent !== true || profile.port !== PORT || !profile.publicIssuer ||
      profile.enrollmentFile !== enrollmentFile) {
    throw Error('Explicit isolated shared-WSS profile required');
  }
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  if (!proxy || process.env.NODE_USE_ENV_PROXY !== '1' ||
      ![process.env.no_proxy,process.env.NO_PROXY].every(value => value?.split(',').some(entry => entry.trim() === '127.0.0.1'))) {
    throw Error('Configured outbound proxy and loopback exclusion required');
  }
  const backend = windows ? await windowsBackend() : await macBackend();
  const baseUrl = 'http://127.0.0.1:'+backend.port;
  const oauth = new DevSpaceLocalOAuth({
    baseUrl,ownerTokenPath:backend.authFile,
    fetchFn:(url,options) => fetch(url,{redirect:'error',...options,signal:AbortSignal.timeout(5000)})
  });
  let tokenRequest;
  const checkBackend = async () => {
    if (!running || !await backend.verify()) return false;
    const stat = await lstat(profilePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 32768 ||
        (!windows && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) ||
        await readFile(profilePath,'utf8') !== profileSource) return false;
    const response = await fetch(baseUrl+'/healthz',{redirect:'error',signal:AbortSignal.timeout(2000)});
    if (!response.ok) { await response.body?.cancel(); return false; }
    const health = await response.json();
    return running && health?.ok === true && health.name === 'devspace';
  };
  // The candidate enforces exact tools, roots, and marker path before this
  // additional host check. Reuse the backend's local owner adapter.
  candidate = await startDceDesktopCandidate({
    directory,verifyPrivateDirectory,
    localRouter:{
      label:windows ? 'WPC' : 'Mac',roots:backend.roots,backendPort:backend.port,
      hasConsent:() => running,checkBackend,authorizePayload:() => running,proxy,
      accessToken:() => tokenRequest ??= oauth.accessToken().finally(() => { tokenRequest = undefined; })
    }
  });
  if (!candidate) throw Error('Missing native member profile');
  if (!running) { await stop(); return; }
  let previous, observed;
  const publish = () => {
    const {coreRole:role,coreEpoch:epoch,transportConnected:connected} = candidate.status();
    const status = JSON.stringify({event:'dce-native-state',role,epoch,connected});
    // A pending authority check briefly suppresses serving. Log stable
    // transitions without reporting normal polls as reconnects.
    if (previous === undefined || (status === observed && status !== previous)) {
      console.log(status);
      previous = status;
    }
    observed = status;
  };
  publish();
  observer = setInterval(publish,1000);
  observer.unref();
}

async function macBackend() {
  const config = loadConfig();
  const dir = process.env.DEVSPACE_CONFIG_DIR || path.join(process.env.HOME ?? '', '.devspace');
  if (!path.isAbsolute(dir) || config.backendHost !== '127.0.0.1' ||
      config.backendPort !== 7676 || !config.localRoots.length) {
    throw Error('Approved Mac loopback backend required');
  }
  const authFile = path.join(dir,'auth.json');
  const verify = async () => {
    const auth = await lstat(authFile);
    return auth.isFile() && !auth.isSymbolicLink() && auth.uid === process.getuid() &&
      JSON.stringify(loadConfig().localRoots) === JSON.stringify(config.localRoots);
  };
  return {port:config.backendPort,roots:config.localRoots,authFile,verify};
}

async function windowsBackend() {
  const base = process.env.LOCALAPPDATA;
  if (!path.isAbsolute(base ?? '')) throw Error('Approved Windows loopback backend required');
  const state = path.join(base,'CodasWindowsAgent','state-v3');
  const config = JSON.parse(await readFile(path.join(state,'backend','config.jsonc'),'utf8'));
  const roots = config.workspaces?.allowedRoots;
  if (!Array.isArray(roots) || !roots.length || !roots.every(root => path.isAbsolute(root))) {
    throw Error('Approved Windows workspace roots required');
  }
  const backend = await prepareBackendState(state,roots,{existingOnly:true});
  return {port:BACKEND_PORT,roots,authFile:backend.authFile,verify:async () => {
    await backend.verify();
    return true;
  }};
}

process.once('SIGINT',() => { void stop().catch(reportStartupFailure); });
process.once('SIGTERM',() => { void stop().catch(reportStartupFailure); });
try {
  await main();
} catch (error) {
  reportStartupFailure(error);
  await stop().catch(reportStartupFailure);
}
