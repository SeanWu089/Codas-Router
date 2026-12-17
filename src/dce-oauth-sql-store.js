// Independent issuer namespace store. Cloudflare Durable Object supplies the
// synchronous SQL transaction; tests exercise the same adapter on SQLite.
const namespaces=new Set(['refresh','clients','codes','access','consent']);
function parseState(value) {
  const state = JSON.parse(value);
  if (state?.version !== 1 || !state.records || typeof state.records !== 'object' ||
      Array.isArray(state.records)) throw Error('Invalid OAuth state');
  return state;
}
export function createDceOAuthSqlStore(storage){
  if(typeof storage?.transactionSync!=='function'||typeof storage?.sql?.exec!=='function')throw Error('Durable SQLite transaction adapter required');
  storage.sql.exec('CREATE TABLE IF NOT EXISTS oauth_state (namespace TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const authority=namespace=>{
    if(!namespaces.has(namespace))throw Error('Invalid OAuth namespace');
    return {transact:async change=>storage.transactionSync(()=>{
      const row=[...storage.sql.exec('SELECT value FROM oauth_state WHERE namespace=?',namespace)][0];
      const state=row?parseState(row.value):{version:1,records:{}};
      const before=JSON.stringify(state),result=change(state);
      if(result&&typeof result.then==='function')throw Error('Synchronous OAuth transaction required');
      const value=JSON.stringify(state);if(Buffer.byteLength(value)>1500000)throw Error('OAuth state capacity reached');
      if(value!==before)storage.sql.exec('INSERT INTO oauth_state(namespace,value) VALUES(?,?) ON CONFLICT(namespace) DO UPDATE SET value=excluded.value',namespace,value);
      return result;
    })};
  };
  // Read only after signature verification. A single SELECT sees one SQLite
  // snapshot. Never reuse the result for another request or grant.
  authority.readStatus = () => {
    const byName = new Map();
    for (const row of storage.sql.exec(
      "SELECT namespace, value FROM oauth_state WHERE namespace IN ('access','refresh','clients')"
    )) {
      if (Buffer.byteLength(row.value) > 1500000) throw Error('OAuth state capacity reached');
      byName.set(row.namespace, parseState(row.value).records);
    }
    return byName;
  };
  return authority;
}
