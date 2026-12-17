// Synthetic OAuth only. Never deploy.
import {CodasDceJournal as Journal} from './runtime-fixture-worker.mjs';
export {default,FixtureOAuth} from './runtime-fixture-worker.mjs';
import {tpnBroker} from '../../src/tpn-broker.js';
import {parseWorkspaceLiteCall} from '../../src/dce-workspace-tools.js';
import {parseWssMessage} from '../../src/dce-wss-protocol.js';
export class CodasDceJournal extends Journal {
  constructor(ctx,env){
    super(ctx,env);
    this.direct=tpnBroker({socketFor:id=>this.memberSocket(id),core:()=>this.coreRoute(),
      grantFor:ws=>this.ownerTransport().dispatchMember(ws.deserializeAttachment(),'owner-current',{})?.digest});
  }
  async fetch(req){
    if(new URL(req.url).pathname==='/wss-dispatch'&&parseWorkspaceLiteCall(await req.clone().json()))
      return this.direct.dispatch(req);
    return super.fetch(req);
  }
  webSocketMessage(ws,data){
    const msg=parseWssMessage(data);
    if(['tpn-join','tpn-result'].includes(msg.type))return this.direct.receive(ws,msg);
    return super.webSocketMessage(ws,data);
  }
  webSocketClose(ws){this.direct.close(ws);super.webSocketClose(ws);}
}
