import test from 'node:test';
import assert from 'node:assert/strict';
import {macExecutionPath} from '../clients/macos/runtime/managed-backend.mjs';

test('Mac execution PATH matches the legacy development toolchain order',()=>{
  assert.equal(macExecutionPath('/Users/example'),'/Users/example/.local/share/fnm/aliases/default/bin:/Users/example/.local/npm-global/bin:/Users/example/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin');
  assert.throws(()=>macExecutionPath('relative'),/BACKEND_EXECUTION_HOME_INVALID/);
  assert.throws(()=>macExecutionPath('/Users/example:/tmp'),/BACKEND_EXECUTION_HOME_INVALID/);
});
