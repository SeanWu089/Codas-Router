import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter,once} from 'node:events';
import {spawn} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import {mkdtemp,realpath,rm,symlink,chmod,rename,mkdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {directoryAccess} from '../clients/macos/runtime/directory-access.mjs';

test('bundled Node directory read rejects missing and redirected roots and detects later loss',async t=>{
  const root=await realpath(await mkdtemp(path.join(os.tmpdir(),'DCE probe ')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const gate=directoryAccess([root]);
  assert.equal(await gate.probe(),true);
  await symlink(root,path.join(root,'alias'));
  assert.equal(await directoryAccess([root+'/alias']).probe(),false);
  await rm(root,{recursive:true});
  assert.equal(await gate.admit(),false);
  assert.equal(gate.status(),'unavailable');
});
test('a stalled prompt has one helper, bounded admission, independent heartbeat and retry',async()=>{
  let count=0,beats=0,kills=0;
  const gate=directoryAccess(['/fixture'],{timeout:150,launch(){
    const child=new EventEmitter();
    child.kill=()=>{kills++;};
    count++;
    child.send=id=>{if(count>1)setImmediate(()=>child.emit('message',id));};
    return child;
  }});
  const timer=setInterval(()=>beats++,5);
  try{
    const first=gate.probe();
    assert.equal(await gate.admit(35),false);
    assert.equal(count,1);
    assert.equal(await first,false);
    assert.ok(beats>0);
    assert.equal(kills,1);
    assert.equal(gate.status(),'timeout');
    assert.equal(await gate.admit(),true);
    assert.equal(gate.status(),'ready');
    gate.close();
    assert.equal(await gate.admit(),false);
  }finally{clearInterval(timer);}
});

async function fixture(t,opts={}) {
 const tmp=await realpath(await mkdtemp(path.join(os.tmpdir(),'codas-probe-')));
 const a=tmp+'/a',b=tmp+'/b',cs=[];
 await Promise.all([mkdir(a),mkdir(b)]);
 const launcher=opts.launch??spawn;
 const service=directoryAccess([a,b],{...opts,launch(...args){const c=launcher(...args);cs.push(c);return c;}});
 t.after(async()=>{service.close();await rm(tmp,{recursive:true,force:true})});
 return {tmp,a,b,cs,service};
}
test('successive admissions each recheck the current roots and reuse the running helper',async t=>{
 const {a,cs,service}=await fixture(t);
 assert.equal(await service.admit(),true);
 assert.equal(await service.admit(),true);
 assert.equal(cs.length,1);
 await rename(a,a+'.moved');
 assert.equal(await service.admit(),false);
 assert.equal(service.status(),'unavailable');
 await rename(a+'.moved',a);
 assert.equal(await service.admit(),true);
});
test('a symlink substitution and removal of a second root are both denied',async t=>{
 const {a,b,service}=await fixture(t);
 assert.equal(await service.admit(),true);
 await rename(a,a+'.moved');await symlink(b,a);
 assert.equal(await service.admit(),false);
 await rm(a);await rename(a+'.moved',a);
 assert.equal(await service.admit(),true);
 await rename(b,b+'.moved');
 assert.equal(await service.admit(),false);
});
test('permission loss on a temporary directory after success denies a fresh check',async t=>{
 if(process.getuid?.()===0)return t.skip('requires an unprivileged user');
 const {a,service,cs}=await fixture(t);
 assert.equal(await service.admit(),true);
 try{
  await chmod(a,0);
  assert.equal(await service.admit(),false);
  assert.equal(cs.length,1);
 }finally{await chmod(a,0o700)}
 assert.equal(await service.admit(),true);
});
test('concurrent callers share only the active probe, a closed service always denies',async t=>{
 const {cs,service}=await fixture(t);
 const pending=Array.from({length:6},()=>service.admit());
 assert.deepEqual(await Promise.all(pending),Array(6).fill(true));
 assert.equal(cs.length,1);
 service.close();service.close();
 assert.equal(await service.admit(),false);
 assert.equal(service.status(),'closed');
});
test('idle exit and abrupt exit permit a fresh check only on the next request',async t=>{
 const {cs,service}=await fixture(t,{idleMs:60});
 assert.equal(await service.admit(),true);
 const exited=once(cs[0],'exit');
 await exited;
 assert.equal(await service.admit(),true);
 assert.equal(cs.length,2);
 const end=once(cs[1],'exit');cs[1].kill('SIGKILL');await end;
 assert.equal(await service.admit(),true);
 assert.equal(cs.length,3);
});
function mock(){return Object.assign(new EventEmitter(),{sent:[],send(m,cb){this.sent.push(m);cb?.()},kill(){this.dead=true}})}
test('no late success after shutdown, timeout or unexpected message',async t=>{
 const {cs,service}=await fixture(t,{launch:mock,timeout:15});
 const first=service.admit(80);
 assert.equal(await first,false);assert.equal(cs[0].dead,true);
 assert.equal(service.status(),'timeout');
 const second=service.admit(80);
 cs[0].emit('message',cs[0].sent[0]);
 cs[1].emit('message',-1);
 assert.equal(await second,false);
 const third=service.admit(80);service.close();
 cs[2].emit('message',cs[2].sent[0]);
 assert.equal(await third,false);
 assert.equal(service.status(),'closed');
});
test('one reply cannot satisfy a later request, failure never loops through a second launch',async t=>{
 const {cs,service}=await fixture(t,{launch:mock,timeout:80});
 const f=service.admit();
 cs[0].emit('message',cs[0].sent[0]);
 assert.equal(await f,true);
 const s=service.admit();
 cs[0].emit('message',cs[0].sent[0]);
 assert.equal(await s,false);assert.equal(cs.length,1);
 const p=service.admit();cs[1].emit('error',Error('launch failure'));
 assert.equal(await p,false);assert.equal(cs.length,2);
});
test('admission budget expires even with a still running isolated probe',async t=>{
 const {service,cs}=await fixture(t,{launch:mock,timeout:150});
 assert.equal(await service.admit(4),false);
 assert.equal(cs.length,1);
 service.close();await wait(1);
 assert.equal(await service.admit(),false);
});

test('the helper requires explicit roots and a bounded idle lifetime',()=>{
  for(const roots of [[],['relative'],null,['']])assert.throws(()=>directoryAccess(roots));
  for(const idleMs of [-10,5001,Infinity])assert.throws(()=>directoryAccess(['/fixture'],{idleMs}));
});
test('lost IPC fails closed, never launches a new worker on behalf of a failed check',async t=>{
  const {cs,service}=await fixture(t,{launch:mock,timeout:200});
  const p=service.admit();
  cs[0].emit('disconnect');
  assert.equal(await p,false);
  assert.equal(cs.length,1);
  const next=service.admit();
  cs[0].emit('message',cs[0].sent[0]);
  cs[1].emit('message',cs[1].sent[0]);
  assert.equal(await next,true);
  service.close();
  assert.equal(cs[1].dead,true);
});
test('synchronous launch or IPC failure cannot leave a ready gate',async()=>{
  for(const launch of [()=>{throw Error('launch failed');},()=>{
    const child=mock();child.send=()=>{throw Error('IPC failure');};return child;
  }]){
    const gate=directoryAccess(['/fixture'],{launch});
    assert.equal(await gate.admit(),false);
    assert.equal(gate.status(),'unavailable');
    gate.close();
  }
});
