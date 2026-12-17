// Local development releases. The fixed app owns Node, native helpers and dependencies.
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID,sign,verify} from 'node:crypto';
const digest=b=>createHash('sha256').update(b).digest('hex');
const requireOk=ok=>{if(!ok)throw Error('INVALID_DCE_RELEASE');};
function owned(file,dir=false){
  const st=fs.lstatSync(file);
  requireOk(st.uid===process.getuid()&&!(st.mode&0o022)&&
    (dir?st.isDirectory():st.isFile()&&st.nlink===1&&st.size<8*1024*1024));
}
function inventory(dir,host){
  const files=[];
  const links=new Set(['bin','devspace','router/node_modules']);
  function walk(folder,prefix){
    owned(folder,true);
    for(const name of fs.readdirSync(folder).sort()){
      const key=prefix+name,file=path.join(folder,name);
      if(links.has(key)){
        requireOk(fs.readlinkSync(file)===path.join(host,key));
        links.delete(key);
      }else if(['router','router/src','router/src/ingress'].includes(key)){
        walk(file,key+'/');
      }else{
        requireOk(/^(?:[a-z0-9-]+\.mjs|router\/package\.json|router\/src\/(?:ingress\/)?[a-zA-Z0-9_.-]+\.js)$/.test(key));
        owned(file);
        files.push([key,digest(fs.readFileSync(file))]);
      }
    }
  }
  walk(dir,'');
  requireOk(!links.size&&files.some(([n])=>n==='controller.mjs')&&files.some(([n])=>n==='router/package.json'));
  return Buffer.from(JSON.stringify(['codas-mac-runtime-v1',files]));
}
function atomic(root,name,body){
  const tmp=path.join(root,'.'+randomUUID());
  fs.writeFileSync(tmp,body,{flag:'wx',mode:0o600,flush:true});
  fs.renameSync(tmp,path.join(root,name));
}
export function releaseStore(root,host,publicKey){
  owned(root,true);
  requireOk(fs.realpathSync(root)===root);
  function check(id){
    requireOk(typeof id==='string'&&/^[a-f0-9]{64}$/.test(id));
    const dir=path.join(root,id),sig=dir+'.sig';
    owned(sig);
    const body=inventory(dir,host);
    requireOk(digest(body)===id&&verify(null,body,publicKey,fs.readFileSync(sig)));
    return dir;
  }
  function current(){
    const file=path.join(root,'active.json');
    owned(file);
    const value=JSON.parse(fs.readFileSync(file,'utf8'));
    check(value.id);
    return value;
  }
  function activate(id,previous=null){
    check(id);
    if(previous!==null)check(previous);
    atomic(root,'active.json',JSON.stringify({id,previous}));
  }
  function install(source,privateKey){
    const work=fs.mkdtempSync(path.join(root,'.build-'));
    try{
      for(const name of ['controller','directory-access','personal-context','managed-backend','workspace-context','owner-session','owner-v2','smoke'])
        fs.copyFileSync(path.join(source,name+'.mjs'),path.join(work,name+'.mjs'));
      fs.mkdirSync(path.join(work,'router'));
      fs.cpSync(path.join(source,'router/src'),path.join(work,'router/src'),{recursive:true});
      fs.copyFileSync(path.join(source,'router/package.json'),path.join(work,'router/package.json'));
      for(const key of ['bin','devspace','router/node_modules'])fs.symlinkSync(path.join(host,key),path.join(work,key));
      const body=inventory(work,host),id=digest(body),signature=sign(null,body,privateKey);
      requireOk(verify(null,body,publicKey,signature));
      if(!fs.existsSync(path.join(root,id))){
        fs.renameSync(work,path.join(root,id));
        atomic(root,id+'.sig',signature);
      }
      check(id);
      return id;
    }finally{fs.rmSync(work,{recursive:true,force:true});}
  }
  return {check,current,activate,install};
}
