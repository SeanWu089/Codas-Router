import test from 'node:test';
import assert from 'node:assert/strict';
import {dceDiscoveryResponse} from '../src/dce-mcp-discovery.js';
import {DCE_WORKSPACE_PROFILE} from '../src/dce-workspace-tools.js';
for(const profile of [undefined,'unknown',DCE_WORKSPACE_PROFILE]){
 test('Mac discovery '+String(profile),async()=>{
 const response=dceDiscoveryResponse({jsonrpc:'2.0',id:1,method:'tools/list'},profile);
 const {result}=await response.json();
 const expected=['codas_dce_status','codassol_list_devices','open_workspace','read'];
 if(profile===DCE_WORKSPACE_PROFILE)expected.push('apply_patch','exec_command','write_stdin','show_changes');
 assert.deepEqual(result.tools.map(t=>t.name).sort(),expected.sort());
 });
}
