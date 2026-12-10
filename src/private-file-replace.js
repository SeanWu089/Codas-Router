import { rename } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

// Windows may temporarily deny an otherwise valid replace while a file
// handle is open. Never delete the destination or weaken its permissions.
// Non-Windows behavior and permanent failures remain fail-closed.
export async function replacePrivateFile(from,to,{
  platform=process.platform,renameFile=rename,sleep=delay
}={}) {
  // Native Windows testing observed the first replacement after hard-link
  // initialization recovering after 1.1–1.4 seconds. Keep the total wait
  // bounded to 2.155 seconds rather than changing no-overwrite publication.
  const waits=platform==="win32" ? [15,40,100,200,400,600,800] : [];
  for(let attempt=0;;attempt++){
    try {await renameFile(from,to); return;}
    catch(error){
      if(attempt>=waits.length || !["EPERM","EACCES","EBUSY"].includes(error?.code)) throw error;
      await sleep(waits[attempt]);
    }
  }
}
