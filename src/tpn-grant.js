// A signed-file target must match an independently provisioned pin. Never
// infer authority from a socket, and never downgrade an Owner V2 decision.
export function resolveTpnGrant(attachment,current,pins,clock=Date.now){
  try{
    const owner=current(attachment);
    const {signedDigest,nodeId}=attachment;
    if(signedDigest===undefined)return owner?.digest??null;
    if(owner!==null||typeof signedDigest!=='string'||!/^[a-f0-9]{64}$/.test(signedDigest))return null;
    const entries=JSON.parse(pins);
    if(!Object.hasOwn(entries,nodeId))return null;
    const pin=entries[nodeId];
    return pin?.digest===signedDigest&&Number.isSafeInteger(pin.expiresAt)&&pin.expiresAt>clock()?signedDigest:null;
  }catch{return null;}
}
