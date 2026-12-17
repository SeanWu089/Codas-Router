// Session-local admission. Only consume frames from the pinned Gateway WSS.
import {randomUUID} from 'node:crypto';
import {validMessageId,encodeWssMessage} from './dce-wss-protocol.js';
import {parseWorkspaceLiteCall} from './dce-workspace-tools.js';
import {collectFileReads} from './dce-read-group.js';
import {operationPattern} from './tpn-journal.js';
export function tpnTarget({node,live,authorize,prepare,observe,desktop=false,signedDigest,clock=Date.now,multipleReads=false}){
  const session=randomUUID(),seen=new Set();
  const canGroup=desktop===true&&multipleReads===true;
  let busy=false;
  async function receive(msg){
    const {id,payload,digest,issued}=msg;
    const fresh=()=>live()&&Number.isSafeInteger(issued)&&clock()>=issued-500&&clock()<issued+2000;
    if(msg.type!=='tpn-call'||msg.node!==node||session!==msg.session||!validMessageId(id)||seen.has(id))return;
    const respond=fields=>encodeWssMessage({type:'tpn-result',session,id,...fields});
    if(seen.size>=4096)return respond({denied:true});
    seen.add(id);
    const call=parseWorkspaceLiteCall(payload,{multipleReads:canGroup});
    const grouped=call?.name==='read'&&call.args.additional_files;
    if(busy||!fresh()||!digest||!call||grouped&&
        !(typeof msg.operation==='string'&&operationPattern.test(msg.operation)))return respond({denied:true});
    busy=true;
    let started=false;
    try{
      const began=clock(),timing={admit:0,prepare:0,backend:0,observe:0};
      const measure=async(key,fn)=>{
        const start=clock();
        try{return await fn();}finally{timing[key]+=Math.max(0,clock()-start);}
      };
      const run=async rpc=>{
        const allowed=()=>measure('admit',()=>authorize(rpc,digest,msg.operation));
        if(!fresh()||!await allowed())return null;
        const execute=await measure('prepare',()=>prepare(rpc));
        if(typeof execute!=='function')return null;
        if(!fresh()||!await allowed()||!fresh())return null;
        started=true;
        const reply=await measure('backend',execute);
        if(!live()||reply?.id!==rpc.id)throw Error('Unverified target result');
        await measure('observe',()=>observe(rpc,reply));
        return reply;
      };
      const reply=grouped?await collectFileReads(payload,async rpc=>{
        const part=await run(rpc);
        if(!part)return null;
        if(part.jsonrpc!=='2.0'||part.error||!part.result)throw Error('Unverified file result');
        return part.result;
      }):await run(payload);
      if(!reply)return respond({denied:true});
      if(!live())return respond({uncertain:true});
      if(!desktop||!msg.operation)return respond({reply});
      timing.total=Math.max(0,clock()-began);
      return respond({reply,timing});
    }catch{return respond(started?{uncertain:true}:{denied:true});}
    finally{busy=false;}
  }
  return {join:encodeWssMessage({type:'tpn-join',session,desktop,signedDigest,...(canGroup?{readFiles:1}:{})}),receive};
}
