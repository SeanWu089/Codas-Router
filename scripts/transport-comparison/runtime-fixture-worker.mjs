// Workerd integration fixture. NEVER deploy this module: the OAuth binding
// deliberately recognizes one synthetic token and no actual owner identity.
import worker,{CodasDceJournal} from '../../deploy/cloudflare-dce/worker.js';
export {CodasDceJournal};
export class FixtureOAuth {
  constructor(ctx,env){this.env=env;}
  fetch(req){const ok=new URL(req.url).pathname==='/oauth/token-status'&&req.headers.get('authorization')==='Bearer '+this.env.FIXTURE_PUBLIC_TOKEN;return Response.json({active:ok,...(ok&&this.env.FIXTURE_TOKEN_STATUS?JSON.parse(this.env.FIXTURE_TOKEN_STATUS):{})},{status:ok?200:401});}
}
export default worker;
