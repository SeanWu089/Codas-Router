// Local owner action; the only argument selects a known existing state
// directory. This never enrolls, generates credentials, or stops services.
import {createWindowsPrivateDirectoryAdapter} from './network-state-acl.mjs';
import {existingDceSelection} from './network-router/src/dce-existing-state.js';
try{
  if(process.platform!=='win32'||process.argv.length!==3)throw Error('Explicit local Windows selection required');
  const verifyPrivateDirectory=appFolder=>createWindowsPrivateDirectoryAdapter({appFolder,isolatedBeta:true,batchRead:true});
  await existingDceSelection({localAppData:process.env.LOCALAPPDATA,folder:process.argv[2],verifyPrivateDirectory});
  console.log('Existing DCE identity selected and live signed membership verified. No services stopped.');
}catch{console.error('DCE selection refused; previous identity and authority unchanged.');process.exitCode=1;}
