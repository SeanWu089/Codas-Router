// Keep potentially interactive macOS opens in a separate instance of the
// bundled executable. Only the process is reused. Each message performs
// fresh realpath, open and directory reads and closes every descriptor.
import {spawn} from 'node:child_process';
const check = `
  const fs=require('node:fs');
  const roots=process.argv.slice(1);
  process.on('disconnect',()=>process.exit(0));
  process.on('message',id=>{
    if(!Number.isSafeInteger(id)||id<=0)process.exit(2);
    try{
      for(const root of roots){
        if(fs.realpathSync(root)!==root)process.exit(2);
        const fd=fs.openSync(root,fs.constants.O_DIRECTORY|fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
        fs.closeSync(fd);
        const dir=fs.opendirSync(root,{bufferSize:1});
        try{dir.readSync();}finally{dir.closeSync();}
      }
      process.send(id);
    }catch{process.exit(2);}
  });
`;
export function directoryAccess(roots,{launch=spawn,timeout=20000,idleMs=5000}={}){
  if(!Array.isArray(roots)||!roots.length||roots.some(root=>typeof root!=='string'||!root.startsWith('/')))
    throw Error('Explicit macOS directory roots required');
  if(!Number.isSafeInteger(idleMs)||idleMs<0||idleMs>5000)throw Error('Invalid directory helper lifetime');
  const approved=[...roots];
  let state='pending',closed=false,seq=0,worker,idle,request;
  function retire(child){
    if(!child||child!==worker)return;
    clearTimeout(idle);
    worker=undefined;
    try{child.kill('SIGKILL');}catch{ /* Already disconnected. */ }
  }
  function finish(item,value){
    if(item!==request)return;
    request=undefined;
    clearTimeout(item.slow);
    clearTimeout(item.timeout);
    state=value;
    const child=worker;
    if(value==='ready'&&!closed)idle=setTimeout(()=>retire(child),idleMs);
    else retire(child);
    item.resolve(value==='ready');
  }
  function start(){
    const child=launch(process.execPath,['-e',check,'--',...approved],{
      cwd:'/',stdio:['ignore','ignore','ignore','ipc'],env:{PATH:'/usr/bin:/bin'}
    });
    worker=child;
    function unavailable(){
      if(worker!==child)return;
      if(request)finish(request,'unavailable');
      else retire(child);
    }
    child.on('error',unavailable);
    child.once('exit',unavailable);
    child.once('disconnect',unavailable);
    child.on('message',id=>{
      if(worker!==child)return;
      if(!request||request.id!==id)return unavailable();
      finish(request,'ready');
    });
    return child;
  }
  function probe(){
    if(closed)return Promise.resolve(false);
    // A pending privacy prompt can be shared. A completed success never is.
    if(request)return request.promise;
    clearTimeout(idle);
    const item={id:++seq,...Promise.withResolvers()};
    request=item;
    item.slow=setTimeout(()=>{if(request===item)state='pending';},250);
    item.timeout=setTimeout(()=>finish(item,'timeout'),timeout);
    try{
      const child=worker??start();
      child.send(item.id,error=>{if(error)finish(item,'unavailable');});
    }catch{finish(item,'unavailable');}
    return item.promise;
  }
  async function admit(budget=1200){
    let timer;
    try{
      return await Promise.race([probe(),new Promise(resolve=>{
        timer=setTimeout(()=>resolve(false),budget);
      })]);
    }finally{clearTimeout(timer);}
  }
  function close(){
    closed=true;
    state='closed';
    if(request)finish(request,'closed');
    retire(worker);
  }
  return {probe,admit,status:()=>state,close};
}
