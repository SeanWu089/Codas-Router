// Mac-only, read-only projection. Do not turn either config directory into
// a DevSpace root or enable the vendor's directory-wide skill file fallback.
import path from 'node:path';
import {constants} from 'node:fs';
import {open,realpath,readdir,lstat} from 'node:fs/promises';
import {createHash} from 'node:crypto';

const hash=text=>createHash('sha256').update(text).digest('hex');
const instruction='~/.codex/AGENTS.md';
const bases=['.agents/skills','.codex/skills'];
const validName=s=>/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(s);
const size=v=>Buffer.byteLength(JSON.stringify(v));
const deny=()=>({statusCode:403,headers:{'content-type':'application/json'},body:Buffer.from('{"error":"dce_local_scope_denied"}')});
export function personalContext({home,parseYaml}){
  const catalogs=new Map();
  async function readExact(relative){
    const file=path.join(home,relative);
    try{
      if(await realpath(file)!==file)return;
      const before=await lstat(file);
      if(!before.isFile()||before.nlink!==1||before.size>524288)return;
      const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try{
        const stat=await handle.stat();
        if(stat.ino!==before.ino||stat.dev!==before.dev||!stat.isFile()||stat.nlink!==1||
           stat.size>524288||await realpath(file)!==file)return;
        return await handle.readFile('utf8');
      }finally{await handle.close();}
    }catch{return;}
  }
  async function attach(message){
    const result=message.result,context=result?.structuredContent;
    if(!context?.workspace_id||result.isError)return;
    const entries=new Map(),skills=[],names=new Set();
    const global=await readExact('.codex/AGENTS.md');
    if(global&&size(global)<65536){
      context.agents_files=[{path:instruction,content:global},...(context.agents_files??[])];
      entries.set(instruction,hash(global));
    }
    let bytes=size(message);
    for(const base of bases){
      const folder=path.join(home,base);
      if(await realpath(folder).catch(()=>null)!==folder)continue;
      const dirs=await readdir(folder,{withFileTypes:true}).catch(()=>[]);
      for(const dir of dirs.slice(0,512)){
        if(!dir.isDirectory()||!validName(dir.name))continue;
        const relative=base+'/'+dir.name+'/SKILL.md';
        const text=await readExact(relative);
        const front=text?.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
        if(!front||front[1].length>16384)continue;
        let meta;
        try{meta=parseYaml(front[1],{maxAliasCount:0,logLevel:'silent'});}catch{continue;}
        if(typeof meta?.name!=='string'||!validName(meta.name)||names.has(meta.name)||
          typeof meta.description!=='string'||!meta.description.trim()||meta['disable-model-invocation']===true)continue;
        const item={name:meta.name,description:meta.description.slice(0,1500),path:'~/'+relative};
        const cost=size(item)+1;
        if(bytes+cost>230*1024)continue;
        bytes+=cost;names.add(item.name);skills.push(item);entries.set(item.path,hash(text));
      }
    }
    context.skills=skills;
    context.instruction=(context.instruction??'')+' Read relevant SKILL.md entries using the exact paths returned. Other personal files are not exposed.';
    catalogs.delete(context.workspace_id);
    catalogs.set(context.workspace_id,entries);
    if(catalogs.size>256)catalogs.delete(catalogs.keys().next().value);
  }
  async function read(payload){
    if(payload.params?.name!=='read')return null;
    const {path:name,workspace_id,offset=1,limit=2000}=payload.params.arguments;
    if(!name.startsWith('~/'))return null;
    const expected=catalogs.get(workspace_id)?.get(name);
    if(!expected)return deny();
    const text=await readExact(name.slice(2));
    if(!text||hash(text)!==expected)return deny();
    const lines=text.split(/\r?\n/),selected=[];
    let bytes=0;
    for(const line of lines.slice(offset-1,offset-1+limit)){
      bytes+=size(line)+2;
      if(bytes>90000)break;
      selected.push(line);
    }
    if(!selected.length&&offset<=lines.length)return deny();
    const next=offset+selected.length;
    const value=selected.join('\n')+(next<=lines.length?'\n[More lines; use offset='+next+']':'');
    return {statusCode:200,headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store'},
      body:Buffer.from(JSON.stringify({jsonrpc:'2.0',id:payload.id,result:{content:[{type:'text',text:value}],structuredContent:{result:value}}}))};
  }
  return Object.freeze({attach,read});
}
