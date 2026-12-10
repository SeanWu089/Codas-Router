// Independent issuer namespace store. Cloudflare Durable Object supplies the
// synchronous SQL transaction; tests exercise the same adapter on SQLite.
const namespaces=new Set(['refresh','clients','codes','access','consent']);
export function createDceOAuthSqlStore(storage){
  if(typeof storage?.transactionSync!=='function'||typeof storage?.sql?.exec!=='function')throw Error('Durable SQLite transaction adapter required');
  storage.sql.exec('CREATE TABLE IF NOT EXISTS oauth_state (namespace TEXT PRIMARY KEY, value TEXT NOT NULL)');
  return namespace=>{
    if(!namespaces.has(namespace))throw Error('Invalid OAuth namespace');
    return {transact:async change=>storage.transactionSync(()=>{
      const row=[...storage.sql.exec('SELECT value FROM oauth_state WHERE namespace=?',namespace)][0];
      const state=row?JSON.parse(row.value):{version:1,records:{}};
      if(state.version!==1||!state.records||typeof state.records!=='object'||Array.isArray(state.records))throw Error('Invalid OAuth state');
      const before=JSON.stringify(state),result=change(state);
      if(result&&typeof result.then==='function')throw Error('Synchronous OAuth transaction required');
      const value=JSON.stringify(state);if(Buffer.byteLength(value)>1500000)throw Error('OAuth state capacity reached');
      if(value!==before)storage.sql.exec('INSERT INTO oauth_state(namespace,value) VALUES(?,?) ON CONFLICT(namespace) DO UPDATE SET value=excluded.value',namespace,value);
      return result;
    })};
  };
}
