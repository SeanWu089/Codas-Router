import {DCE_RECENT_TASK_LIMIT,DCE_TASK_RETENTION_MS} from './dce-task-identity.js';
// Durable Object SQLite adapter. Only immutable task metadata and optional
// target-encrypted payloads are persisted. Caller owns the transaction.
export function createDceTaskSqlStore(storage){
  const sql=storage.sql;
  for(const table of ['task_submissions','task_starts','task_payloads'])sql.exec(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  sql.exec('CREATE TABLE IF NOT EXISTS task_retirement (id INTEGER PRIMARY KEY CHECK(id=1), cutoff INTEGER NOT NULL)');
  const get=(table,id)=>{const r=[...sql.exec(`SELECT value FROM ${table} WHERE id=?`,id)][0];return r?JSON.parse(r.value):null;};
  const put=(table,id,value)=>sql.exec(`INSERT INTO ${table}(id,value) VALUES (?,?)`,id,JSON.stringify(value));
  function retire(now){
    const prior=[...sql.exec('SELECT cutoff FROM task_retirement WHERE id=1')][0]?.cutoff??-1;
    const cutoff=Math.floor((now-DCE_TASK_RETENTION_MS)/60000)*60000;
    if(cutoff<=prior||cutoff<0)return prior;
    const h=cutoff.toString(16).padStart(12,'0'),upper=h.slice(0,8)+'-'+h.slice(8)+'-7fff-bfff-ffffffffffff';
    // Only new time-bounded tasks are eligible. The monotonic durable cutoff
    // and maximum ID lifetime prevent re-admission even after clock rollback.
    const where="substr(id,15,1)='7' AND id<=?";
    for(const table of ['task_starts','task_payloads'])sql.exec(`DELETE FROM ${table} WHERE id IN (SELECT id FROM task_submissions WHERE ${where})`,upper);
    sql.exec(`DELETE FROM task_submissions WHERE ${where}`,upper);
    sql.exec('INSERT INTO task_retirement(id,cutoff) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET cutoff=excluded.cutoff',cutoff);
    return cutoff;
  }
  return Object.freeze({retire,capacity:DCE_RECENT_TASK_LIMIT,get:id=>get('task_submissions',id),getStart:id=>get('task_starts',id),getPayload:id=>get('task_payloads',id),insert:(id,v)=>put('task_submissions',id,v),insertStart:(id,v)=>put('task_starts',id,v),insertPayload:(id,v)=>put('task_payloads',id,v),count:()=>[...sql.exec('SELECT count(*) AS n FROM task_submissions')][0].n,list:()=>[...sql.exec('SELECT value FROM task_submissions ORDER BY id LIMIT 2048')].map(r=>JSON.parse(r.value))});
}
