// Workerd integration fixture. NEVER deploy this module: the OAuth binding
// deliberately recognizes one synthetic token and no actual owner identity.
import worker,{CodasDceJournal} from '../../deploy/cloudflare-dce/worker.js';
export {CodasDceJournal};
export class FixtureOAuth {
  constructor(ctx,env){this.env=env;}
  fetch(req){const route=new URL(req.url).pathname;const ok=['/internal/tpn-status','/oauth/token-status'].includes(route)&&req.headers.get('authorization')==='Bearer '+this.env.FIXTURE_PUBLIC_TOKEN;return Response.json({active:ok,connectorClient:ok&&this.env.DCE_TPN_CONNECTOR==="plugin-v1",desktopClient:ok&&this.env.DCE_TPN_CLIENT==="desktop-v1"&&!this.env.DCE_TPN_CONNECTOR,affinity:ok&&route==='/internal/tpn-status'?'a'.repeat(64):undefined,...(ok&&this.env.FIXTURE_TOKEN_STATUS?JSON.parse(this.env.FIXTURE_TOKEN_STATUS):{})},{status:ok?200:401});}
}
export default worker;
