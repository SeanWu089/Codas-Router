// Installed as controller.mjs in the fixed development host.
import {releaseStore} from './release-store.mjs';
import {readFileSync} from 'node:fs';
import {createPublicKey} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import os from 'node:os';
import path from 'node:path';
const host=import.meta.dirname;
const root=path.join(os.homedir(),'Library','Application Support','Codas DCE Preview','runtime-releases');
const store=releaseStore(root,host,createPublicKey(readFileSync(path.join(host,'release-public.pem'))));
const {id,previous}=store.current();
const dir=store.check(id);
if(process.argv[2]==='release-info')console.log(JSON.stringify({id,previous}));
else await import(pathToFileURL(path.join(dir,process.argv[2]==='release-smoke'?'smoke.mjs':'controller.mjs')));
