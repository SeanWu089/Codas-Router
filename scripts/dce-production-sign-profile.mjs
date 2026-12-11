import path from 'node:path';
import {lstat,readFile,realpath} from 'node:fs/promises';
import {issueExistingDeviceProfile} from '../src/dce-production-issuer.js';
import {publishNewPrivateFile} from '../src/network-identity.js';

async function protectedJson(file,maxBytes){
  const stat=await lstat(file);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.uid!==process.getuid()||
    (stat.mode&0o077)!==0||stat.size>maxBytes||await realpath(file)!==file)throw Error('Protected local input required');
  return JSON.parse(await readFile(file,'utf8'));
}
async function main(){
  const [inputPath,keyPath,outputPath]=process.argv.slice(2);
  if(process.platform==='win32'||process.argv.length!==5||
    ![inputPath,keyPath,outputPath].every(v=>typeof v==='string'&&path.isAbsolute(v)))throw Error('Explicit protected owner-host paths required');
  const input=await protectedJson(inputPath,800000);
  const owner=await protectedJson(keyPath,8192);
  const bundle=issueExistingDeviceProfile({...input,ownerPrivateKey:owner.privateKey,clock:Date.now});
  await publishNewPrivateFile(outputPath,bundle);
  console.log('Existing-member provisioning bundle issued. No membership or authority changed.');
}
try{await main();}catch{console.error('Owner provisioning refused. No existing output was overwritten.');process.exitCode=1;}
