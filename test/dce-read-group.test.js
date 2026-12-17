import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {parseWorkspaceLiteCall, DCE_WORKSPACE_PROFILE} from '../src/dce-workspace-tools.js';
import {dceDiscoveryResponse,prepareModernMcp} from '../src/dce-mcp-discovery.js';
import {tpnTarget} from '../src/tpn-target.js';
import {tpnBroker} from '../src/tpn-broker.js';
import {WSS_MAX_RESPONSE_BODY} from '../src/dce-wss-protocol.js';

const files={path:'a.txt',offset:2,limit:3,additional_files:[{path:'b.txt',limit:2},{path:'lib/c.txt'}]};
const read=(args={},id=randomUUID())=>({jsonrpc:'2.0',id,method:'tools/call',params:{
  name:'read',arguments:{workspace_id:'tpn_fixture',...files,...args}
}});
const group={multipleReads:true};
test('only the connector advertises optional text grouping in both catalogs',async()=>{
  const legacy={jsonrpc:'2.0',id:1,method:'tools/list',params:{}};
  const modern={...legacy,params:{_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{}}}};
  const h=new Headers({'mcp-protocol-version':'2026-07-28','mcp-method':'tools/list'});
  for(const options of [undefined,group]){
    const a=await dceDiscoveryResponse(legacy,DCE_WORKSPACE_PROFILE,options).json();
    const b=await prepareModernMcp(modern,h,DCE_WORKSPACE_PROFILE,true,options).response.json();
    for(const {result:{tools}} of [a,b]){
      assert.equal(tools.length,8);
      const tool=tools.find(t=>t.name==='read');
      assert.equal(tool.annotations.readOnlyHint,true);
      assert.deepEqual(tool.inputSchema.required,['workspace_id','path']);
      assert.equal(tool.inputSchema.properties.additional_files?.maxItems,options?3:undefined);
      assert.equal(tools.find(t=>t.name==='exec_command').annotations.readOnlyHint,false);
      assert.ok(tools.filter(t=>t.name!=='read').every(t=>!t.inputSchema.properties.additional_files));
    }
  }
});
test('validate all relative text reads before dispatch without extending the local tool surface',()=>{
  assert.equal(parseWorkspaceLiteCall(read()),null);
  assert.equal(parseWorkspaceLiteCall(read(),group)?.name,'read');
  for(const bad of [[],null,[false],[{path:1}],[{}],Array(4).fill({path:'x'}),[{path:'b',workspace_id:'other'}],
    [{path:'x',limit:0}],[{path:'x',offset:0}],[{path:'x',limit:100001}],[{path:'x',cmd:'no'}],[{path:'x',additional_files:[]}]]){
    assert.equal(parseWorkspaceLiteCall(read({additional_files:bad}),group),null);
  }
  for(const path of ['','../a','/a','C:x','x/../a','~/.file','a\\..\\b','\\\\server\\a','a\0b','a\nb']){
    assert.equal(parseWorkspaceLiteCall(read({path}),group),null);
    assert.equal(parseWorkspaceLiteCall(read({additional_files:[{path}]}),group),null);
  }
  const fake=read();fake.params.name='exec_command';
  assert.equal(parseWorkspaceLiteCall(fake,group),null);
  assert.equal(parseWorkspaceLiteCall(read({cmd:'no'}),group),null);
});
function fixture({capable=true,override,access,finish,step,alter,beforeRelease}={}){
  let now=1800000000000,epoch=7,live=true,digest='f'.repeat(64),bound=true;
  const clock=()=>now;
  const executed=[],admitted=[],reservations=[],sent=[],pressures=[],receipts=[];
  const target=tpnTarget({node:'test',desktop:true,live:()=>live,clock,multipleReads:capable,
    authorize:async p=>{
      const a=p.params.arguments;
      assert.equal(a.workspace_id,'fixture');
      assert.equal(a.additional_files,undefined);
      admitted.push(a.path);now+=2;
      return access?access(a,admitted.length):true;
    },
    prepare:async rpc=>{
      now+=3;
      return async()=>{
        const a=rpc.params.arguments;
        executed.push(a);
        step?.(controls,a);
        now+=4;
        return {jsonrpc:'2.0',id:rpc.id,result:override?.(a)??{
          content:[{type:'text',text:'value '+a.path}],structuredContent:{result:'value '+a.path}}};
      };
    },
    observe:async()=>{now++;}
  });
  let attachment={nodeId:'test'};
  const socket={deserializeAttachment:()=>attachment,serializeAttachment:value=>{attachment=value;},
    send:raw=>{
      const m=JSON.parse(raw);
      sent.push(m);
      assert.equal(raw.includes('Bearer '),false);
      assert.equal(m.payload.params.arguments.workspace_id,'fixture');
      if(!capable)assert.equal(m.payload.params.arguments.additional_files,undefined);
      pressures.push(target.receive(m).then(r=>{
        finish?.(controls,sent.length);
        const message=JSON.parse(r);
        alter?.(message);
        broker.receive(socket,message);
      }).catch(e=>{broker.close(socket);throw e;}));
    }};
  const journal={lookup:()=>bound?{node:'test',digest:'f'.repeat(64)}:null,
    reserve:async(...args)=>{reservations.push(args);now+=5;return {finish:state=>receipts.push(state)};}};
  const broker=tpnBroker({socketFor:()=>socket,grantFor:()=>digest,core:()=>({nodeId:'core',epoch}),clock,journal});
  broker.receive(socket,JSON.parse(target.join));
  const controls={disconnect:()=>{live=false;},revoke:()=>{digest=null;},unbind:()=>{bound=false;},handoff:()=>{epoch++;},advance:n=>{now+=n;},replaceSession:()=>{attachment={...attachment,tpnSession:randomUUID()};}};
  async function invoke(rpc=read(),extra={},signal){
    const req=new Request('https://example.test',{method:'POST',headers:{
      authorization:'Bearer synthetic','x-tpn-affinity':'a'.repeat(64),...extra},signal,body:JSON.stringify(rpc)});
    const response=await broker.probe(req,()=>assert.fail('unexpected relay'),true,beforeRelease);
    await Promise.all(pressures);
    return {status:response.status,data:await response.json()};
  }
  return {invoke,sent,executed,admitted,reservations,receipts,controls};
}
for(const capable of [true,false]){
  test('three ordered reads on one bound device, grouped receiver '+capable,async()=>{
    const f=fixture({capable}),request=read();
    const {data,status}=await f.invoke(request);
    assert.equal(status,200);
    assert.equal(data.id,request.id);
    assert.equal(f.sent.length,capable?1:3);
    assert.equal(f.receipts.length,f.sent.length);
    assert.ok(f.receipts.every(s=>s==='completed'));
    assert.equal(f.reservations[0][5],request.id);
    assert.deepEqual(f.reservations[0][4].args.additional_files,files.additional_files);
    assert.equal(new Set(f.sent.map(m=>m.id)).size,f.sent.length);
    assert.deepEqual(f.executed,[{path:'a.txt',offset:2,limit:3},...files.additional_files].map(a=>({workspace_id:'fixture',...a})));
    assert.ok(f.admitted.length>=6);
    for(const a of f.executed)assert.ok(f.admitted.filter(s=>s===a.path).length>=2);
    const sc=data.result.structuredContent;
    assert.deepEqual(sc.files.map(i=>i.status),['ok','ok','ok']);
    assert.equal(sc.tpn_route,'direct');
    assert.equal(sc.tpn_read_mode,capable?'single_frame':'sequential');
    assert.equal(sc.tpn_reserve_ms,capable?5:15);
    assert.deepEqual(sc.tpn_target_ms,{admit:12,prepare:9,backend:12,observe:3,total:36});
    assert.match(sc.result,/value a\.txt[\s\S]*value b\.txt[\s\S]*value lib\/c\.txt/);
    assert.equal(data.result.content[0].text,sc.result);
  });
  test('group rejects denied access, closed transport and lost grant without replay '+capable,async()=>{
    for(const options of [{access:a=>a.path!=='b.txt'},{step:c=>c.disconnect()},
      {step:c=>c.revoke()},{step:c=>c.unbind()},{step:c=>c.handoff()}]){
      const f=fixture({capable,...options});
      const {data,status}=await f.invoke();
      assert.ok(status>=400);
      assert.equal(data.result,undefined);
      assert.ok(f.executed.length<=((options.step&&capable)?3:1));
      assert.equal(new Set(f.executed.map(a=>a.path)).size,f.executed.length);
    }
  });
  test('reports file-level errors, unsupported media and output budget without echoing backend errors '+capable,async()=>{
    const f=fixture({capable,override:a=>a.path==='b.txt'?{isError:true,content:[{type:'text',text:'private native details'}]}:
      a.path==='lib/c.txt'?{content:[{type:'image',data:'do not copy'}]}:undefined});
    const {data,status}=await f.invoke();
    assert.equal(status,200);
    assert.deepEqual(data.result.structuredContent.files.map(v=>v.status),['ok','read_failed','non_text']);
    assert.doesNotMatch(JSON.stringify(data),/private native details|do not copy/);
    const large=fixture({capable,override:()=>({content:[{type:'text',text:'文'.repeat(35000)}]})});
    const out=await large.invoke();
    assert.equal(out.status,200);
    assert.ok(Buffer.byteLength(JSON.stringify(out.data))<WSS_MAX_RESPONSE_BODY);
    assert.equal(out.data.result.structuredContent.files[0].status,'output_limit');
    assert.equal(large.executed.length,1);
  });
}
test('invalid groups, plain handles and desktop operation headers cannot trigger any dispatch',async()=>{
  const f=fixture();
  for(const [payload,h] of [[read({path:'../file'}),{}],[read({workspace_id:'fixture'}),{}],
    [read(),{'x-codas-operation':Date.now()+'.'+randomUUID()}]]){
    const {status}=await f.invoke(payload,h);assert.ok(status>=400);
  }
  assert.equal(f.sent.length,0);
});
test('a replaced desktop session or canceled request stops compatibility dispatch',async()=>{
  for(const kind of ['replace','abort','timeout']){
    const ac=new AbortController();
    const f=fixture({capable:false,step:c=>{if(kind==='replace')c.replaceSession();else if(kind==='abort')ac.abort();else c.advance(26000);}});
    assert.ok((await f.invoke(read(),{},ac.signal)).status>=400);
    assert.equal(f.executed.length,1);
  }
});
test('grant must still be active before releasing either type of collected response',async()=>{
  for(const capable of [false,true]){
    let rechecked=0;
    const f=fixture({capable,beforeRelease:async()=>{rechecked++;return Response.json({error:'invalid_token'},{status:401});}});
    const {data,status}=await f.invoke();
    assert.equal(status,401);
    assert.deepEqual(data,{error:'invalid_token'});
    assert.equal(rechecked,1);
    assert.equal(f.receipts.at(-1),'denied');
    assert.equal(f.executed.length,3);
  }
});
test('never reinterpret an invalid grouped response as a reason to resend individual reads',async()=>{
  for(const alter of [
    m=>{m.reply.result.structuredContent.files[1].path='unexpected';},
    m=>{m.reply.result.structuredContent.files.pop();},
    m=>{m.reply.result.content[0].text='unconfirmed';},
    m=>{m.reply.result.structuredContent.files[0].status='unknown';}
  ]){
    const f=fixture({alter});
    const out=await f.invoke();
    assert.equal(out.status,502);
    assert.equal(f.sent.length,1);
    assert.deepEqual(f.receipts,['uncertain']);
  }
});
test('a slow first read cannot start a second file past the two-second admission deadline',async()=>{
  const f=fixture({step:c=>c.advance(2001)});
  const out=await f.invoke();
  assert.equal(out.status,403);
  assert.equal(f.executed.length,1);
  assert.equal(out.data.result,undefined);
});
test('another request with the identical live binding cannot cancel a completed read during its final check',async()=>{
  for(const capable of [true,false]){
    let started,finish;
    const checking=new Promise(resolve=>{started=resolve;});
    const release=new Promise(resolve=>{finish=resolve;});
    const f=fixture({capable,beforeRelease:async()=>{started();await release;}});
    const first=f.invoke();
    await checking;
    try{
      const single=read();
      delete single.params.arguments.additional_files;
      assert.equal((await f.invoke(single)).status,200);
    }finally{finish();}
    assert.equal((await first).status,200);
    assert.equal(f.executed.length,4);
  }
});
test('device timing is optional, numeric and bounded',async()=>{
  for(const alter of [m=>{delete m.timing;},m=>{m.timing.backend='untrusted';},m=>{m.timing.admit=60000;}]){
    const f=fixture({alter});
    const {data,status}=await f.invoke();
    assert.equal(status,200);
    assert.equal(data.result.structuredContent.tpn_target_ms,undefined);
  }
  const f=fixture({alter:m=>{m.timing.extra='private';}});
  assert.doesNotMatch(JSON.stringify((await f.invoke()).data),/private/);
});
