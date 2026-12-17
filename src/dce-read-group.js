import {randomUUID} from 'node:crypto';
import {parseWorkspaceLiteCall} from './dce-workspace-tools.js';
import {WSS_MAX_RESPONSE_BODY} from './dce-wss-protocol.js';

// The connector composes existing file reads. The local DevSpace service
// never sees additional_files, new tool names or another workspace handle.
// Both modern and legacy hosts may use just one of the two result fields.
const maxText=96*1024;
const bytes=value=>Buffer.byteLength(JSON.stringify(value));
const statuses=new Set(['ok','read_failed','non_text','output_limit','not_read']);

export function matchesFileGroup(reply,expected){
  const {content,structuredContent:sc}=reply.result;
  if(!Array.isArray(sc?.files)||sc.files.length!==expected.length||
      !Array.isArray(content)||content.length!==1||content[0]?.type!=='text'||
      typeof sc.result!=='string'||content[0].text!==sc.result||
      bytes(reply)>WSS_MAX_RESPONSE_BODY-4096)return false;
  return sc.files.every((file,i)=>file?.path===expected[i].path&&
    file.offset===expected[i].offset&&file.limit===expected[i].limit&&statuses.has(file.status));
}

export async function collectFileReads(payload,run){
  const call=parseWorkspaceLiteCall(payload,{multipleReads:true});
  if(call?.name!=='read'||!call.args.additional_files)throw Error('Invalid grouped read');
  const {workspace_id,additional_files,...first}=call.args;
  const files=[],blocks=[];
  // Malformed or extremely large RPC identifiers must not squeeze the
  // final MCP response out of its envelope, even after JSON escaping.
  const overhead=bytes([first,...additional_files])*2+2048;
  const available=Math.min(maxText,Math.floor((WSS_MAX_RESPONSE_BODY-4096-bytes(payload.id))/2)-overhead);
  let limited=false,ok=0,used=0;
  for(const item of [first,...additional_files]){
    let text='',status='not_read';
    if(!limited){
      const rpc={jsonrpc:'2.0',id:files.length?randomUUID():payload.id,method:'tools/call',
        params:{name:'read',arguments:{workspace_id,...item}}};
      const result=await run(rpc,files.length);
      // A denied admission, lost authorization or broken session discards
      // all earlier results. Only ordinary file-level tool errors are local.
      if(!result)return null;
      if(result.isError===true)status='read_failed';
      else if(!Array.isArray(result.content)||!result.content.every(
        c=>c?.type==='text'&&typeof c.text==='string'))status='non_text';
      else{
        text=result.content.map(c=>c.text).join('\n');
        const size=bytes(text);
        if(used+size>available){
          limited=true;status='output_limit';text='';
        }else{
          status='ok';used+=size;ok++;
        }
      }
    }
    files.push({...item,status});
    blocks.push('File '+JSON.stringify(item.path)+' ['+status+']'+(text?'\n'+text:''));
  }
  const result=blocks.join('\n\n');
  const reply={jsonrpc:'2.0',id:payload.id,result:{
    content:[{type:'text',text:result}],structuredContent:{result,files},
    ...(ok?{}:{isError:true})
  }};
  // Leave space for transport timing and the modern MCP response wrapper.
  if(bytes(reply)>WSS_MAX_RESPONSE_BODY-4096)throw Error('Grouped response too large');
  return reply;
}
