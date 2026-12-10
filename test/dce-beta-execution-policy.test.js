import test from 'node:test';
import assert from 'node:assert/strict';
import {createBetaExecutionPolicy} from '../scripts/dce-mcp-probe/beta-execution-policy.mjs';
test('physical Beta read-only scope is exact and stops with consent',()=>{
  let active=true;const root='/Fixture/codas-test',nodeId='fixture-node';
  const permits=createBetaExecutionPolicy({root,nodeId,active:()=>active});
  const call=(name,args)=>({jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}});
  assert.equal(permits(call('codas_dce_status',{})),true);
  assert.equal(permits(call('codas_dce_status',{extra:true})),false);
  for(const request of [{jsonrpc:'2.0',method:'initialize'},call('codassol_list_devices',{}),call('open_workspace',{path:root,mode:'checkout',device_id:nodeId}),call('read',{workspace_id:'ws_fixture',path:'marker.txt'})])assert.equal(permits(request),true);
  for(const request of [call('open_workspace',{path:'/Fixture'}),call('open_workspace',{path:root,mode:'worktree'}),call('open_workspace',{path:root,device_id:'other'}),call('open_workspace',{path:root,extra:true}),call('read',{workspace_id:'ws_fixture',path:'../secret'}),call('read',{workspace_id:'ws_fixture',path:'/Fixture/secret'}),call('read',{workspace_id:'ws_fixture',path:'marker.txt',extra:1}),call('read',{path:'marker.txt'}),call('apply_patch',{}),call('exec_command',{}),call('write_stdin',{}),[call('read',{workspace_id:'ws_fixture',path:'marker.txt'})]])assert.equal(permits(request),false);
  active=false;assert.equal(permits(call('read',{workspace_id:'ws_fixture',path:'marker.txt'})),false);
});
