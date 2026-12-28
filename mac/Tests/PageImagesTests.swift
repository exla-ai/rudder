import AppKit
import WebKit
import XCTest

@MainActor
final class PageImagesTests: XCTestCase {
    /// Two frames, 2 x 1: red then blue.
    static func gif() throws -> Data {
        let data = NSMutableData()
        let destination = try XCTUnwrap(CGImageDestinationCreateWithData(data, "com.compuserve.gif" as CFString, 2, nil))
        for color in [CGColor(red: 1, green: 0, blue: 0, alpha: 1), CGColor(red: 0, green: 0, blue: 1, alpha: 1)] {
            let context = try XCTUnwrap(CGContext(data: nil, width: 2, height: 1, bitsPerComponent: 8, bytesPerRow: 0,
                                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
            context.setFillColor(color)
            context.fill(CGRect(x: 0, y: 0, width: 2, height: 1))
            CGImageDestinationAddImage(destination, try XCTUnwrap(context.makeImage()), nil)
        }
        XCTAssertTrue(CGImageDestinationFinalize(destination))
        return data as Data
    }

    private final class Listener: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        var pointed: ((WKScriptMessage) -> Void)?
        var loaded: (() -> Void)?
        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) { pointed?(message) }
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { loaded?() }
    }

    /// The right-click path end to end: a page shows a GIF from a `blob:` link,
    /// as chats do, and the bytes come back whole and paste as a moving GIF.
    func testRightClickedBlobGifCopiesAndSaves() async throws {
        let gif = try Self.gif()
        let listener = Listener()
        let configuration = WKWebViewConfiguration()
        configuration.userContentController.addUserScript(PointedImage.script)
        configuration.userContentController.add(listener, contentWorld: PointedImage.world, name: PointedImage.handler)
        let webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 400, height: 300), configuration: configuration)
        webView.navigationDelegate = listener
        let loaded = expectation(description: "loaded")
        listener.loaded = { loaded.fulfill() }
        webView.loadHTMLString("<body style='margin:0'><button style='padding:0;border:0'><img style='width:100px;height:100px;display:block'></button>",
                               baseURL: URL(string: "https://rudder.example.com/app"))
        await fulfillment(of: [loaded], timeout: 30)

        var pointed: PointedImage?
        let clicked = expectation(description: "right-clicked")
        listener.pointed = { pointed = PointedImage($0); clicked.fulfill() }
        _ = try await webView.callAsyncJavaScript("""
        const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
        const img = document.querySelector("img");
        img.src = URL.createObjectURL(new Blob([bytes], { type: "image/gif" }));
        await img.decode();
        img.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 50, clientY: 50 }));
        return true;
        """, arguments: ["data": gif.base64EncodedString()], in: nil, contentWorld: .page)
        await fulfillment(of: [clicked], timeout: 10)
        XCTAssertEqual(pointed?.url.scheme, "blob")

        let image = try await XCTUnwrap(pointed).load(from: webView)
        XCTAssertEqual(image.data, gif)
        XCTAssertEqual(image.name, "rudder-image.gif")

        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let pasteboard = NSPasteboard.withUniqueName()
        defer { pasteboard.releaseGlobally() }
        for _ in 0..<2 { try image.copy(to: pasteboard, gifFolder: folder.appendingPathComponent("copied")) }
        let file = try XCTUnwrap(pasteboard.readObjects(forClasses: [NSURL.self])?.first as? URL)
        XCTAssertEqual(try Data(contentsOf: file), gif)
        XCTAssertEqual(pasteboard.data(forType: .init("com.compuserve.gif")), gif)
        XCTAssertNotNil(NSImage(data: try XCTUnwrap(pasteboard.data(forType: .png))))

        XCTAssertEqual(try image.save(in: folder).lastPathComponent, "rudder-image.gif")
        XCTAssertEqual(try image.save(in: folder).lastPathComponent, "rudder-image (2).gif")
    }

    func testStillCopiesAsPictureNotFile() throws {
        let tiff = try XCTUnwrap(NSImage(data: Self.gif())?.tiffRepresentation)
        let jpeg = try XCTUnwrap(NSBitmapImageRep(data: tiff)?.representation(using: .jpeg, properties: [:]))
        let image = try PageImage(data: jpeg, mimeType: "image/png", name: "../shots/a.png")
        XCTAssertEqual(image.name, "a.jpeg")
        let pasteboard = NSPasteboard.withUniqueName()
        defer { pasteboard.releaseGlobally() }
        try image.copy(to: pasteboard, gifFolder: FileManager.default.temporaryDirectory)
        XCTAssertNil(pasteboard.string(forType: .fileURL))
        XCTAssertNotNil(pasteboard.data(forType: .png))
        XCTAssertNotNil(pasteboard.data(forType: .tiff))
        XCTAssertThrowsError(try PageImage(data: Data("<html>".utf8), mimeType: "text/html", name: nil))
    }
}
