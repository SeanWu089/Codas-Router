// Guarded scheduler for the membership-only DCE supervisor. The application
// supplies its native single-instance guard and synchronous stream fencing.
// This module never opens a public endpoint, enables execution or installs
// a service. It must not be used as a cached authorization decision.
export async function startDceRuntimeHost({supervisor,acquireGuard,onFence,onRole=()=>{},onAdmissionTiming=()=>{},intervalMs=1500,jitterMs=Math.min(250,intervalMs),clock=Date.now,random=Math.random}={}){
  if(!supervisor||!['step','authorizeRequest','stop'].every(k=>typeof supervisor[k]==='function')||
      typeof acquireGuard!=='function'||typeof onFence!=='function'||typeof onRole!=='function'||
      !Number.isSafeInteger(intervalMs)||intervalMs<100||intervalMs>5000||
      !Number.isSafeInteger(jitterMs)||jitterMs<0||jitterMs>intervalMs||
      typeof clock!=='function'||typeof random!=='function'||typeof onAdmissionTiming!=='function')throw Error('Explicit DCE host guard and fencing adapters required');
  const release=await acquireGuard();if(typeof release!=='function')throw Error('DCE host guard not acquired');
  let closed=false,faulted=false,fenceFailed=false,serving=false,epoch=null,pending=null,admission=null,timer=null,stopping=null;
  let generation=0,checkedGeneration=-1,recovery=null;
  let status={role:'recovering',reason:'starting',mayContend:false,mayServe:false};
  const parallel=supervisor.concurrentRequestAdmission===true&&typeof supervisor.canAdmit==='function';
  const mayServe=()=>{try{return serving&&!closed&&!faulted&&(parallel?supervisor.canAdmit()===true:!pending);}catch{return false;}};
  function fence(reason){const wasServing=serving;serving=false;epoch=null;if(wasServing){try{onFence(reason);}catch{fenceFailed=true;faulted=true;supervisor.stop();}}}
  function publish(value){
    const allow=!closed&&!faulted&&value?.role==='core'&&value.mayServe===true&&Number.isSafeInteger(value.epoch)&&value.epoch>0;
    if(!allow||serving&&epoch!==value.epoch)fence('authority-changed');
    if(allow&&!faulted){serving=true;epoch=value.epoch;}
    status={role:allow&&!faulted?'core':value?.role==='core'?'recovering':value?.role??'recovering',reason:typeof value?.reason==='string'?value.reason:'unknown',mayContend:!closed&&!faulted&&value?.mayContend===true,mayServe:serving,...(serving?{epoch}:{})};
    try{onRole({...status});}catch{fence('role-observer-failed');faulted=true;supervisor.stop();status={role:'recovering',reason:'role-observer-failed',mayContend:false,mayServe:false};}
    return {...status};
  }
  function arm(){
    if(closed||faulted)return;
    const sample=random(),fraction=Number.isFinite(sample)?Math.max(0,Math.min(1,sample)):0;
    // Connected members sleep until a real lease boundary. A renewal
    // notification can move the follower's deadline without another read.
    const scheduledAt=clock(),due=supervisor.nextCheckAt?.(status.role);
    const delay=Number.isSafeInteger(due)?Math.max(100,Math.min(30000,due-scheduledAt)):
      intervalMs+Math.floor(fraction*jitterMs);
    timer=setTimeout(()=>{
      timer=null;
      const elapsed=clock()-scheduledAt;
      // A suspended process cannot observe native power events. A late or
      // backwards wall-clock timer is a conservative resume signal.
      if(elapsed<0||elapsed>delay+Math.max(1000,intervalMs))void trigger('wake');
      else if(Number.isSafeInteger(due)&&supervisor.nextCheckAt?.(status.role)>clock())arm();
      else void tick();
    },delay);
  }
  function tick(){
    if(closed||faulted)return Promise.resolve({...status,mayServe:false});
    if(pending)return pending;
    if(admission){
      const resume=()=>new Promise(resolve=>setImmediate(resolve)).then(tick);
      return admission.then(resume,resume);
    }
    if(timer){clearTimeout(timer);timer=null;}
    const version=generation;
    pending=Promise.resolve().then(async()=>{
      let value;
      try{value=await supervisor.step();}catch{value={role:'recovering',reason:'supervisor-step-failed'};}
      try{
        checkedGeneration=version;
        return !closed&&!faulted&&version===generation?publish(value):{...status,mayServe:false};
      }finally{pending=null;arm();}
    });
    return pending;
  }
  function trigger(reason){
    if(!['wake','reconnect','heartbeat-failed'].includes(reason))throw Error('Unknown DCE recovery event');
    if(closed||faulted)return Promise.resolve({...status,mayServe:false});
    generation++;
    fence(reason);
    publish({role:'recovering',reason});
    if(!recovery)recovery=Promise.resolve().then(async()=>{
      while(!closed&&!faulted&&checkedGeneration!==generation)await tick();
      return {...status,mayServe:mayServe()};
    }).finally(()=>{recovery=null;});
    return recovery;
  }
  const host=Object.freeze({
    tick,trigger,status:()=>({...status,mayServe:mayServe()}),
    // One bounded member admission may wait for an in-progress tick. While
    // verifying it, defer the next tick instead of invalidating its snapshot
    // mid-request. Additional concurrent requests fail closed, not queue.
    async serveMember(token,respond){
      if(typeof respond!=='function'||typeof supervisor.authorizeMember!=='function')throw Error('Member admission adapter required');
      if(closed||faulted||admission){respond({mode:'unavailable'});return;}
      const previous=pending,version=generation;
      admission=Promise.resolve().then(async()=>{
        if(previous)await previous;
        if(closed||faulted||!serving||version!==generation){respond({mode:'unavailable'});return;}
        const expected=epoch;let proof;
        try{proof=await supervisor.authorizeMember(token);}catch{proof={mode:'unavailable'};}
        if(version!==generation||closed||faulted||epoch!==expected){respond({mode:'unavailable'});return;}
        if(!serving||!proof||proof.mode==='unavailable'){
          respond({mode:'unavailable'});fence('member-authority-unavailable');return;
        }
        respond(proof);
      }).finally(()=>{admission=null;});
      return admission;
    },
    async authorizeRequest(expectedRoute){
      // A capable supervisor independently checks the same durable snapshot
      // and live Witness during a healthy tick. Other adapters retain the
      // serialized path. Never admit from display role alone.
      if(closed||faulted||!serving||admission)return false;
      const expected=epoch,version=generation,previous=pending;
      if(expectedRoute!==undefined&&(typeof supervisor.matchesRoute!=='function'||!supervisor.matchesRoute(expectedRoute)))return false;
      if(parallel&&!mayServe())return false;
      const started=performance.now();let waitMs=0,proofMs=null,accepted=false;
      admission=Promise.resolve().then(async()=>{
        if(previous&&!parallel)await previous;
        waitMs=Math.round(performance.now()-started);
        if(closed||faulted||!serving||epoch!==expected||version!==generation||expectedRoute!==undefined&&!supervisor.matchesRoute(expectedRoute))return false;
        const proofStarted=performance.now();
        try{if(await supervisor.authorizeRequest(expectedRoute)===true&&!closed&&!faulted&&serving&&epoch===expected&&mayServe()&&version===generation){accepted=true;return true;}}catch{}finally{proofMs=Math.round(performance.now()-proofStarted);}
        if(version!==generation||epoch!==expected||closed||faulted)return false;
        // Do not let a previously started background tick republish authority
        // after a newer admission failure. A subsequent tick can revalidate.
        generation++;
        fence('request-authority-unavailable');status={role:'recovering',reason:'request-authority-unavailable',mayContend:false,mayServe:false};return false;
      }).finally(()=>{admission=null;try{onAdmissionTiming({wait_ms:waitMs,proof_ms:proofMs,total_ms:Math.round(performance.now()-started),accepted});}catch{}});
      return admission;
    },
    stop(){
      if(stopping)return stopping;closed=true;if(timer)clearTimeout(timer);timer=null;fence('host-stopped');supervisor.stop();
      stopping=(async()=>{await pending;await admission?.catch(()=>{});await recovery;status={role:'recovering',reason:'host-stopped',mayContend:false,mayServe:false};if(fenceFailed)throw Error('DCE stream fencing failed; local guard retained');await release();})();return stopping;
    }
  });
  // Caller can inspect the initial state; a temporarily unavailable Witness
  // is not fatal and is retried without activating local service.
  await tick();return host;
}
