import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {resolveTpnGrant} from '../src/tpn-grant.js';
import {tpnBroker} from '../src/tpn-broker.js';
import {workspaceLiteTools} from '../src/dce-workspace-tools.js';

test('signed scope needs independent, live pin and cannot replace a V2 decision',()=>{
  const digest='1'.repeat(64),signed={nodeId:'member',signedDigest:digest};
  const pins=JSON.stringify({member:{digest,expiresAt:101}});
  const resolve=(attachment,current=()=>null,config=pins,now=100)=>resolveTpnGrant(attachment,current,config,()=>now);
  assert.equal(resolve(signed),digest);
  assert.equal(resolve({...signed,nodeId:'other'}),null);
  assert.equal(resolve({...signed,signedDigest:'2'.repeat(64)}),null);
  assert.equal(resolve(signed,()=>null,pins,101),null);
  assert.equal(resolve(signed,()=>null,'{}'),null);
  assert.equal(resolve(signed,()=>null,'invalid'),null);
  assert.equal(resolve(signed,()=>{throw Error('unavailable');}),null);
  assert.equal(resolve(signed,()=>({sequence:1,digest})),null);
  assert.equal(resolve({nodeId:'member'},()=>({sequence:1,digest})),digest);
  assert.equal(resolve({nodeId:'member'}),null);
});

test('no connector workspace tool is relayed on missing session, handle or affinity',async()=>{
  const socket={deserializeAttachment:()=>({nodeId:'desktop'})};
  const broker=tpnBroker({socketFor:()=>socket,core:()=>({nodeId:'phone'}),journal:{lookup:()=>null}});
  const args={
    open_workspace:{device_id:'desktop',path:'/fixture'},read:{path:'README.md'},
    exec_command:{cmd:'fixture'},apply_patch:{patch:'fixture'},write_stdin:{session_id:1,chars:''},show_changes:{}
  };
  for(const {name} of workspaceLiteTools()){
    for(const affinity of ['', 'a'.repeat(64)]){
      const input=name==='open_workspace'?args[name]:{workspace_id:'legacy',...args[name]};
      const request=new Request('https://example.test',{method:'POST',
        headers:{authorization:'Bearer fixture','x-tpn-affinity':affinity},
        body:JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:input}})});
      const response=await broker.probe(request,()=>assert.fail('unexpected Core relay'),true);
      assert.equal(response.status,affinity&&name==='open_workspace'?503:403);
    }
  }
});

test('connector reports reservation inside total time and keeps local workspace guidance intact',async()=>{
  let now=1800000000000,seq=0;
  const session=randomUUID();
  let instruction,text,output;
  const socket={deserializeAttachment:()=>({nodeId:'A',tpnSession:session,desktop:true}),send(raw){
    const {id,payload}=JSON.parse(raw);
    now+=37;
    const sc={workspace_id:'work-'+seq,instruction};
    broker.receive(socket,{type:'tpn-result',id,session,
      reply:{id:payload.id,jsonrpc:'2.0',result:{
        content:text===undefined?[]:[{type:'text',text:text.replace('{id}',sc.workspace_id)}],
        structuredContent:sc}}});
  }};
  const journal={bind:()=>true,async reserve(){
    now+=11;
    return {finish:state=>assert.equal(state,'completed')};
  }};
  const broker=tpnBroker({clock:()=>now,socketFor:()=>socket,core:()=>({nodeId:'A',epoch:1}),
    grantFor:()=> 'scope',journal});
  async function open(prior,plain){
    instruction=prior;text=plain;
    const request=new Request('https://fixture.test',{method:'POST',
      headers:{authorization:'Bearer fixture','x-tpn-affinity':'a'.repeat(64)},
      body:JSON.stringify({jsonrpc:'2.0',id:++seq,method:'tools/call',
        params:{name:'open_workspace',arguments:{device_id:'A',path:'/fixture'}}})});
    const result=await broker.probe(request,()=>assert.fail('unexpected Core relay'),true);
    assert.equal(result.status,200);
    const reply=(await result.json()).result;
    const sc=reply.structuredContent;
    output=reply.content[0]?.text;
    assert.equal(sc.workspace_id,'tpn_work-'+seq);
    assert.equal(sc.tpn_wss_ms,48);
    assert.equal(sc.tpn_reserve_ms,11);
    return sc.instruction;
  }
  const guidance=await open();
  assert.match(guidance,/independent read-only checks/);
  assert.match(guidance,/Prefer read for one file/);
  assert.equal(await open(guidance),guidance);
  assert.equal(await open('Keep local guidance.'),'Keep local guidance.\n'+guidance);
  assert.deepEqual(await open({native:true}),{native:true});
  const large='a'.repeat(255*1024);
  assert.equal(await open(large),large);
  for(const title of ['Opened workspace','Workspace already open as','Opened isolated worktree workspace']){
    await open('Keep local guidance.',title+' {id}.\nKeep local guidance.');
    assert.equal(output,title+' tpn_work-'+seq+'.\nKeep local guidance.\n'+guidance);
  }
  await open(guidance,'Opened workspace {id}.\n'+guidance);
  assert.equal(output,'Opened workspace tpn_work-'+seq+'.\n'+guidance);
  await open(large,'Opened workspace {id}.');
  assert.equal(output,'Opened workspace tpn_work-'+seq+'.');
  await open('Local','{"workspace_id":"{id}","instruction":"Local"}');
  assert.deepEqual(JSON.parse(output),{workspace_id:'tpn_work-'+seq,instruction:'Local'});
  await open('Local','Some other output');
  assert.equal(output,'Some other output');
});
