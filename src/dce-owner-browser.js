import {randomBytes} from 'node:crypto';
export function browserPage(){
  const nonce=randomBytes(18).toString('base64');
  const headers={'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff',
    'content-security-policy':"default-src 'none'; connect-src 'self'; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"};
  return new Response(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Codas · 工作目录授权</title><style nonce="${nonce}">body{margin:0;background:#f3f5f8;color:#192333;font:17px/1.7 system-ui;display:grid;place-items:center;min-height:100vh}main{width:min(80vw,490px);padding:40px;background:white;border-radius:22px;box-shadow:0 10px 40px #1627420b}b{color:#206257}h1{font-size:26px;margin:24px 0 8px}p{color:#506071;margin:0}</style>
<main><b>Codas　/　Mac</b><h1>正在确认申请</h1><p role="status">请保留此标签页。</p></main>
<script nonce="${nonce}">
const id=location.pathname.split('/').pop(), end=Date.now()+300000;
const show=(a,b)=>{document.querySelector('h1').textContent=a;document.querySelector('p').textContent=b};
async function check(){
 try{
   if(Date.now()>end)throw Error();
   const r=await fetch('/authorize/workspace-owner/v2/visit',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id}),redirect:'error',mode:'same-origin',signal:AbortSignal.timeout(12000)});
   if(!r.ok)throw Error();
   const {result}=await r.json();
   if(result.published){show(result.revoked?'已撤销授权':'已收到 Mac 签名','请返回 Codas 查看后台核验结果。现在可以关闭本页。');return}
   show('Owner 身份已验证','请在 Mac 上核对申请并完成本机验证。完成前请保留本页。');
   setTimeout(check,1800);
 }catch{show('无法继续本次申请','申请可能已过期或连接中断。请返回 Codas 检查授权状态。')}
}
check();
</script></html>`,{headers});
}
