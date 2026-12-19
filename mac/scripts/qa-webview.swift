// A bare WKWebView in a window, for mac/scripts/qa.sh's control stage: what
// Apple WebKit draws in a third-party app on this desktop, without Rudder.
//   qa-webview <url> opaque|clear
// `clear` draws no background of its own, as Rudder's web view does.
import AppKit
import WebKit

let arguments = CommandLine.arguments
guard arguments.count == 3, let url = URL(string: arguments[1]), ["opaque", "clear"].contains(arguments[2]) else {
    FileHandle.standardError.write("usage: qa-webview <url> opaque|clear\n".data(using: .utf8)!)
    exit(2)
}
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let window = NSWindow(
    contentRect: NSRect(x: 240, y: 160, width: 1200, height: 760),
    styleMask: [.titled, .closable, .resizable],
    backing: .buffered,
    defer: false
)
window.title = "WKWebView control (\(arguments[2]))"
let webView = WKWebView(frame: window.contentView!.bounds, configuration: WKWebViewConfiguration())
webView.autoresizingMask = [.width, .height]
if arguments[2] == "clear" {
    webView.setValue(false, forKey: "drawsBackground")
}
window.contentView!.addSubview(webView)
webView.load(URLRequest(url: url))
window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
app.run()
