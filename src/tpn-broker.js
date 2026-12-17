// A connector handle is distinct from both an ordinary workspace and a local desktop handle.
const prefix='tpn_';
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
import {probeName} from './tpn-probe.js';
import {parseMcpResponseBody} from './mcp-routing.js';
import {createHash,randomUUID} from 'node:crypto';
import {parseWorkspaceLiteCall,workspaceCallGuidance,groupedReadHint} from './dce-workspace-tools.js';
import {collectFileReads,matchesFileGroup} from './dce-read-group.js';
import {WSS_MAX_RESPONSE_BODY,readWssBody,decodeWssBody,encodeWssMessage,validMessageId,unknownOutcome,unavailable} from './dce-wss-protocol.js';
const offline=()=>Response.json({error:'tpn_target_unavailable'},{status:503,headers:{'cache-control':'no-store'}});
const deny=()=>Response.json({error:'tpn_denied'},{status:403});
const connectorGuidance=workspaceCallGuidance+' '+groupedReadHint;
const timingFields=['admit','prepare','backend','observe','total'];
function addTargetTiming(sc,timing){
  // Fixed numeric fields only. Timings never take part in admission.
  delete sc.tpn_target_ms;
  if(!timing||!timingFields.every(k=>Number.isSafeInteger(timing[k])&&timing[k]>=0&&timing[k]<=25000))return;
  if(timing.admit+timing.prepare+timing.backend+timing.observe>timing.total)return;
  sc.tpn_target_ms=Object.fromEntries(timingFields.map(k=>[k,timing[k]]));
}
// Some hosts display only the text block. Match a native workspace title
// and its returned handle so JSON, file content and tool errors stay intact.
function adviseWorkspaceOpen(reply){
  const {structuredContent:sc,content}=reply.result;
  const prior=sc.instruction;
  if(prior!==undefined&&typeof prior!=='string')return;
  const item=content?.[0];
  const plain=item?.type==='text'&&typeof item.text==='string'&&
    !item.text.includes(connectorGuidance)&&
    ['Opened workspace','Workspace already open as','Opened isolated worktree workspace']
      .some(title=>item.text.startsWith(title+' '+sc.workspace_id+'.'));
  const structured=!prior?.includes(connectorGuidance);
  const copies=Number(structured)+Number(plain);
  if(!copies)return;
  // Keep headroom for Worker timing fields and the MCP response envelope.
  const bytes=Buffer.byteLength(JSON.stringify(reply));
  if(bytes+copies*Buffer.byteLength(connectorGuidance)+1024>=WSS_MAX_RESPONSE_BODY)return;
  if(structured)sc.instruction=prior?prior+'\n'+connectorGuidance:connectorGuidance;
  if(plain)item.text+='\n'+connectorGuidance;
}
export function tpnBroker({socketFor,grantFor,core,findBinding,journal,clock=Date.now}){
  const sessions=new Map(),bindings=new Map(),pending=new Map();
  function close(socket){
    sessions.delete(socket);
    for(const [key,b] of bindings)if(b.socket===socket)bindings.delete(key);
    for(const p of pending.values())if(p.socket===socket)p.finish(unknownOutcome());
  }
  function current(node,socket,digest){
    return !!core()&&socketFor(node)===socket&&sessions.has(socket)&&grantFor(socket)===digest;
  }
  function stillBound(key,binding){
    if(bindings.get(key)!==binding)return false;
    const stored=journal.lookup(key);
    return stored?.node===binding.node&&stored.digest===binding.digest;
  }
  function receive(socket,msg){
    const node=socket.deserializeAttachment()?.nodeId;
    if(msg.type==='tpn-join'){
      if(validMessageId(msg.session)&&!sessions.has(socket)&&socketFor(node)===socket){
        if(msg.signedDigest!==undefined&&!(typeof msg.signedDigest==='string'&&/^[a-f0-9]{64}$/.test(msg.signedDigest)))return;
        sessions.set(socket,msg.session);
        socket.serializeAttachment?.({...socket.deserializeAttachment(),tpnSession:msg.session,desktop:msg.desktop===true,
          readFiles:msg.desktop===true&&msg.readFiles===1?1:undefined,signedDigest:msg.signedDigest});
      }
      return;
    }
    const p=pending.get(msg.id);
    if(!p||socket!==p.socket||sessions.get(socket)!==msg.session)return;
    try{
      if(p.operation&&core()?.epoch!==p.epoch||!current(node,socket,p.digest)||p.end<=clock())return p.finish(unknownOutcome());
      if(msg.denied)return p.finish(deny());
      const reply=msg.reply;
      if(reply?.jsonrpc!=='2.0'||reply.id!==p.rpcId||!reply.result||
         p.grouped&&!matchesFileGroup(reply,p.grouped))return p.finish(unknownOutcome());
      if(p.open&&!reply.result.isError){
        const wid=reply.result.structuredContent?.workspace_id;
        if(typeof wid!=='string'||!wid||wid.length>256)return p.finish(unknownOutcome());
        const key=p.actor+'/'+wid,prior=bindings.get(key);
        if(prior&&prior.socket!==socket||!prior&&bindings.size>=512)return p.finish(deny());
        if(p.operation&&!journal.bind(key,node,p.digest))return p.finish(deny());
        if(p.plugin){
          reply.result.structuredContent.workspace_id=prefix+wid;
          for(const item of reply.result.content??[]){
            if(item.type==='text'&&typeof item.text==='string')item.text=item.text.replaceAll(wid,prefix+wid);
          }
        }
        bindings.set(key,{node,socket,digest:p.digest});
        socket.serializeAttachment?.({...socket.deserializeAttachment(),probeBinding:{key,digest:p.digest}});
      }
      if(reply.result.structuredContent){
        const sc=reply.result.structuredContent;
        sc.tpn_route='direct';
        sc.tpn_wss_ms=clock()-p.issued;
        if(p.plugin)addTargetTiming(sc,msg.timing);
        if(p.grouped)sc.tpn_read_mode='single_frame';
        // Legacy tpn_wss_ms includes the durable operation reservation.
        // Keep that definition stable and expose its nested duration only.
        if (p.plugin && p.reserveMs !== undefined) reply.result.structuredContent.tpn_reserve_ms=p.reserveMs;
        if (p.plugin && p.open && !reply.result.isError) adviseWorkspaceOpen(reply);
      }
      p.finish(Response.json(reply,{headers:{'cache-control':'no-store','x-tpn-direct':'1'}}));
    }catch{p.finish(unknownOutcome());}
  }
  // The public Worker has already checked this exact OAuth grant online.
  // Only its hash is needed for workspace affinity. No bearer is sent to peers.
  async function dispatch(request,affinity,operation=null,plugin=false,group=null){
    const payload=JSON.parse(decodeWssBody(await readWssBody(request)).toString());
    const call=parseWorkspaceLiteCall(payload,{multipleReads:plugin}),auth=request.headers.get('authorization');
    if(!call||!/^Bearer \S+$/.test(auth??''))return deny();
    const actor=affinity??createHash('sha256').update(auth).digest('hex');
    const open=call.name==='open_workspace',bound=bindings.get(actor+'/'+call.args.workspace_id);
    const node=open?call.args.device_id:bound?.node;
    if(!node)return deny();
    const socket=socketFor(node),session=sessions.get(socket);
    if(!session||pending.size>=32||!core()||request.signal.aborted)return unavailable();
    const digest=grantFor(socket);
    if(!digest||!open&&(bound.socket!==socket||bound.digest!==digest))return deny();
    const grouped=call.name==='read'&&call.args.additional_files?[call.args,...call.args.additional_files]:null;
    if(grouped&&(!operation||!plugin||socket.deserializeAttachment()?.readFiles!==1))return deny();
    if(group&&!group.active())return unavailable();
    const id=randomUUID(),issued=clock(),end=group?.end??issued+25000;
    const epoch=core()?.epoch;
    let receipt,reserveMs;
    if(operation){
      const rpcKey=plugin&&typeof payload.id==='string'&&uuid.test(payload.id)?payload.id:null;
      const reserveStarted=clock();
      receipt=await journal.reserve(actor,operation,node,digest,group?.parent??call,rpcKey);
      reserveMs=Math.max(0,clock()-reserveStarted);
      if(receipt.error)return Response.json({error:receipt.error},{status:409});
      if(core()?.epoch!==epoch||!current(node,socket,digest)||request.signal.aborted||clock()-issued>1500||group&&!group.active()){
        receipt.finish('not_sent');return unavailable();
      }
      // Complete the caller's receipt only after all files and the final
      // online check. Subsequent frames still have independent receipts.
      if(group?.parent){group.receipt=receipt;receipt=null;}
    }
    const frame=encodeWssMessage({operation,type:'tpn-call',node,session,digest,id,issued,payload});
    return new Promise(resolve=>{
      const timer=setTimeout(()=>finish(unknownOutcome()),Math.max(1,end-clock()));
      function finish(response){
        clearTimeout(timer);pending.delete(id);
        try{receipt?.finish(response.ok?'completed':response.status===403?'denied':'uncertain');}
        catch{return resolve(unknownOutcome());}
        resolve(response);
      }
      pending.set(id,{finish,operation,plugin,reserveMs,epoch,actor,open,grouped,socket,digest,end,issued,rpcId:payload.id});
      try{socket.send(frame);}catch{finish(unknownOutcome());}
    });
  }
  // Pre-upgrade desktops still accept only single reads. Decide before
  // sending anything. A lost session or denial never selects a second route.
  async function sequentialReads(request,payload,actor,operation,group){
    const {end,active}=group,begin=clock();
    let reserveMs=0,complete=true;
    const timing=Object.fromEntries(timingFields.map(k=>[k,0]));
    try{
      const reply=await collectFileReads(payload,async(rpc,index)=>{
        if(!active())return null;
        const part=new Request(request.url,{method:'POST',headers:request.headers,body:JSON.stringify(rpc),signal:request.signal});
        // The parent UUID and the complete group fingerprint are reserved
        // first. All later frames have their own operation and receipt.
        const id=index?clock()+'.'+randomUUID():operation;
        const response=await dispatch(part,actor,id,true,index?{end,active}:group);
        if(!response.ok)throw response;
        const data=await response.json();
        if(!active()||data.id!==rpc.id||!data.result)return null;
        reserveMs+=data.result.structuredContent?.tpn_reserve_ms??0;
        const t=data.result.structuredContent?.tpn_target_ms;
        if(t)for(const k of timingFields)timing[k]+=t[k];
        else complete=false;
        return data.result;
      });
      if(!reply||!active())return deny();
      Object.assign(reply.result.structuredContent,{
        tpn_route:'direct',tpn_read_mode:'sequential',tpn_reserve_ms:reserveMs,tpn_wss_ms:clock()-begin
      });
      if(complete)addTargetTiming(reply.result.structuredContent,timing);
      return Response.json(reply,{headers:{'cache-control':'no-store','x-tpn-direct':'1'}});
    }catch(e){return e instanceof Response?e:unknownOutcome();}
  }
  async function dispatchReads(request,payload,actor,operation,call,binding,info,beforeRelease){
    const {node,socket,digest}=binding,key=actor+'/'+call.args.workspace_id;
    const epoch=core()?.epoch,end=clock()+25000;
    const active=()=>!request.signal.aborted&&clock()<end&&core()?.epoch===epoch&&
      current(node,socket,digest)&&socket.deserializeAttachment()?.tpnSession===info.tpnSession&&
      stillBound(key,binding);
    const group={end,active,parent:call};
    let state='uncertain';
    try{
      const response=info.readFiles===1?
        await dispatch(request,actor,operation,true,group):
        await sequentialReads(request,payload,actor,operation,group);
      if(!response.ok){
        if(response.status===403)state='denied';
        return response;
      }
      const rejected=await beforeRelease?.();
      if(rejected||!active()){
        state='denied';
        return rejected??deny();
      }
      state='completed';
      return response;
    }finally{group.receipt?.finish(state);}
  }
  async function probe(request,normal,connector=false,beforeRelease){
    const payload=await request.clone().json(),call=parseWorkspaceLiteCall(payload,{multipleReads:connector});
    if(!call)return connector?deny():normal();
    const auth=request.headers.get('authorization');
    if(!/^Bearer \S+$/.test(auth??''))return deny();
    let actor=request.headers.get('x-tpn-affinity');
    if(!/^[a-f0-9]{64}$/.test(actor))return connector?deny():normal();
    const opening=call.name==='open_workspace'&&call.args.device_id&&call.args.mode!=='worktree';
    const tagged=call.args.workspace_id?.startsWith(prefix);
    let operation=request.headers.get('x-codas-operation');
    // Select by authenticated client, never by target availability. An offline
    // target or a pre-TPN handle must not send an operation through the Core.
    const plugin=connector&&operation===null;
    const grouped=call.name==='read'&&Boolean(call.args.additional_files);
    if(grouped&&!plugin)return deny();
    if(tagged&&!plugin)return deny();
    if(plugin){
      if(call.name==='open_workspace'){
        call.args.device_id??=core()?.nodeId;
        if(!call.args.device_id)return offline();
        call.args.mode??='checkout';
      }else{
        if(!tagged||call.args.workspace_id===prefix)return deny();
        call.args.workspace_id=call.args.workspace_id.slice(prefix.length);
      }
      actor=createHash('sha256').update('connector/'+actor).digest('hex');
      operation=clock()+'.'+randomUUID();
      request=new Request(request.url,{method:'POST',headers:request.headers,body:JSON.stringify(payload),signal:request.signal});
    }
    const key=actor+'/'+call.args.workspace_id;
    if(operation!==null){
      const create=call.name==='open_workspace';
      if(!journal||!operation||!core()||create&&!(probeName(payload)==='checkout'||plugin&&call.args.mode==='worktree'&&call.args.device_id))return deny();
      const stored=create?null:journal.lookup(key);
      const destination=create?call.args.device_id:stored?.node;
      if(!destination)return deny();
      const ws=socketFor(destination),info=ws?.deserializeAttachment();
      if(!ws||!validMessageId(info?.tpnSession)||!info.desktop)return offline();
      sessions.set(ws,info.tpnSession);
      if(stored){
        if(stored.digest!==grantFor(ws))return deny();
        if(!bindings.has(key)&&bindings.size>=512)return unavailable();
        // A second request may arrive during the final grant check. Preserve
        // the binding identity only for the same live destination and grant.
        let binding=bindings.get(key);
        if(!binding||binding.socket!==ws||binding.node!==stored.node||binding.digest!==stored.digest){
          binding={...stored,socket:ws};
          bindings.set(key,binding);
        }
        if(grouped)return dispatchReads(request,payload,actor,operation,call,binding,info,beforeRelease);
      }
      return dispatch(request,actor,operation,!!plugin);
    }
    const regularRead=call.name==='read'&&!call.args.path.startsWith('~/');
    if(!opening&&!probeName(payload)&&!regularRead)return normal();
    const route=core();
    const node=opening?call.args.device_id:bindings.get(key)?.node??findBinding?.(key)??route?.nodeId;
    const socket=node&&socketFor(node),attachment=socket?.deserializeAttachment();
    if(attachment&&validMessageId(attachment.tpnSession)){
      sessions.set(socket,attachment.tpnSession);
      const b=attachment.probeBinding;
      if(b&&!bindings.has(b.key)&&bindings.size<512)bindings.set(b.key,{node,socket,digest:b.digest});
    }
    if(opening&&route&&route.nodeId!==node&&probeName(payload)==='checkout'&&sessions.has(socket)){
      return dispatch(request,actor);
    }
    if(!opening&&bindings.has(key)&&(probeName(payload)||attachment?.desktop&&regularRead))return dispatch(request,actor);
    if(!opening&&!probeName(payload))return normal();
    const joined=sessions.has(socket)&&core()?.nodeId===node;
    const digest=joined?grantFor(socket):null;
    const last=attachment?.probeBinding;
    const miss=!last?'standard_session_empty':last.key.startsWith(actor+'/')?'standard_other_workspace':'standard_other_grant';
    const response=await normal();
    try{
      if(!response.ok)return response;
      const result=parseMcpResponseBody(response.headers.get('content-type'),await response.clone().text());
      const sc=result?.result?.structuredContent;
      if(!sc||result.id!==payload.id||result.result.isError)return response;
      sc.tpn_route=!joined?'standard_no_session':!opening?miss:'standard_open';
      const wid=sc.workspace_id;
      if(opening&&digest&&current(node,socket,digest)&&typeof wid==='string'&&wid&&wid.length<=256&&bindings.size<512){
        const bindingKey=actor+'/'+wid;
        bindings.set(bindingKey,{node,socket,digest});
        socket.serializeAttachment?.({...socket.deserializeAttachment(),probeBinding:{key:bindingKey,digest}});
        sc.tpn_route='standard_bound';
      }
      return Response.json(result,{headers:{'cache-control':'no-store'}});
    }catch{return response;}
  }
  return {dispatch,receive,close,probe};
}
