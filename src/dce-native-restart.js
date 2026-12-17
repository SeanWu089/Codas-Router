import {setTimeout as sleep} from 'node:timers/promises';

// The old managed backend can still hold a listener briefly after launchd
// bootout. Retry only the pre-bootstrap port check, never an ambiguous
// launchd failure or an authorization/configuration error.
export async function restartAfterPortRelease(start,{isLoaded=()=>false,pause=sleep,attempts=25,intervalMs=1000}={}){
  for(let i=0;i<attempts;i++){
    // launchctl bootout may return while print still sees the old job.
    // start() intentionally treats a loaded job as success outside restart.
    if(isLoaded()){
      if(i+1===attempts)throw Error('BACKEND_DRAIN_TIMEOUT');
      await pause(intervalMs);
      continue;
    }
    try{return await start();}
    catch(error){
      if(error?.message!=='PORT_IN_USE'||i+1===attempts)throw error;
      await pause(intervalMs);
    }
  }
  throw Error('BACKEND_RESTART_FAILED');
}
