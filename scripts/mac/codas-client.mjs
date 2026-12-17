#!/usr/bin/env node
// Mac TPN client. One interactive or stdio session, no credential files.
import {createServer} from 'node:http';
import {request} from 'node:https';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const client_id='codas-mac-desktop-v1',host='127.0.0.1:49169',redirect_uri='http://'+host+'/callback';
const tools=new Set(['open_workspace','read','exec_command','apply_patch','write_stdin','show_changes']);
const random=()=>randomBytes(32).toString('base64url');
const status=()=>JSON.parse(readFileSync(homedir()+'/Library/Application Support/Codas DCE Preview/status.json'));
function thisMac(){
  const s=status();
  if(!s.connected||!s.view?.localId||s.directoryAccess!=='ready'||Math.abs(s.seen-Date.now())>20000)throw Error('MAC_NOT_READY');
  return s.view.localId;
}
function proxyAgent(){
  const cfg=execFileSync('/usr/sbin/scutil',['--proxy'],{encoding:'utf8'});
  const setting=k=>cfg.match(new RegExp('\\bHTTPS'+k+' : (\\S+)'))?.[1];
  const addr=setting('Proxy'),port=Number(setting('Port'));
  if(setting('Enable')!=='1'||!addr||!/^[-.a-zA-Z0-9]+$/.test(addr)||!Number.isInteger(port)||port<1||port>65535)throw Error('HTTPS_PROXY_UNAVAILABLE');
  execFileSync('/usr/bin/nc',['-z','-w','2',addr,String(port)],{stdio:'ignore'});
  const proxy='http://'+addr+':'+port;
  for(const name of ['HTTP_PROXY','HTTPS_PROXY','http_proxy','https_proxy'])process.env[name]=proxy;
  process.env.NO_PROXY=process.env.no_proxy=['localhost','127.0.0.1','::1','.local','10.0.0.0/8','172.16.0.0/12','192.168.0.0/16',process.env.NO_PROXY,process.env.no_proxy].filter(Boolean).join(',');
  const require=createRequire(homedir()+'/Applications/Codas DCE Preview.app/Contents/Resources/CodasRuntime/router/package.json');
  return new (require('https-proxy-agent').HttpsProxyAgent)(proxy,{keepAlive:true,maxSockets:1});
}
async function approve(origin,signal){
  const state=random(),verifier=random();
  let finish;
  const result=new Promise(r=>finish=r);
  const server=createServer((req,res)=>{
    if(req.headers.host!==host||req.method!=='GET'||!req.url.startsWith('/callback?'))return res.writeHead(404).end();
    const u=new URL(req.url,redirect_uri);
    if(u.searchParams.get('state')!==state)return res.writeHead(400).end();
    const code=u.searchParams.get('code');
    res.writeHead(200,{'content-type':'text/plain; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer'}).end(code?'Codas 已收到授权，可关闭此页面。':'未授权。');
    finish(code);
  });
  const timeout=setTimeout(()=>finish(null),300000);
  try{
    await new Promise((r,j)=>server.once('error',j).listen(49169,'127.0.0.1',r));
    signal.throwIfAborted();
    signal.addEventListener('abort',()=>finish(null),{once:true});
    const q=new URLSearchParams({client_id,redirect_uri,response_type:'code',scope:'mcp:invoke',resource:origin+'/mcp',state,code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')});
    execFileSync('/usr/bin/open',['-a','Google Chrome',origin+'/authorize?'+q],{stdio:'ignore'});
    console.error('请在 Chrome 确认 Codas 本机客户端授权。');
    const code=await result;
    if(!code)throw Error('CONSENT_REQUIRED');
    return {grant_type:'authorization_code',redirect_uri,code,code_verifier:verifier};
  }finally{clearTimeout(timeout);server.close();}
}
function transport(origin,agent){
  return (path,body,token,operation)=>new Promise((res,rej)=>{
    const form=body instanceof URLSearchParams;
    const headers={'content-type':form?'application/x-www-form-urlencoded':'application/json',accept:'application/json, text/event-stream',
      ...(token?{authorization:'Bearer '+token}:{}),...(operation?{'x-codas-operation':operation}:{}),'mcp-protocol-version':'2025-11-25'};
    const r=request(origin+path,{method:'POST',agent,headers,signal:AbortSignal.timeout(30000)},s=>{
      const chunks=[];let size=0;
      s.on('error',rej).on('data',b=>{size+=b.length;if(size>1024*1024)s.destroy(Error('REPLY_TOO_LARGE'));else chunks.push(b);}).on('end',()=>{
        try{
          if(s.statusCode<200||s.statusCode>=300)throw Error('HTTP_'+s.statusCode);
          const data=Buffer.concat(chunks).toString();
          if(!data)return res(null);
          if(s.headers['content-type']?.startsWith('text/event-stream')){
            const replies=data.split(/\r?\n\r?\n/).map(event=>event.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5)).join('\n')).filter(Boolean).map(x=>JSON.parse(x)).filter(x=>x.id===body.id);
            if(replies.length!==1)throw Error('UNMATCHED_REPLY');
            return res(replies[0]);
          }
          res(JSON.parse(data));
        }catch(e){rej(e);}
      });
    });
    r.on('error',rej);r.end(form?body.toString():JSON.stringify(body));
  });
}
export function session(origin,post,login,now=Date.now){
  let grant,renewAt=0;
  async function ensure(){
    if(grant&&now()<renewAt)return;
    const fields=grant?{grant_type:'refresh_token',refresh_token:grant.refresh_token}:await login();
    const next=await post('/token',new URLSearchParams({client_id,resource:origin+'/mcp',...fields}));
    if(!next?.access_token||!next.refresh_token||!Number.isFinite(next.expires_in))throw Error('BAD_GRANT');
    grant=next;renewAt=now()+1000*(next.expires_in-30);
  }
  return {
    async call(payload){
      if(!payload||payload.jsonrpc!=='2.0')throw Error('BAD_REQUEST');
      if(payload.method==='notifications/initialized')return null;
      if(!['tools/list','initialize','ping','tools/call'].includes(payload.method))throw Error('UNSUPPORTED_METHOD');
      const tool=payload.method==='tools/call';
      if(tool){
        const {name,arguments:args}=payload.params??{};
        if(!tools.has(name)||!args)throw Error('UNSUPPORTED_TOOL');
        if(name==='open_workspace'){
          if(args.mode&&args.mode!=='checkout'||args.base_ref!==undefined)throw Error('CHECKOUT_ONLY');
          args.mode='checkout';args.device_id??=thisMac();
        }
        await ensure();
      }
      const operation=tool?now()+'.'+randomUUID():undefined;
      const reply=await post('/mcp',payload,tool?grant.access_token:null,operation);
      if(reply?.id!==payload.id||reply.jsonrpc!=='2.0')throw Error('UNMATCHED_REPLY');
      if(payload.method==='tools/list'&&reply.result?.tools){
        reply.result.tools=reply.result.tools.filter(t=>tools.has(t.name));
        for(const t of reply.result.tools){
          delete t.securitySchemes;delete t._meta;
          if(t.name==='open_workspace'){
            t.inputSchema.properties.mode.enum=['checkout'];delete t.inputSchema.properties.base_ref;
          }
        }
      }
      return reply;
    },
    async close(){
      if(!grant)return;
      for(let i=0;i<3;i++){
        try{
          await post('/revoke',new URLSearchParams({client_id,token:grant.refresh_token,token_type_hint:'refresh_token'}));
          try{await post('/oauth/token-status',{},grant.access_token);}
          catch(e){if(e.message==='HTTP_401'){grant=null;return;}}
        }catch{}
      }
      throw Error('REVOCATION_UNCONFIRMED');
    }
  };
}
async function main(){
  const [origin,mode,...extra]=process.argv.slice(2);
  if(!origin||new URL(origin).origin!==origin||!origin.startsWith('https://')||extra.length||!['--stdio','--shell'].includes(mode))throw Error('USAGE');
  const agent=proxyAgent(),abort=new AbortController();
  const api=session(origin,transport(origin,agent),()=>approve(origin,abort.signal));
  const input=createInterface({input:process.stdin,terminal:false});
  for(const sig of ['SIGINT','SIGTERM','SIGHUP'])process.once(sig,()=>{abort.abort();input.close();});
  let wid;
  const shell=mode==='--shell';
  if(shell)console.error('open /绝对路径  |  read 相对路径  |  run 命令  |  changes  |  quit');
  try{
    for await(const line of input){
      if(abort.signal.aborted||shell&&line==='quit')break;
      let payload;
      try{
        if(shell){
          const [verb,...parts]=line.split(' '),value=parts.join(' ');
          let [name,args]=({open:['open_workspace',{path:value}],run:['exec_command',{cmd:value}],read:['read',{path:value}],changes:['show_changes',{}]})[verb]??[];
          if(!name||verb!=='open'&&!wid)throw Error('OPEN_FIRST');
          if(verb==='open')wid=undefined;else args.workspace_id=wid;
          payload={jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:args}};
        }else payload=JSON.parse(line);
        if(!Object.hasOwn(payload,'id'))continue;
        const begin=Date.now(),reply=await api.call(payload);
        if(!shell){console.log(JSON.stringify(reply));continue;}
        const sc=reply.result?.structuredContent;
        if(payload.params.name==='open_workspace')wid=sc?.workspace_id;
        console.log(reply.result?.content?.map(c=>c.text).join('\n')||JSON.stringify(reply.error??sc));
        console.error(Date.now()-begin+' ms');
      }catch(e){
        const message=/^(HTTP_\d+|[A-Z_]+)$/.test(e.message)?e.message:'REQUEST_FAILED';
        if(shell)console.error(message+'。未自动重试，请先核对执行结果。');
        else console.log(JSON.stringify({jsonrpc:'2.0',id:payload?.id??null,error:{code:-32000,message:message+'; verify outcome before repeating'}}));
      }
    }
  }finally{
    input.close();
    try{await api.close();console.error('会话已结束。');}finally{agent.destroy();}
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(e=>{console.error(e.message==='REVOCATION_UNCONFIRMED'?'无法确认撤销，请检查授权状态。':'Codas 客户端无法启动。请检查地址、代理和回调端口。');process.exitCode=1;});
