import {createHash} from 'node:crypto';

const hash=value=>createHash('sha256').update(value).digest('hex');
const lifetime=24*3600000;
export const operationPattern=/^[0-9]{13}\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// The single authoritative journal reserves before send. Never store payloads,
// output, directory names, bearer tokens or terminal input. No automatic retry.
export function tpnJournal(storage,clock=Date.now){
  const sql=(...args)=>storage.sql.exec(...args);
  sql('CREATE TABLE IF NOT EXISTS tpn_operations (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, expires INTEGER NOT NULL, state TEXT NOT NULL)');
  sql('CREATE TABLE IF NOT EXISTS tpn_workspaces (id TEXT PRIMARY KEY, node TEXT NOT NULL, digest TEXT NOT NULL, expires INTEGER NOT NULL)');
  sql('CREATE INDEX IF NOT EXISTS tpn_expiry ON tpn_operations(expires)');
  return {
    bind(key,node,digest){
      const id=hash(key),now=clock();
      sql('DELETE FROM tpn_workspaces WHERE expires<=?',now);
      const row=[...sql('SELECT node FROM tpn_workspaces WHERE id=?',id)][0];
      if(row&&row.node!==node)return false;
      if(!row&&[...sql('SELECT count(*) AS n FROM tpn_workspaces')][0].n>=512)return false;
      sql('INSERT OR REPLACE INTO tpn_workspaces VALUES(?,?,?,?)',id,node,digest,now+lifetime);
      return true;
    },
    lookup(key){
      return [...sql('SELECT node,digest FROM tpn_workspaces WHERE id=? AND expires>?',hash(key),clock())][0];
    },
    async reserve(actor,operation,node,digest,params,rpcKey=null){
      const now=clock(),issued=Number(operation.split('.')[0]);
      if(!operationPattern.test(operation)||issued>now+30000||issued<now-120000)return {error:'invalid_operation'};
      // Stable UUID request IDs can survive a connector retransmission.
      const id=hash(actor+'/'+(rpcKey?'rpc/'+rpcKey:operation)),fp=hash(JSON.stringify([node,digest,params]));
      const row=[...sql('SELECT fingerprint,state FROM tpn_operations WHERE id=?',id)][0];
      if(row)return {error:row.fingerprint===fp?'operation_'+row.state:'operation_conflict'};
      sql('DELETE FROM tpn_operations WHERE expires<=?',now);
      if([...sql('SELECT count(*) AS n FROM tpn_operations')][0].n>=20000)return {error:'operation_capacity'};
      sql("INSERT INTO tpn_operations VALUES(?,?,?,'reserved')",id,fp,now+lifetime);
      await storage.sync();
      return {finish:state=>sql('UPDATE tpn_operations SET state=? WHERE id=?',state,id)};
    }
  };
}
