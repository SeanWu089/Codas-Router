import AppKit
import WebKit
import Foundation

// Isolate Access sign-in in a disposable native browser. Only the fixed
// same-origin admin operations are available. No cookies leave WebKit.
final class Access: NSObject, WKNavigationDelegate, NSWindowDelegate {
    let session: URL
    let view: WKWebView
    let window = NSWindow(contentRect: NSRect(x:0,y:0,width:640,height:720),
                          styleMask:[.titled,.closable,.resizable],backing:.buffered,defer:false)
    var ready = false
    init(_ session:URL) {
        self.session=session
        let config=WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        view=WKWebView(frame:.zero,configuration:config)
        super.init()
        window.contentView=view
        window.title="Codas · 验证工作目录所有者"
        window.delegate=self
        window.center()
        view.navigationDelegate=self
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps:true)
        view.load(URLRequest(url:session))
    }
    func windowWillClose(_ notification:Notification){exit(1)}
    func webView(_ webView:WKWebView,didFinish navigation:WKNavigation!){
        guard view.url==session, !ready else {return}
        view.evaluateJavaScript("document.body.innerText.trim()"){result,_ in
            guard self.view.url==self.session, result as? String=="Codas Owner session verified" else {exit(2)}
            self.ready=true
            self.window.orderOut(nil)
            print("READY"); fflush(stdout)
            self.next()
        }
    }
    func next(){
        DispatchQueue.global().async {
            guard let line=readLine(),line.utf8.count<150000,let data=line.data(using:.utf8),
              let dict=try? JSONSerialization.jsonObject(with:data) as? [String:String],
              let op=dict["op"],["current","pending","publish"].contains(op),let body=dict["body"] else {exit(0)}
            DispatchQueue.main.async {
                guard self.view.url==self.session else {exit(3)}
                let target=self.session.deletingLastPathComponent().appendingPathComponent(op).absoluteString
                self.view.callAsyncJavaScript("""
                const r=await fetch(target,{method:'POST',body,headers:{'content-type':'application/json'},redirect:'error',mode:'same-origin',credentials:'same-origin'});
                if(!r.ok||!r.headers.get('content-type')?.includes('application/json'))throw Error();
                return JSON.stringify(await r.json());
                """,arguments:["target":target,"body":body],in:nil,in:.defaultClient){ result in
                    guard case .success(let raw)=result, let text=raw as? String else {exit(4)}
                    print(text);fflush(stdout);self.next()
                }
            }
        }
    }
}
let app=NSApplication.shared
app.setActivationPolicy(.accessory)
guard CommandLine.arguments.count==2,let url=URL(string:CommandLine.arguments[1]),url.scheme=="https",url.host != nil,url.user==nil,url.password==nil,url.query==nil,url.fragment==nil,url.path=="/authorize/workspace-owner/v2/session" else {exit(1)}
let access=Access(url)
DispatchQueue.main.asyncAfter(deadline:.now()+100){exit(5)}
app.run()
