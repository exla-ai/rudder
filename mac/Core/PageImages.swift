import AppKit
import ImageIO
import UniformTypeIdentifiers
import WebKit

/// Copying and saving the images on a page. WebKit's own Copy Image leaves a
/// `blob:` link other apps cannot open and only a GIF's first frame, and its
/// Download Image never reaches an app's WKDownloadDelegate, so the menu's
/// items (RudderWebView) and the page's buttons both come here.
struct PageImage {
    let data: Data
    let type: UTType
    let name: String

    enum Failure: LocalizedError {
        case notAnImage
        case unreadable(String)
        case pasteboard

        var errorDescription: String? {
            switch self {
            case .notAnImage: "This is not an image Rudder can read."
            case .unreadable(let why): "The image could not be read: \(why)"
            case .pasteboard: "macOS did not accept the image."
            }
        }
    }

    /// The bytes say what the image is; `mimeType` only names what ImageIO
    /// does not know (SVG).
    init(data: Data, mimeType: String?, name: String?) throws {
        let sniffed = CGImageSourceCreateWithData(data as CFData, nil)
            .flatMap(CGImageSourceGetType)
            .flatMap { UTType($0 as String) }
        guard let type = sniffed ?? mimeType.flatMap({ UTType(mimeType: $0) }), type.conforms(to: .image) else {
            throw Failure.notAnImage
        }
        self.data = data
        self.type = type
        let stem = ((name ?? "") as NSString).lastPathComponent
        let base = (stem as NSString).deletingPathExtension
        self.name = "\(base.isEmpty || base == "/" ? "rudder-image" : base).\(type.preferredFilenameExtension ?? "png")"
    }

    /// Puts the image on `pasteboard`. A still goes as PNG and TIFF, which
    /// every app pastes. An animated GIF only survives as a file, so it goes
    /// as one, with its bytes and first frame for apps that take no files.
    func copy(to pasteboard: NSPasteboard, gifFolder: URL) throws {
        guard let tiff = NSImage(data: data)?.tiffRepresentation,
              let png = type == .png ? data : NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) else {
            throw Failure.notAnImage
        }
        let item = NSPasteboardItem()
        if type == .gif {
            // Only the GIF on the pasteboard is kept.
            if FileManager.default.fileExists(atPath: gifFolder.path) { try FileManager.default.removeItem(at: gifFolder) }
            try FileManager.default.createDirectory(at: gifFolder, withIntermediateDirectories: true)
            let file = gifFolder.appendingPathComponent(name)
            try data.write(to: file)
            item.setString(file.absoluteString, forType: .fileURL)
            item.setData(data, forType: NSPasteboard.PasteboardType(UTType.gif.identifier))
        }
        item.setData(png, forType: .png)
        item.setData(tiff, forType: .tiff)
        pasteboard.clearContents()
        guard pasteboard.writeObjects([item]) else { throw Failure.pasteboard }
    }

    func save(in folder: URL) throws -> URL {
        let file = Downloads.newFile(in: folder, named: name)
        try data.write(to: file, options: .withoutOverwriting)
        return file
    }
}

/// The image under the last right-click, in whichever frame it was.
struct PointedImage {
    let url: URL
    let frame: WKFrameInfo

    static let handler = "rudderPointedImage"
    static let world = WKContentWorld.world(name: "RudderImages")

    /// Runs in every frame, before the menu opens.
    static let script = WKUserScript(source: """
    document.addEventListener("contextmenu", (e) => {
      const img = document.elementsFromPoint(e.clientX, e.clientY).find((el) => el instanceof HTMLImageElement);
      window.webkit.messageHandlers.\(handler).postMessage(img ? img.currentSrc || img.src : "");
    }, true);
    """, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: world)

    init?(_ message: WKScriptMessage) {
        guard let source = message.body as? String, !source.isEmpty, let url = URL(string: source) else { return nil }
        self.url = url
        frame = message.frameInfo
    }

    /// A `blob:` exists only inside its page; anything else loads by its URL.
    @MainActor
    func load(from webView: WKWebView) async throws -> PageImage {
        guard url.scheme == "blob" else {
            guard ["http", "https", "data"].contains(url.scheme) else { throw PageImage.Failure.notAnImage }
            let (data, response) = try await URLSession.shared.data(from: url)
            if let status = (response as? HTTPURLResponse)?.statusCode, status != 200 {
                throw PageImage.Failure.unreadable("the server answered \(status)")
            }
            return try PageImage(data: data, mimeType: response.mimeType, name: url.scheme == "data" ? nil : url.lastPathComponent)
        }
        let result = try await webView.callAsyncJavaScript("""
        const blob = await (await fetch(url)).blob();
        const data = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
        return { data, type: blob.type };
        """, arguments: ["url": url.absoluteString], in: frame, contentWorld: Self.world)
        guard let result = result as? [String: Any], let text = result["data"] as? String, let data = Data(base64Encoded: text) else {
            throw PageImage.Failure.unreadable("the page returned no bytes")
        }
        return try PageImage(data: data, mimeType: result["type"] as? String, name: nil)
    }
}

enum Downloads {
    static var folder: URL { URL.downloadsDirectory }

    /// A file in `folder` that does not exist yet: "name", "name (2)", ...
    static func newFile(in folder: URL, named filename: String) -> URL {
        let files = FileManager.default
        var candidate = folder.appendingPathComponent(filename)
        let ext = candidate.pathExtension
        let stem = candidate.deletingPathExtension().lastPathComponent
        var next = 2
        while files.fileExists(atPath: candidate.path) {
            candidate = folder.appendingPathComponent(ext.isEmpty ? "\(stem) (\(next))" : "\(stem) (\(next)).\(ext)")
            next += 1
        }
        return candidate
    }
}
