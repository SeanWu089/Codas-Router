import test from 'node:test';
import assert from 'node:assert/strict';
import {codasEnv} from '../src/codas-env.js';
import {loadConfig} from '../src/config.js';

test('new and legacy environment names resolve the same settings',()=>{
 const fields={LISTEN_HOST:'127.0.0.1',LISTEN_PORT:'17677',BACKEND_HOST:'127.0.0.1',BACKEND_PORT:'7677',BACKEND_TIMEOUT_MS:'10000',STATE_DIR:'/fixture/state',LOCAL_DEVICE_ID:'fixture',LOCAL_DEVICE_LABEL:'Fixture',LOCAL_ROOTS:'/fixture/a|/fixture/b',PEERS_FILE:'/fixture/peers.json',ALLOW_INSECURE_PEERS:'0',PEER_PROBE_INTERVAL_MS:'20000'};
 const env=prefix=>Object.fromEntries(Object.entries(fields).map(([k,v])=>[prefix+k,v]));
 const options={platform:'linux'};
 assert.deepEqual(loadConfig(env('CODAS_'),options),loadConfig(env('CODASSOL_'),options));
 assert.deepEqual(loadConfig({...env('CODAS_'),...env('CODASSOL_')},options),loadConfig(env('CODAS_'),options));
});
test('disagreeing paths, ports or identities fail closed without printing values',()=>{
 for(const suffix of ['STATE_DIR','LOCAL_DEVICE_ID','LISTEN_PORT','LOCAL_ROOTS']){
  assert.throws(()=>loadConfig({[`CODAS_${suffix}`]:'new-secret-value',[`CODASSOL_${suffix}`]:'old-secret-value'},{platform:'linux'}),e=>e.message===`Conflicting Codas environment settings: CODAS_${suffix}`);
 }
 assert.equal(codasEnv({},'STATE_DIR'),undefined);
 assert.equal(codasEnv({CODASSOL_STATE_DIR:'/old'},'STATE_DIR'),'/old');
});
