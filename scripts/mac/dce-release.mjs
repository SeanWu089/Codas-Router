// Offline prepare/select. The active process continues using its original immutable path.
import {releaseStore} from '../../clients/macos/runtime/release-store.mjs';
import fs from 'node:fs';
import {createPublicKey,createPrivateKey} from 'node:crypto';
import path from 'node:path';
const [action,root,host,arg,key]=process.argv.slice(2);
const pub=createPublicKey(fs.readFileSync(path.join(host,'release-public.pem')));
if(pub.asymmetricKeyType!=='ed25519')throw Error('Unexpected signing algorithm');
const store=releaseStore(root,host,pub);
if(action==='install'){
  const st=fs.lstatSync(key);
  if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||(st.mode&0o077))throw Error('Private signing file required');
  console.log(store.install(arg,createPrivateKey(fs.readFileSync(key))));
}else if(action==='select'){
  const prior=fs.existsSync(path.join(root,'active.json'))?store.current().id:null;
  if(prior!==arg)store.activate(arg,prior);
}else if(action==='rollback'){
  const {id,previous}=store.current();
  if(!previous)throw Error('No previous release');
  store.activate(previous,id);
}else throw Error('Use install, select or rollback');
