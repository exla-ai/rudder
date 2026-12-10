import XCTest

/// Drives the real app on a simulator through the steps file QA_STEPS names
/// (steps for the click-through, appstore for the App Store screenshots) and
/// leaves a screenshot and the accessibility tree for every "shot" step in
/// the test runner's Documents/qa (ios/scripts/qa.sh copies it out).
///
/// Steps, one object each:
///   {"waitFor": "Skip", "timeout": 60}   wait for an element whose label holds the text
///   {"tap": "Settings"}                  tap the first such element
///   {"tap": "Monitors", "sameRowAs": "Inbox"}  pick the matching control on the same row
///   {"tapAt": [0.5, 0.9]}                tap a point, as fractions of the screen
///   {"type": "some text"}                type into the focused field
///   {"swipe": "up"}                      swipe the screen up, down, left or right
///   {"wait": 2}                          seconds
///   {"shot": "home"}                     NN-home.png and NN-home.txt
/// A step that finds nothing is written to log.txt and the run goes on, so
/// one renamed button costs one screen, not the whole pass. The test fails at
/// the end when any step missed.
@MainActor
final class ClickThrough: XCTestCase {
    func testClickThrough() throws {
        let env = ProcessInfo.processInfo.environment
        let code = try XCTUnwrap(env["QA_PAIR_CODE"], "QA_PAIR_CODE is not set")
        let server = try XCTUnwrap(env["QA_SERVER"], "QA_SERVER is not set")
        let stepsName = try XCTUnwrap(env["QA_STEPS"], "QA_STEPS is not set")
        let stepsURL = try XCTUnwrap(Bundle(for: ClickThrough.self).url(forResource: stepsName, withExtension: "json"), "no \(stepsName).json in the test bundle")
        let steps = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: stepsURL)) as? [[String: Any]])

        let out = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Documents/qa")
        try? FileManager.default.removeItem(at: out)
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        var log: [String] = []
        var misses = 0
        var shots = 0

        continueAfterFailure = true
        let app = XCUIApplication()
        // iOS asks about notifications over the first screen: answer it, or no tap lands.
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        app.launchArguments = ["-pairCode", code, "-RudderServerURL", server]
        if stepsName == "panels" {
            // Let the first signed-in state load on Files. The tour opens
            // only when that first state arrives on the home screen.
            app.launchArguments += ["-startPath", "/app/files"]
        }
        app.launch()

        func find(_ text: String, timeout: TimeInterval, sameRowAs anchor: String? = nil) -> XCUIElement? {
            if let anchor {
                guard let reference = find(anchor, timeout: timeout) else { return nil }
                let row = reference.frame
                let matches = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH[c] %@", text))
                return matches.allElementsBoundByIndex.first { element in
                    let frame = element.frame
                    return frame.midX > row.maxX && abs(frame.midY - row.midY) <= row.height / 2
                }
            }
            let exact = app.descendants(matching: .any).matching(NSPredicate(format: "label ==[c] %@", text)).firstMatch
            if exact.waitForExistence(timeout: min(timeout, 2)) { return exact }
            let holds = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", text)).firstMatch
            return holds.waitForExistence(timeout: timeout) ? holds : nil
        }

        for (index, step) in steps.enumerated() {
            let name = "step \(index + 1) \(step)"
            let refuse = springboard.buttons["Don\u{2019}t Allow"]
            if refuse.exists { refuse.tap() }
            if let text = step["waitFor"] as? String {
                let timeout = (step["timeout"] as? NSNumber)?.doubleValue ?? 20
                if find(text, timeout: timeout) == nil { misses += 1; log.append("MISS \(name)") } else { log.append("ok \(name)") }
            } else if let text = step["tap"] as? String {
                let scroll = step["scroll"] as? Bool == true
                let anchor = step["sameRowAs"] as? String
                var target = find(text, timeout: scroll ? 2 : 8, sameRowAs: anchor)
                if scroll {
                    let visible = app.frame.insetBy(dx: 0, dy: 60)
                    for _ in 0..<4 {
                        if let frame = target?.frame,
                           visible.contains(CGPoint(x: frame.midX, y: frame.midY)) { break }
                        app.swipeUp()
                        target = find(text, timeout: 2, sameRowAs: anchor)
                    }
                }
                if let element = target {
                    // Read the label first: the tap can take the element off the screen.
                    log.append("ok \(name) -> \"\(element.label)\"")
                    if anchor == nil && element.isHittable {
                        element.tap()
                    } else {
                        element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
                    }
                } else { misses += 1; log.append("MISS \(name)") }
            } else if let point = step["tapAt"] as? [NSNumber], point.count == 2 {
                app.coordinate(withNormalizedOffset: CGVector(dx: point[0].doubleValue, dy: point[1].doubleValue)).tap()
                log.append("ok \(name)")
            } else if let text = step["type"] as? String {
                // "into" names the field: one tap does not always give a web
                // view's field the keyboard, and typing without it fails the test.
                if let into = step["into"] as? String {
                    for _ in 0..<3 where !app.keyboards.firstMatch.exists {
                        find(into, timeout: 8)?.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
                        _ = app.keyboards.firstMatch.waitForExistence(timeout: 3)
                    }
                }
                app.typeText(text)
                log.append("ok \(name)")
            } else if let direction = step["swipe"] as? String {
                switch direction {
                case "up": app.swipeUp()
                case "down": app.swipeDown()
                case "left": app.swipeLeft()
                default: app.swipeRight()
                }
                log.append("ok \(name)")
            } else if let seconds = (step["wait"] as? NSNumber)?.doubleValue {
                Thread.sleep(forTimeInterval: seconds)
            } else if let label = step["shot"] as? String {
                shots += 1
                let base = String(format: "%02d-%@", shots, label)
                try XCUIScreen.main.screenshot().pngRepresentation.write(to: out.appendingPathComponent("\(base).png"))
                if stepsName != "panels" {
                    try app.debugDescription.write(to: out.appendingPathComponent("\(base).txt"), atomically: true, encoding: .utf8)
                }
                log.append("shot \(base)")
            } else {
                XCTFail("unknown step \(step)")
            }
            try log.joined(separator: "\n").write(to: out.appendingPathComponent("log.txt"), atomically: true, encoding: .utf8)
            if stepsName == "panels" && misses > 0 {
                try XCUIScreen.main.screenshot().pngRepresentation.write(to: out.appendingPathComponent("diagnostic.png"))
                break
            }
        }
        XCTAssertEqual(misses, 0, "\(misses) steps found nothing; see log.txt")
    }
}
