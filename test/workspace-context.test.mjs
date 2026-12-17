import test from 'node:test';
import assert from 'node:assert/strict';
import {installContextPolicy} from '../clients/shared/runtime/workspace-context.mjs';
class Registry{
  async findAvailableAgentsFiles(root,loaded){if(loaded instanceof Error)throw loaded;return loaded;}
}
installContextPolicy(Registry,'/fixture');
const registry=new Registry();
test('broad roots avoid recursive context discovery, projects keep it',async()=>{
  for(const root of ['/fixture/Desktop'])
    assert.deepEqual(await registry.findAvailableAgentsFiles(root,Error('unexpected traversal')),[]);
  const expected=[{path:'sub/AGENTS.md'}];
  assert.equal(await registry.findAvailableAgentsFiles('/fixture/Desktop/project',expected),expected);
});
test('only transient enumeration errors degrade optional context',async()=>{
  const scan=e=>registry.findAvailableAgentsFiles('/fixture/project',Object.assign(Error('fixture'),e));
  assert.deepEqual(await scan({syscall:'readdir',errno:-11}),[]);
  await assert.rejects(scan({syscall:'open',errno:-11}));
  await assert.rejects(scan({syscall:'readdir',code:'EACCES'}));
});
