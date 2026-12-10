// Stage only local configuration using the public pins and enrolled identity
// from the existing physical test. Read the private enrollment at runtime.
import path from 'node:path';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { createDcePrivateStorage } from '../src/dce-private-storage.js';
import { isNetworkId, isNodeId } from '../src/network-identity.js';
import { createWindowsPrivateDirectoryAdapter } from '../clients/windows/runtime/network-state-acl.mjs';

async function writeLocalConfig(storage,file,value) {
  const data = JSON.stringify(value,null,2)+'\n';
  try {
    await writeFile(file,data,{flag:'wx',mode:0o600});
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    await storage.checkFile(file,32768);
    if (await readFile(file,'utf8') !== data) throw Error('Existing native profile differs');
  }
  await storage.checkFile(file,32768);
}

async function main() {
  const args = process.argv.slice(2);
  const [directory,pinsPath,fixturePath] = args;
  const windows = process.platform === 'win32';
  if ((!windows && process.platform !== 'darwin') || args.length !== 3 ||
      !args.every(value => path.isAbsolute(value))) throw Error('Explicit local paths required');
  const fixture = await realpath(fixturePath);
  const markerPath = path.join(fixture,'marker.txt');
  const marker = await lstat(markerPath);
  if (!marker.isFile() || marker.isSymbolicLink() || marker.nlink !== 1) throw Error('Plain marker file required');
  const verifyPrivateDirectory = windows
    ? createWindowsPrivateDirectoryAdapter({appFolder:path.basename(path.dirname(directory)),isolatedBeta:true,batchRead:true})
    : undefined;
  const storage = createDcePrivateStorage({directory,verifyPrivateDirectory});
  const enrollmentFile = windows ? 'device.private.json' : 'mac-enrollment.private.json';
  await storage.checkFile(path.join(directory,enrollmentFile),4096);
  const pins = JSON.parse(await readFile(pinsPath,'utf8'));
  const nodeId = pins.nodes?.[windows?'WPC':'Mac'];
  const issuer = new URL(pins.issuer);
  if (pins.version !== 1 || pins.port !== 18765 || issuer.protocol !== 'https:' ||
      issuer.origin !== pins.issuer || !isNodeId(nodeId) || !isNetworkId(pins.networkId) ||
      !isNetworkId(pins.ownerId) || !['ownerPublicKey','keyId','publicKeyPem','subject'].every(key =>
        typeof pins[key] === 'string' && pins[key].length > 0)) throw Error('Existing acceptance pins required');
  await writeLocalConfig(storage,path.join(directory,'dce-public-auth.json'),{
    version:1,issuer:issuer.origin,keys:[{id:pins.keyId,publicKeyPem:pins.publicKeyPem}],
    allowedSubjects:[pins.subject],revocationMode:'online-v1'
  });
  await writeLocalConfig(storage,path.join(directory,'dce-client.private.json'),{
    version:1,mode:'local-router',transport:'shared-wss-v1',localConsent:true,enrollmentFile,
    networkId:pins.networkId,ownerId:pins.ownerId,nodeId,ownerPublicKey:pins.ownerPublicKey,
    endpoint:issuer.origin,publicIssuer:issuer.origin,port:pins.port,executionRoots:[fixture]
  });
  console.log('DCE native profile staged');
}

try { await main(); }
catch {
  console.error('DCE native profile not staged. Check the private state, existing pins and fixture.');
  process.exitCode = 1;
}
