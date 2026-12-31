import XCTest

/// Autonomous exploration engine for iOS QA.
/// Runs as a UI test that attaches to any app via bundle ID.
/// Communicates results via OCQA_ prefixed stdout markers.
///
/// Fully generalized — no app-specific logic. Uses depth-first exploration
/// that prioritizes in-screen content over persistent navigation (tab bars).
///
/// Modes:
/// - testAutonomousExploration: Full autonomous exploration loop
/// - testDumpUITree: One-shot accessibility tree dump
/// - testTapAtCoordinate / testTapById: Single action for engine control
/// - testScreenshot: Capture and attach a screenshot
extension XCUIElementQuery {
    /// XCUITest raises NSInternalInconsistencyException for an identifier subscript longer than
    /// 128 characters, which ends the whole run. Longer text is matched with a predicate on
    /// label, value, title or identifier instead, so it is found like short text.
    func byText(_ text: String) -> XCUIElement {
        if text.count <= 128 { return self[text] }
        let predicate = NSPredicate(format: "label == %@ OR value == %@ OR title == %@ OR identifier == %@", text, text, text, text)
        return matching(predicate).firstMatch
    }
}

// MARK: - Real iPhone

/// True when this runner is on a real iPhone rather than a simulator. The host sets it
/// (TEST_RUNNER_OCQA_ON_DEVICE=1) because only the host knows which it chose.
let ocqaOnDevice = ProcessInfo.processInfo.environment["OCQA_ON_DEVICE"] == "1"

/// A simulator shares the Mac's disk, so host and harness pass files at the same path. A real
/// iPhone does not: there every such file lives in the runner's own tmp/ under the same name,
/// and the host copies it across with `xcrun devicectl device copy` (ios-device.js maps paths
/// the same way). Unchanged on a simulator.
func ocqaChannelPath(_ hostPath: String) -> String {
    guard ocqaOnDevice, !hostPath.isEmpty else { return hostPath }
    return NSTemporaryDirectory() + (hostPath as NSString).lastPathComponent
}

/// On someone's real phone a tap can spend money, message a real person, or lose their data,
/// and nothing resets the phone afterwards the way a simulator is reset. tapp never presses a
/// control whose words say it does one of those: the explorer leaves it out of its candidates
/// and a session tap on it answers "refused". Keep in step with PHONE_REFUSED_CONTROL in
/// mcp-server/src/ios-device.js (tests/ios-device.test.js compares the two).
let phoneRefusedPattern = #"\b(buy|purchase|pay|checkout|check out|place order|order now|subscribe|start (free )?trial|donate|tip|send|post|publish|share|transfer|withdraw|deposit|call|dial|book|reserve|confirm|delete|remove|erase|wipe|reset|sign ?out|log ?out|deactivate|close account|unsubscribe|unfollow|block|report)\b"#
private let phoneRefusedRegex = try! NSRegularExpression(pattern: phoneRefusedPattern, options: [.caseInsensitive])

func refusedOnPhone(_ text: String) -> Bool {
    guard ocqaOnDevice else { return false }
    let range = NSRange(text.startIndex..., in: text)
    return phoneRefusedRegex.firstMatch(in: text, options: [], range: range) != nil
}

/// Run by tapp before the first real-iPhone run, with no app under test: it proves the runner
/// was signed, installed, trusted on the phone and allowed to start. Each of those fails with
/// its own message from xcodebuild, which ios-device.js turns into the one step to take.
final class DeviceCheckTests: XCTestCase {
    func testRunnerStarts() {
        print("OCQA_DEVICE_CHECK:ok onDevice=\(ocqaOnDevice)")
    }
}

class ExplorerTests: XCTestCase {

    private struct InputDescriptor {
        let key: String
        let label: String
        let secure: Bool
        let placeholder: String
    }

    var app: XCUIApplication!
    /// Set whenever OCQA_COMPLETE is printed — the crash-teardown net only fires without it.
    var didEmitComplete = false
    /// Persistence probe: "screen|field" → text we typed AND verified visible in the a11y value.
    /// On a later REVISIT of that screen, an empty field means the value silently didn't persist.
    var typedFieldMemory: [String: String] = [:]
    var reportedPersistenceKeys = Set<String>()
    var lastProbeTitle = ""
    /// Keyboard-occlusion memory: screen → primary-action button labels seen with NO keyboard up.
    var settledPrimaryButtons: [String: Set<String>] = [:]
    var config: [String: Any] = [:]
    /// Detected once at setUp; avoids hardcoded device dimensions
    private var screenBounds: CGRect = .zero
    /// Set by performSmartAction for the most recent type action, read by narrate()
    private var lastTypedWasOverride = false
    private var lastTypedSecure = false
    /// Screens already reported for a11y-invisible field content (one finding per screen).
    private var valueHiddenReported = Set<String>()
    /// Controls already announced as refused on a real phone, so each is said once.
    private var phoneRefusedReported = Set<String>()

    var targetBundleId: String { config["OCQA_BUNDLE_ID"] as? String ?? ProcessInfo.processInfo.environment["OCQA_BUNDLE_ID"] ?? "" }
    var maxActions: Int { Int(config["OCQA_MAX_ACTIONS"] as? String ?? ProcessInfo.processInfo.environment["OCQA_MAX_ACTIONS"] ?? "400") ?? 400 }
    var timeoutSeconds: Int { Int(config["OCQA_TIMEOUT_SECONDS"] as? String ?? ProcessInfo.processInfo.environment["OCQA_TIMEOUT_SECONDS"] ?? "1800") ?? 1800 }
    /// Launch arguments to forward to the target app (e.g. ["--uitesting"])
    var appLaunchArgs: [String] { config["OCQA_APP_LAUNCH_ARGS"] as? [String] ?? [] }
    /// Environment variables to forward to the target app (e.g. ["UI_TEST_ROLE": "resident"])
    var appLaunchEnv: [String: String] {
        if let dict = config["OCQA_APP_LAUNCH_ENV"] as? [String: String] { return dict }
        return [:]
    }
    /// Targeted exploration: beeline to this screen (following `route`, a sequence of control
    /// labels) before exploring. A PR gate supplies the same data as one structured, bounded
    /// UI-Map target so customer-derived labels never become shell source.
    var prExplorationTarget: [String: Any]? { config["OCQA_PR_TARGET"] as? [String: Any] }
    var targetScreen: String {
        if let explicit = config["OCQA_TARGET_SCREEN"] as? String, !explicit.isEmpty { return explicit }
        return (prExplorationTarget?["node"] as? [String: Any])?["name"] as? String ?? ""
    }
    var route: [String] {
        if let explicit = config["OCQA_ROUTE"] as? [String], !explicit.isEmpty { return explicit }
        let navigation = prExplorationTarget?["navigation"] as? [String: Any]
        let steps = navigation?["steps"] as? [[String: Any]] ?? []
        return steps.compactMap { ($0["action"] as? [String: Any])?["target"] as? String }
    }
    var routeTimeouts: [TimeInterval] {
        let navigation = prExplorationTarget?["navigation"] as? [String: Any]
        let steps = navigation?["steps"] as? [[String: Any]] ?? []
        return steps.map { step in
            let wait = step["wait"] as? [String: Any]
            let milliseconds = (wait?["timeoutMs"] as? NSNumber)?.doubleValue ?? 6000
            return max(0.25, min(30, milliseconds / 1000))
        }
    }
    var prExplorationTargetId: String { prExplorationTarget?["id"] as? String ?? "" }

    /// Resolve a string key: config (as String) -> process environment -> fallback
    private func resolve(_ key: String, fallback: String = "") -> String {
        if let v = config[key] as? String { return v }
        if let v = ProcessInfo.processInfo.environment[key], !v.isEmpty { return v }
        return fallback
    }

    /// Opens the visual-evidence boundary only after the target app is foregrounded and its first
    /// UI has settled. The host starts simulator recording (and clients may reveal a live preview)
    /// at this point, then acknowledges it. The wait is deliberately bounded: video/preview
    /// failure must never prevent the actual exploration from running.
    private func signalSettledVisualReady() {
        // A real iPhone is not recorded (simctl's recorder is simulator-only), and the host could
        // not see this file on the phone anyway: skip the handshake rather than wait it out.
        if ocqaOnDevice { print("OCQA_STATE:visual_ready"); return }
        let readyPath = resolve("OCQA_VISUAL_READY_PATH")
        guard !readyPath.isEmpty else { return }
        let readyURL = URL(fileURLWithPath: readyPath)
        try? FileManager.default.createDirectory(at: readyURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? Data("ready\n".utf8).write(to: readyURL, options: .atomic)
        print("OCQA_STATE:visual_ready")

        let startedPath = resolve("OCQA_RECORDING_STARTED_PATH")
        guard !startedPath.isEmpty else { return }
        let deadline = Date().addingTimeInterval(5.0)
        while Date() < deadline && !FileManager.default.fileExists(atPath: startedPath) {
            Thread.sleep(forTimeInterval: 0.05)
        }
        if FileManager.default.fileExists(atPath: startedPath) {
            print("OCQA_STATE:visual_capture_started")
        } else {
            print("OCQA_STATE:visual_capture_ack_timeout")
        }
    }

    private func loadConfig() {
        // On a real iPhone the Mac's files are out of reach, so the host sends the whole config
        // in the environment instead (TEST_RUNNER_OCQA_CONFIG_JSON, base64 JSON).
        if let encoded = ProcessInfo.processInfo.environment["OCQA_CONFIG_JSON"], !encoded.isEmpty,
           let data = Data(base64Encoded: encoded),
           let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            config = dict
            print("OCQA_STATE:config_loaded path=environment overrides=\((dict["OCQA_INPUT_OVERRIDES"] as? [String: String])?.count ?? 0)")
            return
        }
        // OCQA_CONFIG_PATH (forwarded from the host via TEST_RUNNER_OCQA_CONFIG_PATH) is
        // authoritative and per-run — checked FIRST so each device reads its own config and
        // never picks up a stale /tmp file from a previous run.
        let paths = [
            ProcessInfo.processInfo.environment["OCQA_CONFIG_PATH"] ?? "",
            "/tmp/ocqa-run-config.json",
            NSTemporaryDirectory() + "ocqa-run-config.json",
        ]
        for path in paths where !path.isEmpty {
            if let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
               let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                config = dict
                print("OCQA_STATE:config_loaded path=\(path) overrides=\((dict["OCQA_INPUT_OVERRIDES"] as? [String: String])?.count ?? 0)")
                return
            }
        }
        print("OCQA_STATE:config_not_found — using defaults")
    }

    override func setUp() {
        super.setUp()
        continueAfterFailure = true
        loadConfig()
        if !targetBundleId.isEmpty {
            app = XCUIApplication(bundleIdentifier: targetBundleId)
        } else {
            app = XCUIApplication()
        }

        // Crash safety net, registered BEFORE launch: an app that dies in setUp (instant
        // launch crash) or mid-run aborts the test on the next XCUITest query — teardown
        // blocks still run, so a dead app + no OCQA_COMPLETE becomes a CRITICAL crash
        // finding instead of a zero-marker run. (Corpus finding: Yattee dies at launch;
        // the frame query at the end of setUp threw before the test body could arm a net.)
        addTeardownBlock { [self] in
            if !didEmitComplete, let app, app.state != .runningForeground {
                didEmitComplete = true
                print("OCQA_ISSUE:{\"type\":\"crash\",\"severity\":\"critical\",\"title\":\"App crashed at launch or during the run (terminated mid-query)\",\"screen\":\"Launch\",\"step\":0}")
                print("OCQA_COMPLETE:{\"actions\":0,\"states\":0,\"issues\":1,\"screens\":\"\",\"outcome\":\"crash_teardown\"}")
            }
        }

        // Handle system alerts (location, notifications, tracking, etc.)
        addUIInterruptionMonitor(withDescription: "System Alert") { alert in
            // On someone's real phone a permission granted here stays granted to their real app
            // (location, contacts, notifications), so decline instead of allowing.
            if ocqaOnDevice {
                for label in ["Don’t Allow", "Don't Allow", "Ask App Not to Track", "Not Now", "Cancel", "OK"] {
                    let btn = alert.buttons.byText(label)
                    if btn.exists { btn.tap(); return true }
                }
                return false
            }
            let allowLabels = ["Allow", "Allow While Using App", "OK", "Continue", "Allow Full Access"]
            for label in allowLabels {
                let btn = alert.buttons.byText(label)
                if btn.exists {
                    btn.tap()
                    return true
                }
            }
            if alert.buttons.count > 0 {
                alert.buttons.element(boundBy: 0).tap()
                return true
            }
            return false
        }

        // Launch with auth-bypass args if configured, otherwise just activate
        if !appLaunchArgs.isEmpty || !appLaunchEnv.isEmpty {
            app.launchArguments = appLaunchArgs
            app.launchEnvironment = appLaunchEnv
            app.launch()
            _ = app.wait(for: .runningForeground, timeout: 10)
        } else {
            app.activate()
            let started = app.wait(for: .runningForeground, timeout: 10)
            if !started {
                app.launch()
                _ = app.wait(for: .runningForeground, timeout: 10)
            }
        }

        // Detect actual screen dimensions from the running app — but only if it survived
        // launch (a frame query on a dead app throws; the teardown net reports the crash).
        guard app.state == .runningForeground else { return }
        let windowFrame = app.windows.firstMatch.frame
        if windowFrame.width > 0 && windowFrame.height > 0 {
            screenBounds = windowFrame
        } else {
            screenBounds = app.frame
        }
    }

    // MARK: - UI Tree Dump

    func testDumpUITree() {
        let elements = readUITree(app)
        let state = buildAppState(elements: elements)
        emitUITree(state)
    }

    // MARK: - Tap Actions

    func testTapAtCoordinate() {
        let xStr = resolve("OCQA_TAP_X")
        let yStr = resolve("OCQA_TAP_Y")
        guard !xStr.isEmpty, !yStr.isEmpty,
              let x = Double(xStr), let y = Double(yStr) else {
            XCTFail("OCQA_TAP_X and OCQA_TAP_Y must be set")
            return
        }
        let coord = app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: x, dy: y))
        coord.tap()
        print("OCQA_ACTION:{\"type\":\"tap\",\"x\":\(x),\"y\":\(y)}")
        Thread.sleep(forTimeInterval: 0.5)
    }

    func testTapById() {
        let identifier = resolve("OCQA_TAP_ID")
        guard !identifier.isEmpty else {
            XCTFail("OCQA_TAP_ID must be set")
            return
        }
        let queries: [XCUIElementQuery] = [
            app.buttons, app.staticTexts, app.cells,
            app.links, app.switches, app.textFields
        ]
        for query in queries {
            let element = query.byText(identifier)
            if element.exists && element.isHittable {
                if !waitForEnabled(element) {
                    print("OCQA_ACTION:{\"type\":\"tap\",\"identifier\":\"\(identifier)\",\"status\":\"disabled\"}")
                    Thread.sleep(forTimeInterval: 0.5)
                    return
                }
                element.tap()
                print("OCQA_ACTION:{\"type\":\"tap\",\"identifier\":\"\(identifier)\"}")
                Thread.sleep(forTimeInterval: 0.5)
                return
            }
        }
        let predicate = NSPredicate(format: "label == %@", identifier)
        let match = app.descendants(matching: .any).matching(predicate).firstMatch
        if match.exists && match.isHittable {
            if !waitForEnabled(match) {
                print("OCQA_ACTION:{\"type\":\"tap\",\"label\":\"\(identifier)\",\"status\":\"disabled\"}")
            } else {
                match.tap()
                print("OCQA_ACTION:{\"type\":\"tap\",\"label\":\"\(identifier)\"}")
            }
        } else {
            print("OCQA_ACTION:{\"type\":\"tap\",\"identifier\":\"\(identifier)\",\"status\":\"not_found\"}")
        }
        Thread.sleep(forTimeInterval: 0.5)
    }

    // MARK: - Swipe Actions

    func testSwipe() {
        let dir = resolve("OCQA_SWIPE_DIR", fallback: "up")
        switch dir {
        case "up":    app.swipeUp()
        case "down":  app.swipeDown()
        case "left":  app.swipeLeft()
        case "right": app.swipeRight()
        default:      app.swipeUp()
        }
        print("OCQA_ACTION:{\"type\":\"swipe\",\"direction\":\"\(dir)\"}")
        Thread.sleep(forTimeInterval: 0.5)
    }

    // MARK: - Type Text

    func testTypeText() {
        let text = resolve("OCQA_TYPE_TEXT")
        guard !text.isEmpty else {
            XCTFail("OCQA_TYPE_TEXT must be set")
            return
        }
        let identifier = resolve("OCQA_TYPE_ID")
        if !identifier.isEmpty {
            let field = app.textFields.byText(identifier)
            if field.exists {
                field.tap()
                field.typeText(text)
                print("OCQA_ACTION:{\"type\":\"typeText\",\"identifier\":\"\(identifier)\"}")
                return
            }
            let secure = app.secureTextFields.byText(identifier)
            if secure.exists {
                secure.tap()
                secure.typeText(text)
                print("OCQA_ACTION:{\"type\":\"typeText\",\"identifier\":\"\(identifier)\"}")
                return
            }
        }
        let firstField = app.textFields.firstMatch
        if firstField.exists {
            firstField.tap()
            firstField.typeText(text)
        }
        print("OCQA_ACTION:{\"type\":\"typeText\"}")
    }

    // MARK: - Navigation

    func testGoBack() {
        let backButton = app.navigationBars.buttons.firstMatch
        if backButton.exists && backButton.isHittable {
            backButton.tap()
            print("OCQA_ACTION:{\"type\":\"back\",\"method\":\"button\"}")
        } else {
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5))
            let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5))
            start.press(forDuration: 0.05, thenDragTo: end)
            print("OCQA_ACTION:{\"type\":\"back\",\"method\":\"swipe\"}")
        }
        Thread.sleep(forTimeInterval: 0.5)
    }

    // MARK: - Screenshot

    func testScreenshot() {
        let label = resolve("OCQA_SCREENSHOT_LABEL", fallback: "screenshot")
        let screenshot = app.screenshot()
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = label
        attachment.lifetime = .keepAlways
        add(attachment)
        print("OCQA_ACTION:{\"type\":\"screenshot\",\"label\":\"\(label)\"}")
    }

    // MARK: - Interactive Session (Playwright-style tap → inspect loop)

    /// Launches the app ONCE and then services a queue of single commands from a file, emitting the
    /// fresh accessibility tree after each — so a client (the MCP server / Copilot) can drive
    /// tap/type/swipe/inspect loops without paying a cold XCUITest launch per action. Commands are
    /// JSON `{seq, action, id?, x?, y?, text?, direction?, label?}` written to OCQA_SESSION_CMD_PATH;
    /// a `{seq, status, action}` ack is written to OCQA_SESSION_RESULT_PATH and the tree goes to stdout.
    func testInteractiveSession() {
        // Fresh launch for a deterministic starting screen — terminate any leftover instance first
        // so the session always begins from the app's launch state, not whatever a prior run left.
        // Reapply the configured launch args/env (e.g. backend override, login bypass) on relaunch.
        if !targetBundleId.isEmpty { app.terminate() }
        app.launchArguments = appLaunchArgs
        app.launchEnvironment = appLaunchEnv
        app.launch()
        var lastCount = 0
        for _ in 0..<5 {
            Thread.sleep(forTimeInterval: 0.4)
            let q = app.descendants(matching: .any)
            _ = q.firstMatch.waitForExistence(timeout: 3)
            let c = q.count
            if c > 10 && c == lastCount { break }
            lastCount = c
        }

        let cmdPath = ocqaChannelPath(resolve("OCQA_SESSION_CMD_PATH", fallback: "/tmp/ocqa-session-cmd.json"))
        let resultPath = ocqaChannelPath(resolve("OCQA_SESSION_RESULT_PATH", fallback: "/tmp/ocqa-session-result.json"))
        let sessionTimeout = Double(resolve("OCQA_SESSION_TIMEOUT", fallback: "1800")) ?? 1800

        try? FileManager.default.removeItem(atPath: cmdPath)
        print("OCQA_SESSION:ready")
        emitSessionTree()
        writeDeviceFrame()

        let start = Date()
        var lastSeq = -1
        while Date().timeIntervalSince(start) < sessionTimeout {
            Thread.sleep(forTimeInterval: 0.25)
            guard let data = try? Data(contentsOf: URL(fileURLWithPath: cmdPath)),
                  let cmd = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let seq = cmd["seq"] as? Int, seq != lastSeq else { continue }
            lastSeq = seq
            let action = (cmd["action"] as? String ?? "").lowercased()
            var status = "ok"
            var loginDetail = ""
            noteNavigationTitle() // navigation history, so `back` can recognise its control

            switch action {
            case "login":
                let email = (cmd["email"] as? String ?? "").isEmpty ? resolve("OCQA_TEST_EMAIL") : (cmd["email"] as? String ?? "")
                let password = (cmd["password"] as? String ?? "").isEmpty ? resolve("OCQA_TEST_PASSWORD") : (cmd["password"] as? String ?? "")
                if email.isEmpty || password.isEmpty {
                    status = "missing_credentials"
                } else {
                    let r = sessionLogin(email: email, password: password)
                    status = r.status
                    loginDetail = r.detail
                }
            case "tap" where ocqaOnDevice && sessionTapRefused(cmd):
                status = "refused"
                loginDetail = "tapp does not press this on a real phone: it could spend money, message someone or change their account, and nothing undoes it. Do this step yourself on the phone if it is meant to happen."
            case "tap":
                if let id = cmd["id"] as? String, !id.isEmpty {
                    let beforeElements = readUITree(app)
                    let beforeHash = computeHash(beforeElements)
                    let beforeTitle = detectTitle(beforeElements) ?? "Unknown"
                    status = sessionTapById(id)
                    if status == "ok" {
                        waitForUIStability(timeout: 1.5)
                        let afterElements = readUITree(app)
                        // Nothing moved and the target is still sitting there: the tap landed on
                        // something that is not the control the caller meant — classically a system
                        // sheet ("Save Password?") whose buttons belong to SpringBoard, not the app
                        // (field issue #6: three "ok" taps while the sheet stayed up).
                        let unchanged = computeHash(afterElements) == beforeHash
                            && (detectTitle(afterElements) ?? "Unknown") == beforeTitle
                        if unchanged && elementPresent(id) {
                            if tapSystemSheetButton(id) {
                                waitForUIStability(timeout: 1.5)
                                let recovered = readUITree(app)
                                status = computeHash(recovered) == beforeHash ? "no_effect" : "ok"
                            } else {
                                status = "no_effect"
                            }
                            if status == "no_effect" {
                                loginDetail = "‘\(id)’ is still on screen and nothing changed — the tap did not reach the control you meant; if this is a system sheet, tap by {x, y}"
                            }
                        }
                    }
                } else if let x = cmd["x"] as? Double, let y = cmd["y"] as? Double {
                    app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: y)).tap()
                } else { status = "bad_args" }
            case "type":
                status = sessionType(cmd["text"] as? String ?? "", id: cmd["id"] as? String) ? "ok" : (lastTypeFailure.isEmpty ? "not_found" : "focus_failed")
                if status == "focus_failed" { loginDetail = lastTypeFailure }
            case "swipe":
                switch (cmd["direction"] as? String ?? "up") {
                case "down": app.swipeDown(); case "left": app.swipeLeft(); case "right": app.swipeRight(); default: app.swipeUp()
                }
            case "back":
                status = sessionBack()
                if status == "no_effect" { loginDetail = "no back control on this screen, or tapping it did not change the screen — this is a root screen, or its Back belongs to a different navigation stack (try tap {id: \"Back\"}, or `swipe` for a gesture)" }
            case "wait":
                let target = (cmd["id"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? (cmd["text"] as? String ?? "")
                let waitMs = (cmd["timeoutMs"] as? Int) ?? 5000
                status = sessionWaitFor(target, timeoutMs: waitMs) ? "ok" : "timeout"
            case "tree", "inspect":
                break
            case "screenshot":
                let shot = app.screenshot()
                let a = XCTAttachment(screenshot: shot); a.name = cmd["label"] as? String ?? "session"; a.lifetime = .keepAlways; add(a)
            case "quit":
                print("OCQA_SESSION:bye")
                let bye = "{\"seq\":\(seq),\"status\":\"ok\",\"action\":\"quit\"}"
                try? bye.write(toFile: resultPath, atomically: true, encoding: .utf8)
                if ocqaOnDevice { print("OCQA_SESSION_ACK:\(bye)") }
                return
            default:
                status = "unknown_action"
            }

            // Ack IMMEDIATELY after the action — settle/tree time on busy, animated screens
            // (chat composers especially) made acks exceed the client's budget and cascade
            // into phantom "timeouts" while the action had actually succeeded. The host waits
            // separately for the fresh tree (treeVersion bump) after the ack.
            var extraJson = (action == "type" && !lastTypedInto.isEmpty)
                ? ",\"typedInto\":\"\(escapeJSON(lastTypedInto))\"" : ""
            if !loginDetail.isEmpty { extraJson += ",\"detail\":\"\(escapeJSON(loginDetail))\"" }
            let ack = "{\"seq\":\(seq),\"status\":\"\(status)\",\"action\":\"\(escapeJSON(action))\"\(extraJson)}"
            try? ack.write(toFile: resultPath, atomically: true, encoding: .utf8)
            // The host cannot read the phone's files without a copy; the ack is small, so it
            // travels on stdout, which xcodebuild already streams back.
            if ocqaOnDevice { print("OCQA_SESSION_ACK:\(ack)") }
            waitForAnimationsToSettle()
            emitSessionTree()
            writeDeviceFrame()
        }
        print("OCQA_SESSION:timeout")
    }

    private func emitSessionTree() {
        emitUITree(buildAppState(elements: readUITree(app)))
    }

    /// On a real iPhone the host has no `simctl screenshot`: after each session step the harness
    /// leaves a JPEG of the screen in its tmp/, which the host copies off when it wants a frame.
    private func writeDeviceFrame() {
        guard ocqaOnDevice else { return }
        let image = XCUIScreen.main.screenshot().image
        let width: CGFloat = 700
        let scale = min(1, width / max(image.size.width, 1))
        let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        let renderer = UIGraphicsImageRenderer(size: size, format: { let f = UIGraphicsImageRendererFormat(); f.scale = 1; return f }())
        let small = renderer.image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
        guard let jpeg = small.jpegData(compressionQuality: 0.6) else { return }
        let path = NSTemporaryDirectory() + "ocqa-frame.jpg"
        try? jpeg.write(to: URL(fileURLWithPath: path), options: .atomic)
        print("OCQA_SESSION_FRAME:\(jpeg.count)")
    }

    /// Whether a session tap would press a control on the phone-refused list: by identifier or
    /// label, or for a tap at a point, the smallest control under that point.
    private func sessionTapRefused(_ cmd: [String: Any]) -> Bool {
        if let id = cmd["id"] as? String, !id.isEmpty {
            if refusedOnPhone(id) { return true }
            let element = app.descendants(matching: .any).byText(id)
            return element.exists && refusedOnPhone(element.label)
        }
        guard let x = cmd["x"] as? Double, let y = cmd["y"] as? Double else { return false }
        let point = CGPoint(x: x, y: y)
        let under = readUITree(app)
            .filter { $0.frame.contains(point) && !isTextField($0.type) }
            .min { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
        guard let control = under else { return false }
        return refusedOnPhone(control.label) || refusedOnPhone(control.identifier)
    }

    /// Returns "ok" if tapped, "not_hittable" if the element exists but couldn't be tapped (disabled,
    /// or covered by the keyboard even after dismissing it), or "not_found" if nothing matched. The
    /// distinction tells the caller whether to enter valid input first vs. that the target is absent.
    /// A disabled control is still `exists` and still `isHittable`, so tapping one
    /// succeeds and reports a normal action while nothing happens: the step passes and
    /// the flow carries on against a screen that never advanced. Wait before calling it
    /// disabled — a button guarded by form validation becomes enabled a moment after the
    /// last field is filled, and failing on that would be its own kind of wrong answer.
    private func waitForEnabled(_ element: XCUIElement, timeout: TimeInterval = 3) -> Bool {
        if element.isEnabled { return true }
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if element.isEnabled { return true }
            Thread.sleep(forTimeInterval: 0.15)
        }
        return false
    }

    private var backTitleHistory: [String] = []

    /// A system alert belongs to SpringBoard, not to the app, so a Flow's `tap: OK` cannot reach it
    /// and the step fails on a button the author can plainly see. A field case: changing an app's
    /// theme switched its icon, iOS asked "You have changed the icon for <app>", and the flow for
    /// that screen stopped after one choice.
    private func systemAlertButton(labelled label: String) -> XCUIElement? {
        let alert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
        guard alert.exists else { return nil }
        // By label, not by subscript: `alert.buttons["Allow"]` matched "Allow Once" on an alert
        // that has no "Allow" at all, so a flow asking for a button that is not there pressed a
        // different one and passed.
        let wanted = alertLabelKey(label)
        return alert.buttons.allElementsBoundByIndex
            .first { alertLabelKey($0.label) == wanted && $0.exists && $0.isHittable }
    }

    /// The labels an `alerts:` setting will press, and nothing else.
    ///
    /// Matched through `alertLabelKey`, because iOS writes "Don\u{2019}t Allow" with a typographic
    /// apostrophe: a list spelled with the ASCII one matched nothing at all, the dismiss mode
    /// silently did nothing, and the run still reported a pass (found by running it against Maps).
    private static let alertAllowLabels = ["Allow While Using App", "Allow Once", "Allow", "OK", "Continue"]
    private static let alertDismissLabels = ["Don't Allow", "Not Now", "Cancel", "Dismiss", "Later"]

    /// Compare alert labels the way a person reads them: either apostrophe, any case.
    private func alertLabelKey(_ label: String) -> String {
        label.replacingOccurrences(of: "\u{2019}", with: "'")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
    }

    /// Clear a one-time system alert standing between the flow and the app (TM-497).
    ///
    /// Three of the eight takes on 11/7 were re-recorded because of these. Returns the button it
    /// pressed, so the run records that it diverged from the script rather than quietly doing it.
    ///
    /// Only a recognised label, or a single-button alert. An unrecognised alert with a choice in it
    /// is left alone and the step fails naming its buttons: guessing on a dialog about permissions,
    /// money or deletion is worse than stopping.
    private func handleSystemAlert(mode: String) -> String? {
        let alert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
        guard alert.exists else { return nil }
        let wanted = (mode == "dismiss" ? Self.alertDismissLabels : Self.alertAllowLabels).map(alertLabelKey)
        let present = alert.buttons.allElementsBoundByIndex
        for key in wanted {
            if let button = present.first(where: { alertLabelKey($0.label) == key && $0.exists && $0.isHittable }) {
                let label = button.label
                button.tap()
                waitForUIStability(timeout: 1.5)
                return label
            }
        }
        if alert.buttons.count == 1 {
            let button = alert.buttons.element(boundBy: 0)
            let label = button.label
            button.tap()
            waitForUIStability(timeout: 1.5)
            return label
        }
        return nil
    }

    /// What a system alert offers, for a failure message that names the way out.
    private func systemAlertButtonLabels() -> [String] {
        let alert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
        guard alert.exists else { return [] }
        return alert.buttons.allElementsBoundByIndex.map { $0.label }.filter { !$0.isEmpty }
    }

    private func sessionTapById(_ identifier: String) -> String {
        var existedButNotHittable = false
        var existedButDisabled = false
        var existedButCovered = false
        func tryTap(_ el: XCUIElement) -> Bool {
            guard el.exists else { return false }
            if !waitForEnabled(el) { existedButDisabled = true; return false }
            // TM-897: isHittable is true for an element only partly under the tab bar, and the
            // touch at its centre then lands on the tab bar. Treat that as not reachable so the
            // scroll below runs, and a tap that still cannot clear the bar fails, never passes.
            if el.isHittable && coveredByTabBar(el) { existedButCovered = true; existedButNotHittable = true; return false }
            if el.isHittable { el.tap(); return true }
            // Often covered by the keyboard (a submit button below filled fields) — dismiss + retry,
            // like Playwright auto-scrolls a target into view.
            dismissKeyboardIfPresent()
            if el.isHittable { el.tap(); return true }
            existedButNotHittable = true
            return false
        }
        let queries: [XCUIElementQuery] = [app.buttons, app.staticTexts, app.cells, app.links, app.switches, app.textFields, app.secureTextFields, app.searchFields, app.textViews]
        // TM-922: enumerate rather than subscript. subscripting a query by identifier resolves to ONE element, and
        // when a screen hidden under a full-screen cover shares the identifier XCTest aborts the run
        // with "Multiple matching elements found". Enumerating lets the visible one win.
        lastAmbiguity = ""
        func tryTapNamed(_ query: XCUIElementQuery) -> Bool {
            guard let el = preferVisible(query.matching(identifier: identifier).allElementsBoundByIndex, name: identifier) else { return false }
            return tryTap(el)
        }
        for query in queries {
            if tryTapNamed(query) { return "ok" }
            if !lastAmbiguity.isEmpty { return "ambiguous" }
        }
        // Exact label, then a forgiving case-insensitive "contains" match so callers can tap by the
        // visible text they see in the tree without an exact accessibility id.
        let exactMatches = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", identifier)).allElementsBoundByIndex
        for match in exactMatches where tryTap(match) { return "ok" }
        let containsMatches = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", identifier)).allElementsBoundByIndex
        for match in containsMatches where tryTap(match) { return "ok" }
        // The tree lists every element's id, so any id it lists must be tappable, whatever kind of
        // control carries it. Apple Maps' search box is one the typed queries above do not cover.
        if tryTapNamed(app.descendants(matching: .any)) { return "ok" }
        if !lastAmbiguity.isEmpty { return "ambiguous" }
        // A semantic control can exist below a SwiftUI ScrollView fold. Match Playwright's
        // scroll-into-view behavior with a small deterministic native bound; never retry the
        // action after it has fired, and never turn an absent control into a pass.
        if existedButNotHittable {
            for _ in 0..<3 {
                app.swipeUp()
                Thread.sleep(forTimeInterval: 0.25)
                for query in queries {
                    if tryTapNamed(query) { return "ok" }
                    if !lastAmbiguity.isEmpty { return "ambiguous" }
                }
                let scrolledExact = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", identifier)).allElementsBoundByIndex
                for match in scrolledExact where tryTap(match) { return "ok" }
                let scrolledContains = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", identifier)).allElementsBoundByIndex
                for match in scrolledContains where tryTap(match) { return "ok" }
            }
        }
        // Fields are the one control class whose visible name is usually a *placeholder* (not a
        // label) — "Password" must reach the secureTextField or a later `type` lands in whatever
        // field still has keyboard focus.
        if let field = resolveFieldByHint(identifier), tryTap(field) { return "ok" }
        if !lastAmbiguity.isEmpty { return "ambiguous" }
        // "disabled" outranks the others: the control was found and refused to act, which
        // is a different answer from "it is not here" and needs a different fix.
        if existedButDisabled { return "disabled" }
        if existedButCovered { return "covered" }
        return existedButNotHittable ? "not_hittable" : "not_found"
    }

    /// TM-922: what the last lookup could not choose between, in plain words. Empty when it chose.
    private var lastAmbiguity = ""

    /// Of several elements sharing one name, the one the person can see. A box on a screen hidden
    /// under a full-screen cover keeps its accessibility identifier but is not hittable, so the
    /// visible one wins. With none visible the first is returned (the caller reports why it can't
    /// be reached); with two visible at different places this sets `lastAmbiguity` and returns nil.
    private func preferVisible(_ matches: [XCUIElement], name: String) -> XCUIElement? {
        let live = matches.filter { $0.exists }
        guard live.count > 1 else { return live.first }
        let visible = live.filter { $0.isHittable }
        if visible.count == 1 { return visible[0] }
        if visible.isEmpty { return live[0] }
        var distinct: [XCUIElement] = []
        for el in visible where !distinct.contains(where: { $0.frame == el.frame }) { distinct.append(el) }
        if distinct.count == 1 { return distinct[0] }
        let described = distinct.map { el -> String in
            let f = el.frame
            return "‘\(fieldDesc(el))’ at \(Int(f.minX)),\(Int(f.minY))"
        }.joined(separator: " and ")
        lastAmbiguity = "‘\(name)’ matches \(distinct.count) boxes that are all on screen — \(described) — so tapp cannot tell which one you mean; give the one you want a more specific name"
        return nil
    }

    /// True when the point a tap would touch (the element's centre) sits under the app's tab bar
    /// and the element is not itself a tab bar item (TM-897).
    private func coveredByTabBar(_ el: XCUIElement) -> Bool {
        let bar = app.tabBars.firstMatch
        guard bar.exists, bar.isHittable, let elFrame = (try? el.snapshot())?.frame else { return false }
        let barFrame = bar.frame
        guard barFrame.height > 0,
              barFrame.contains(CGPoint(x: elFrame.midX, y: elFrame.midY)) else { return false }
        let isTabItem = bar.descendants(matching: .any).allElementsBoundByIndex.contains {
            guard let f = (try? $0.snapshot())?.frame else { return false }
            return f == elFrame
        }
        return !isTabItem
    }

    /// Resolve a text/secure field by accessibility id, label, or placeholder (exact first, then
    /// case-insensitive contains), then by semantic keyword ("password" → first secure field;
    /// "email"/"username" → first plain text field). Subscript queries miss placeholder-named
    /// fields entirely — this is how login forms actually name their fields.
    private func resolveFieldByHint(_ hint: String) -> XCUIElement? {
        let h = hint.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        guard !h.isEmpty else { return nil }
        // textViews included deliberately: chat composers / notes / comment boxes are
        // TextViews, not TextFields — without them "Write a message…" is untypeable.
        // Let a scroll finish before enumerating: the set of fields is read element by element,
        // and a list still gliding changes under the read.
        waitForAnimationsToSettle()
        let fields = app.textFields.allElementsBoundByIndex + app.secureTextFields.allElementsBoundByIndex
            + app.searchFields.allElementsBoundByIndex + app.textViews.allElementsBoundByIndex
        // Read each field's three names ONCE, through the THROWING snapshot API. A bare
        // `element.identifier` re-resolves against the live tree and fails the entire run with
        // "No matches found for Element at index N" if that element has since moved or gone;
        // `try? snapshot()` hands back nil for the same case, so one shifted row no longer
        // takes the run down (TM-496).
        let described: [(element: XCUIElement, identifier: String, label: String, placeholder: String)] =
            fields.compactMap { element in
                guard let snapshot = try? element.snapshot() else { return nil }
                return (element,
                        snapshot.identifier.lowercased(),
                        snapshot.label.lowercased(),
                        ((snapshot.placeholderValue as String?) ?? "").lowercased())
            }

        // Rank by WHAT matched before where it sits. A single OR pass returns whichever field is
        // highest on screen, so a field whose label happens to equal the hint would beat the
        // field actually named that — precedence the identifier subscripts used to provide, and
        // which was lost when this resolver moved in front of them (caught in review, TM-496).
        // TM-922: a tier can match several boxes (a sign-in screen still sitting under a full-screen
        // cover). The visible one wins; two visible ones is reported, not guessed at.
        lastAmbiguity = ""
        let tiers: [((identifier: String, label: String, placeholder: String)) -> Bool] = [
            { $0.identifier == h }, { $0.label == h }, { $0.placeholder == h },
            { "\($0.identifier) \($0.label) \($0.placeholder)".contains(h) },
        ]
        for tier in tiers {
            let hits = described.filter { tier(($0.identifier, $0.label, $0.placeholder)) }.map { $0.element }
            if hits.isEmpty { continue }
            return preferVisible(hits, name: hint)
        }
        if h.contains("password") {
            let secure = app.secureTextFields.firstMatch
            if secure.exists { return secure }
        }
        if h.contains("email") || h.contains("username") {
            let plain = app.textFields.firstMatch
            if plain.exists { return plain }
        }
        // SwiftUI "fake placeholder" pattern: the visible hint ("Write a message…") is an
        // overlay Text and the real field is a NAMELESS TextField underneath (no id, no
        // label, no placeholderValue). Resolve the overlay text, then return the field
        // whose frame overlaps it.
        let overlays = app.staticTexts.allElementsBoundByIndex.filter { $0.exists }
        if let overlay = overlays.first(where: {
            let l = $0.label.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
            return !l.isEmpty && (l == h || l.contains(h) || h.contains(l))
        }) {
            let zone = overlay.frame.insetBy(dx: -24, dy: -24)
            if let field = described.first(where: { (try? $0.element.snapshot().frame.intersects(zone)) == true })?.element {
                return field
            }
        }
        return nil
    }

    private func fieldDesc(_ f: XCUIElement) -> String {
        let name = !f.identifier.isEmpty ? f.identifier : (!f.label.isEmpty ? f.label : (f.placeholderValue ?? ""))
        let secure = f.elementType == .secureTextField
        if name.isEmpty { return secure ? "secure field" : "text field" }
        return secure ? "\(name) (secure)" : name
    }

    private func focusedField() -> XCUIElement? {
        let fields = app.textFields.allElementsBoundByIndex + app.secureTextFields.allElementsBoundByIndex + app.textViews.allElementsBoundByIndex
        return fields.first(where: { $0.exists && (($0.value(forKey: "hasKeyboardFocus") as? Bool) ?? false) })
    }

    private func dismissKeyboardIfPresent() {
        guard app.keyboards.count > 0 else { return }
        // The keyboard's own return/done key is the only dismissal that works everywhere —
        // SwiftUI apps don't resign focus on background taps by default.
        let kb = app.keyboards.firstMatch
        for label in ["Done", "done", "Return", "return", "Go", "go"] {
            let key = kb.buttons.byText(label)
            if key.exists && key.isHittable {
                key.tap()
                Thread.sleep(forTimeInterval: 0.4)
                break
            }
        }
        if app.keyboards.count == 0 { return }
        // Fallbacks: background tap (UIKit apps wired to endEditing), then interactive swipe-dismiss.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap()
        Thread.sleep(forTimeInterval: 0.4)
        if app.keyboards.count > 0 {
            app.swipeDown()
            Thread.sleep(forTimeInterval: 0.4)
        }
    }

    /// What WAS on screen when a wait/assert missed — so a failure report points at the fix
    /// (wrong screen? renamed label? error state?) without a separate `tapp tree` run (#20/#22).
    private func visibleLabelsHint(limit: Int = 8) -> String {
        let labels = readUITree(app)
            .filter { isStaticTextType($0.type) || isInteractable($0.type) }
            .map { normalizeVisibleText($0.label) }
            .filter { $0.count >= 2 }
        var seen = Set<String>(); var top: [String] = []
        for label in labels where !seen.contains(label) {
            seen.insert(label); top.append(label)
            if top.count >= limit { break }
        }
        return top.isEmpty ? "" : " — visible: \(top.joined(separator: " · "))"
    }

    private func sessionWaitFor(_ target: String, timeoutMs: Int) -> Bool {
        guard !target.isEmpty else { return false }
        let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000.0)
        repeat {
            let queries: [XCUIElementQuery] = [app.buttons, app.staticTexts, app.cells, app.links, app.switches, app.textFields, app.otherElements]
            for q in queries where q.byText(target).exists { return true }
            if app.descendants(matching: .any).matching(NSPredicate(format: "identifier == %@ OR label == %@ OR label CONTAINS[c] %@", target, target, target)).firstMatch.exists { return true }
            Thread.sleep(forTimeInterval: 0.3)
        } while Date() < deadline
        return false
    }

    /// Which field the last successful sessionType landed in — reported back to the client so
    /// mis-targeting is visible immediately instead of discovered screenshots later.
    private var lastTypedInto = ""

    @discardableResult
    private func sessionType(_ text: String, id: String?) -> Bool {
        lastTypedInto = ""
        // Explicit target: accessibility id/label subscripts, then placeholder/semantic resolution.
        // An explicit target that matches NOTHING must fail loudly — silently typing into the
        // still-focused field is exactly how passwords end up appended to the email box.
        // Always REPLACE, never append (Playwright fill() semantics): agents retry failed
        // submits, and append-on-retry turns "Lemonade" into "LemonadeLemonade" — a malformed
        // credential the server rejects with no visible cause.
        if let id = id, !id.isEmpty {
            // Enumerate before subscripting. `app.textFields.byText(hint)` builds a query against
            // IDENTIFIERS, and resolving one of those against a SwiftUI `TextField(axis:
            // .vertical)` raises "Failed to get matching snapshot … Automation type mismatch:
            // computed TextField from legacy attrib", which aborts the whole run instead of
            // failing one step (TM-496). resolveFieldByHint walks allElementsBoundByIndex,
            // which does not, and it already prefers an exact identifier match — so this
            // ordering keeps the same precedence and stops the crash.
            if let field = resolveFieldByHint(id) {
                guard replaceText(on: field, with: text) else { return false }
                lastTypedInto = fieldDesc(field); return true
            }
            if !lastAmbiguity.isEmpty { lastTypeFailure = lastAmbiguity; return false }
            for field in [app.textFields.byText(id), app.secureTextFields.byText(id), app.textViews.byText(id)] where field.exists {
                guard replaceText(on: field, with: text) else { return false }
                lastTypedInto = fieldDesc(field); return true
            }
            return false
        }
        // No target: type into whatever field currently has keyboard focus — this respects a prior
        // tap (e.g. tap the password field by coordinate, then type) — and report which field that is.
        if app.keyboards.firstMatch.exists {
            if let focused = focusedField() {
                lastTypedInto = fieldDesc(focused)
                return replaceText(on: focused, with: text)
            }
            app.typeText(text)
            lastTypedInto = "focused field"
            return true
        }
        // Nothing focused and no usable id — last resort: the first text field or text view.
        for first in [app.textFields.firstMatch, app.textViews.firstMatch] where first.exists {
            guard replaceText(on: first, with: text) else { return false }
            lastTypedInto = fieldDesc(first); return true
        }
        return false
    }

    /// One-call login: find the form, fill both fields, submit, verify — all harness-side.
    /// Agents must never do this step-by-step: iOS clears a secure field whenever editing
    /// re-begins, so any multi-step flow (type → dismiss keyboard → tap) can silently wipe
    /// the password it just typed.
    private func sessionLogin(email: String, password: String) -> (status: String, detail: String) {
        waitForUIStability(timeout: 2.0)
        // A recorded Flow invokes login immediately after a cold launch, while a human-driven
        // session naturally invokes it after inspecting the first tree. Poll the SAME finder for
        // a bounded interval so those two entry paths behave identically when login fields appear
        // after an asynchronous launch transition.
        var textFields: [XCUIElement] = []
        var secureFields: [XCUIElement] = []
        var emailField: XCUIElement?
        var passwordField: XCUIElement?
        let fieldsDeadline = Date().addingTimeInterval(8.0)
        repeat {
            textFields = app.textFields.allElementsBoundByIndex.filter { $0.exists && $0.frame.width > 0 }
            secureFields = app.secureTextFields.allElementsBoundByIndex.filter { $0.exists && $0.frame.width > 0 }
            let plainPasswordIndex = textFields.firstIndex { f in
                let hint = (f.identifier + " " + (f.placeholderValue ?? "") + " " + f.label).lowercased()
                return hint.contains("password") || hint.contains("passcode")
            }
            passwordField = secureFields.first ?? plainPasswordIndex.map { textFields[$0] }
            emailField = textFields.first { f in
                let hint = (f.identifier + " " + (f.placeholderValue ?? "") + " " + f.label).lowercased()
                return hint.contains("email") || hint.contains("e-mail") || hint.contains("user")
            } ?? textFields.enumerated().first(where: { index, _ in
                passwordField != nil && (plainPasswordIndex.map { index != $0 } ?? true)
            })?.element
            if emailField != nil && passwordField != nil { break }
            Thread.sleep(forTimeInterval: 0.25)
        } while Date() < fieldsDeadline
        guard let emailF = emailField else { return ("no_login_form", "no email/username field visible") }
        guard let passF = passwordField else { return ("no_login_form", "no password field visible") }

        guard replaceText(on: emailF, with: email) else { return ("input_failed", lastTypeFailure) }
        guard (emailF.value as? String) == email else {
            return ("input_failed", "Email field did not retain the requested value; sign-in was not submitted")
        }
        guard replaceText(on: passF, with: password) else { return ("input_failed", lastTypeFailure) }

        func formGone(within seconds: TimeInterval) -> Bool {
            let deadline = Date().addingTimeInterval(seconds)
            while Date() < deadline {
                Thread.sleep(forTimeInterval: 0.5)
                if !(passF.exists && emailF.exists) {
                    waitForAnimationsToSettle()
                    // iOS offers to save the password after a successful sign-in — never wanted
                    // in QA; decline so login lands on the app's real post-auth screen.
                    for label in ["Not Now", "Not now", "Never", "Never for This Website"] {
                        let b = app.buttons.byText(label)
                        if b.exists && b.isHittable {
                            b.tap()
                            waitForAnimationsToSettle()
                            break
                        }
                    }
                    return true
                }
            }
            return false
        }

        // Return key first: SwiftUI forms usually wire onSubmit to sign-in, and it doubles as
        // the one keyboard dismissal that works everywhere.
        passF.typeText("\n")
        if formGone(within: 4) { return ("ok", "") }

        // TM-618: this used to match any button whose name contained one of the keywords, with
        // nothing ruled out. "Continue with Google" contains "continue", so a sign-in step could
        // press it — handing a third-party identity provider a session, which a machine must never
        // do on someone's behalf. Worse, the hand-off makes the app's own form disappear, so the
        // formGone() check above read it as a successful sign-in.
        //
        // MIRROR: these two lists are the Swift copy of NOT_SIGN_IN and SIGN_IN_NAME in
        // mcp-server/src/sign-in.js. tests/sign-in.test.js fails if they drift apart — change both
        // together or the test will tell you.
        let neverSignIn = [
            "forgot", "reset", "recover", "remember", "show password", "hide password", "cancel",
            "go back", "back to", "sign up", "signup", "create account", "create an account",
            "create your account", "register", "get started free", "privacy", "terms", "need help",
            "help?", "continue with", "with google", "with apple", "with facebook", "with github",
            "with microsoft", "single sign", "sso", "close", "dismiss", "skip",
        ]
        func isNeverSignIn(_ name: String) -> Bool {
            neverSignIn.contains { name.contains($0) }
        }
        func submitButton() -> XCUIElement? {
            let keywords = ["log in", "login", "sign in", "signin", "continue", "submit", "next", "get started"]
            let buttons = app.buttons.allElementsBoundByIndex.filter { $0.exists }
            // Rule out the dangerous ones first, then prefer a sign-in name — the same order as
            // the shared rule. A product-named button is handled by the Return key above.
            let usable = buttons.filter { !isNeverSignIn(($0.label + " " + $0.identifier).lowercased()) }
            return usable.first { b in
                let t = (b.label + " " + b.identifier).lowercased()
                return keywords.contains { t.contains($0) }
            }
        }
        guard var submit = submitButton() else { return ("submit_not_found", "no login/continue-style button found") }
        if !submit.isHittable {
            dismissKeyboardIfPresent()
            // Dismissal can re-begin editing on the secure field, which wipes it (iOS security
            // behavior). Detect and re-fill before submitting.
            let pv = (passF.value as? String) ?? ""
            if pv.isEmpty || pv == (passF.placeholderValue ?? "§none§") {
                guard replaceText(on: passF, with: password) else { return ("input_failed", lastTypeFailure) }
                dismissKeyboardIfPresent()
            }
            submit = submitButton() ?? submit
        }
        guard submit.isHittable else { return ("submit_not_hittable", "login button stays covered by the keyboard") }
        submit.tap()

        // Success = the form goes away; otherwise collect error-looking text for the agent.
        if formGone(within: 8) { return ("ok", "") }
        let errTexts = app.staticTexts.allElementsBoundByIndex.filter { $0.exists }.map { $0.label }
            .filter { t in
                let l = t.lowercased()
                return l.contains("error") || l.contains("invalid") || l.contains("incorrect") || l.contains("failed")
                    || l.contains("expired") || l.contains("malformed") || l.contains("please enter") || l.contains("wrong")
            }
        return ("still_on_login", errTexts.prefix(2).joined(separator: " | "))
    }

    /// Go back and PROVE it: a caller that believes a no-op navigated keeps driving the wrong
    /// screen (field issue #10 — four "ok" backs in a row while the title never changed, then
    /// every following tap failed `not_hittable` because the pushed screen was still on top).
    /// Returns "ok" only when the screen actually changed; "no_effect" otherwise.
    /// A surface the SYSTEM owns even though it renders inside the app process: the share sheet
    /// (`UIActivityContentView`) and the app extensions it hosts, the photo picker's unavailable
    /// view, and other remote-view hosts. Their content belongs to Apple or a third-party
    /// extension, so an empty or unreadable accessibility tree there says nothing about the app
    /// under test — scoring it produced this app's only "high" finding (field issue #4).
    private func systemSurfaceName(_ elements: [SimpleElement], title: String) -> String? {
        let markers = ["UIActivityContentView", "ActivityListView", "PUPickerUnavailableView",
                       "RemoteViewBridge", "_UIRemoteView", "UIDocumentPickerViewController",
                       "SFSafariView", "UIActivityGroupView"]
        for element in elements {
            let signature = element.type + " " + element.identifier + " " + element.label
            if let hit = markers.first(where: { signature.contains($0) }) { return hit }
        }
        // The share sheet hands off to an extension whose whole UI is out of process; the title
        // is then the extension's name over a tree the app cannot see.
        if title == "UIActivityContentView" { return "UIActivityContentView" }
        return nil
    }

    /// iOS labels a pushed screen's back button with the PARENT screen's title ("Todo List"),
    /// not "Back", so a back control cannot be recognised by its own label alone. Remember the
    /// titles we have actually been on; a leading navigation-bar button named after one of them
    /// is a genuine back control, while a custom leading action (Share, Delete) is not.
    private func noteNavigationTitle() {
        let bar = app.navigationBars.firstMatch
        guard bar.exists else { return }
        let title = bar.identifier
        guard !title.isEmpty, backTitleHistory.last != title else { return }
        backTitleHistory.append(title)
        if backTitleHistory.count > 20 { backTitleHistory.removeFirst() }
    }

    /// Leave a system-owned surface. A share sheet is a presented sheet, not a pushed screen:
    /// `back` does nothing and a mid-screen swipe scrolls its content instead of dismissing it.
    /// Try its real affordances in order, and say honestly whether we actually got out.
    private func dismissSystemSurface(currentTitle: String) -> Bool {
        let stillThere = { () -> Bool in
            let elements = self.readUITree(self.app)
            return self.systemSurfaceName(elements, title: self.detectTitle(elements) ?? "Unknown") != nil
        }
        // 1. An explicit dismissal control, in the app and in SpringBoard (extensions live there).
        for label in ["Close", "Cancel", "Done", "Dismiss"] {
            for candidate in [app.buttons.byText(label), XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons.byText(label)] {
                if candidate.exists && candidate.isHittable {
                    candidate.tap()
                    waitForUIStability(timeout: 1.5)
                    if !stillThere() { return true }
                }
            }
        }
        // 2. Drag the sheet down by its top edge (the grabber), not from the middle.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.35))
            .press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.98)))
        waitForUIStability(timeout: 1.5)
        if !stillThere() { return true }
        // 3. Tap the dimmed backdrop above the sheet.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.06)).tap()
        waitForUIStability(timeout: 1.5)
        if !stillThere() { return true }
        // 4. Last resort: relaunch. The surface belongs to iOS; the app is still healthy.
        app.terminate()
        Thread.sleep(forTimeInterval: 0.8)
        app.launch()
        _ = app.wait(for: .runningForeground, timeout: 10)
        waitForUIStability(timeout: 2.0)
        return !stillThere()
    }

    /// iOS renders "Save Password?", location prompts and similar sheets in SpringBoard, not in
    /// the app under test, so an app-scoped query silently matches something else. Tap the real
    /// button when a system sheet is up (field issue #6).
    private func tapSystemSheetButton(_ identifier: String) -> Bool {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        for query in [springboard.buttons, springboard.staticTexts] {
            let element = query.byText(identifier)
            if element.exists && element.isHittable { element.tap(); return true }
        }
        let matches = springboard.descendants(matching: .any)
            .matching(NSPredicate(format: "label ==[c] %@", identifier)).allElementsBoundByIndex
        if let match = matches.first(where: { $0.exists && $0.isHittable }) { match.tap(); return true }
        return false
    }

    /// TM-1464: iOS's "Save Password?" offer can arrive a second or two *after* a sign-in has
    /// finished, once the step that signed in has already looked for it and moved on. It is a
    /// sheet, not a SpringBoard alert, so `alerts: dismiss` never sees it; it then sits over the
    /// tab bar and the next taps fail with "exists but could not be reached" (7 of 10 sign-in flows
    /// on iOS 27.2, 12/8).
    ///
    /// Declines the offer when one is on screen, polling up to `seconds` for it to appear. Only an
    /// offer about a password counts: SpringBoard hosts the sheet, so any of the decline labels there
    /// beside text mentioning a password; inside the app only beside "Save Password" / "Update
    /// Password" text, so an app's own "Not Now" button is never pressed by mistake.
    /// Returns the label it pressed.
    private func dismissPasswordSaveOffer(within seconds: TimeInterval = 0) -> String? {
        let declineLabels = ["Not Now", "Not now", "Never", "Never for This Website", "Never for This App"]
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let deadline = Date().addingTimeInterval(seconds)
        repeat {
            let scopes: [(XCUIApplication, NSPredicate)] = [
                (springboard, NSPredicate(format: "label CONTAINS[c] 'password'")),
                (app, NSPredicate(format: "label BEGINSWITH[c] 'Save Password' OR label BEGINSWITH[c] 'Update Password' OR label CONTAINS[c] 'save this password'")),
            ]
            for (scope, offerText) in scopes {
                guard scope.staticTexts.matching(offerText).firstMatch.exists else { continue }
                for label in declineLabels {
                    let button = scope.buttons.byText(label)
                    if button.exists && button.isHittable {
                        button.tap()
                        waitForUIStability(timeout: 1.0)
                        return label
                    }
                }
            }
            if Date() >= deadline { break }
            Thread.sleep(forTimeInterval: 0.3)
        } while true
        return nil
    }

    private func sessionBack() -> String {
        let beforeElements = readUITree(app)
        let beforeTitle = detectTitle(beforeElements) ?? "Unknown"
        let beforeHash = computeHash(beforeElements)

        // ONLY a real back affordance counts. Tapping `navigationBars.buttons.firstMatch` meant
        // that on a screen with no back button, `back` fired whatever toolbar action happened to
        // come first — observed live: it tapped Share, opened the share sheet, saw the screen
        // change and reported "ok". A back that performs an unrelated (possibly destructive)
        // action is worse than one that does nothing.
        let isBackAffordance = NSPredicate(format:
            "label ==[c] 'Back' OR label BEGINSWITH[c] 'Back to' OR identifier ==[c] 'BackButton' OR identifier CONTAINS[c] 'back-button'")
        var backControls = app.buttons.matching(isBackAffordance).allElementsBoundByIndex
        if backControls.first(where: { $0.exists && $0.isHittable }) == nil {
            // The standard iOS back button: the navigation bar's leading control, labelled with
            // a screen we have already been on. A leading button named anything else (Share,
            // Delete) is an app action, not a back, and must never be tapped by `back`.
            // The navigation bar's leading control. Recognising it cannot depend on the nav-bar
            // identifier being readable (that varies by iOS version), so accept three shapes of
            // the standard back button — named after a screen we have been on, named after the
            // current screen (a detail view that inherits its parent's title), or a bare chevron
            // with no label — while never accepting a named app action.
            let appActionLabels: Set<String> = ["share", "delete", "remove", "add", "edit", "save",
                                                "done", "cancel", "close", "more", "sign out",
                                                "log out", "settings", "search", "filter", "menu"]
            let leading = app.navigationBars.buttons.allElementsBoundByIndex.first
            if let leading, leading.exists, leading.isHittable,
               !appActionLabels.contains(leading.label.lowercased()),
               backTitleHistory.contains(leading.label) || leading.label == beforeTitle || leading.label.isEmpty {
                backControls = [leading]
            }
        }
        guard let back = backControls.first(where: { $0.exists && $0.isHittable }) else {
            // No back affordance: say so, and do nothing. The edge-swipe fallback used to run
            // here and it was not a back — on a screen whose content scrolls sideways the drag
            // landed in the content and navigated FORWARD ("Dashboard" → "What's New"), which
            // `back` then reported as a successful pop. A caller who wants the gesture can ask
            // for it explicitly with `swipe`.
            print("OCQA_STATE:back_check before=\(beforeTitle) control=none")
            return "no_effect"
        }
        let backLabel = back.label
        // The CONTROLS on screen are the evidence a pop happened. Re-reading the tapped element
        // does not work: XCUIElement is a lazy query, so `back.exists` after the tap re-resolves
        // "the navigation bar's first button" against the NEW screen and finds whatever leads it
        // there — so a successful pop looked like the control was still present. Titles do not
        // work either: a detail view that inherits its parent's title reads the same on both
        // sides. A pop replaces the screen's controls, and that is what we compare.
        let controlLabels = { (elements: [SimpleElement]) -> Set<String> in
            Set(elements.filter { self.isInteractable($0.type) && $0.isEnabled }
                .map { self.normalizeVisibleText($0.label) }
                .filter { !$0.isEmpty })
        }
        let beforeControls = controlLabels(beforeElements)
        back.tap()
        waitForUIStability(timeout: 1.5)
        let afterElements = readUITree(app)
        let afterTitle = detectTitle(afterElements) ?? "Unknown"
        let afterControls = controlLabels(afterElements)
        // Two or more controls differing is a screen change; one is ordinary content churn.
        let changedControls = beforeControls.symmetricDifference(afterControls).count
        print("OCQA_STATE:back_check before=\(beforeTitle) after=\(afterTitle) control=\(backLabel) changedControls=\(changedControls)")
        if changedControls >= 2 { return "ok" }
        // Navigation is a change of SCREEN, and the screen's identity is its title. A raw tree
        // hash is too sensitive to be evidence of it: a dashboard with delayed content or a
        // relative timestamp changes hash on its own, which made a no-op back at a root screen
        // look like a successful pop (observed on the corpus app). Fall back to the hash only
        // when neither read produced a title to compare.
        // Observability: a back that reports the wrong thing is invisible without this.
        if afterTitle != beforeTitle { return "ok" }
        if beforeTitle == "Unknown" && afterTitle == "Unknown" {
            return computeHash(afterElements) != beforeHash ? "ok" : "no_effect"
        }
        return "no_effect"
    }

    /// Replays an explicit, config-driven login flow (OCQA_LOGIN_STEPS) before exploration — for the
    /// custom login UIs the heuristic preamble can't parse, which are the #1 reason a real app stays
    /// invisible to Tapp. Steps are a JSON array of {action: type|tap|wait, target: <id-or-label>,
    /// value?: <text; "$TEST_EMAIL"/"$TEST_PASSWORD" substituted from stored creds>, timeoutMs?}.
    /// Returns true if any step ran (so the caller skips the heuristic preamble). Tolerant: a failed
    /// step is logged but doesn't abort — exploration still proceeds, and the coverage eval reveals
    /// whether login was actually passed (login_present without a wall).
    private func executeLoginSteps(_ json: String, email: String, password: String) -> Bool {
        guard let data = json.data(using: .utf8),
              let steps = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]],
              !steps.isEmpty else { return false }
        print("OCQA_STATE:login_replay_started steps=\(steps.count)")
        waitForUIStability(timeout: 2.0)
        for (i, step) in steps.enumerated() {
            let action = (step["action"] as? String ?? "").lowercased()
            let target = step["target"] as? String ?? ""
            let value = (step["value"] as? String ?? "")
                .replacingOccurrences(of: "$TEST_EMAIL", with: email)
                .replacingOccurrences(of: "$TEST_PASSWORD", with: password)
            var status = "ok"
            switch action {
            case "type": status = sessionType(value, id: target) ? "ok" : "field_not_found"
            case "tap":  status = sessionTapById(target)
            case "wait":
                let ms = (step["timeoutMs"] as? Int) ?? 5000
                status = sessionWaitFor(target, timeoutMs: ms) ? "ok" : "timeout"
            default:     status = "unknown_action"
            }
            print("OCQA_ACTION:{\"type\":\"login_\(escapeJSON(action))\",\"target\":\"\(escapeJSON(target))\",\"step\":\(i + 1),\"status\":\"\(escapeJSON(status))\",\"reason\":\"login_replay\"}")
            waitForAnimationsToSettle()
        }
        print("OCQA_STATE:login_replay_done")
        return true
    }

    // MARK: - Flow replay (deterministic E2E tests)
    //
    // Replays a recorded/authored Flow (see docs/flows-architecture.md) step-by-step and checks its
    // assertions. Deterministic by construction: fresh launch, wait-for-stability between steps,
    // poll-with-timeout assertions (never instant-checks), and the same id→label→contains selector
    // resolution the session uses. Exact assertions gate pass/fail; `assert_ai` is opt-in and routed
    // host-side (skipped when no judge is configured, so the deterministic core runs everywhere).
    func testReplayFlow() {
        let flowJson = resolve("OCQA_FLOW_JSON")
        guard !flowJson.isEmpty,
              let data = flowJson.data(using: .utf8),
              let flow = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let steps = flow["steps"] as? [[String: Any]] else {
            print("OCQA_FLOW_RESULT:{\"passed\":false,\"total\":0,\"failed\":0,\"error\":\"no OCQA_FLOW_JSON with steps\"}")
            return
        }
        // Per-flow wait default (field issue #20): a splash that prefetches for ~8s makes the
        // fixed 6s wait_for fail on a healthy app. Steps may still override individually.
        let flowDefaultTimeoutMs = (flow["timeoutMs"] as? Int) ?? (flow["timeout"] as? Int) ?? 6000
        // `alerts: allow|dismiss` (TM-497). One-time system alerts — "Allow notifications", "You
        // have changed the icon" — appear on some runs and not others and belong to SpringBoard,
        // not the app, so without this they stop the flow dead on a screen nobody scripted.
        let alertMode = ((flow["alerts"] as? String) ?? "").lowercased()
        // XCTest runs teardown blocks even when a step aborts unexpectedly. Keep the final
        // visible frame inspectable for both successful and failing replays (public issue #26).
        addTeardownBlock { [self] in recordFlowScreenshot(name: "flow-final") }

        // Variable substitution: $TEST_EMAIL/$TEST_PASSWORD from creds, plus any OCQA_FLOW_VARS.
        var vars: [String: String] = ["TEST_EMAIL": resolve("OCQA_TEST_EMAIL", fallback: "test@example.com"),
                                      "TEST_PASSWORD": resolve("OCQA_TEST_PASSWORD", fallback: "TestPass123!")]
        if let vd = flow["vars"] as? [String: Any] {
            for (k, v) in vd { vars[k] = "\(v)" }
        }
        if let extra = (try? JSONSerialization.jsonObject(with: Data(resolve("OCQA_FLOW_VARS").utf8))) as? [String: Any] {
            for (k, v) in extra { vars[k] = "\(v)" }
        }
        let releaseContract = flow["releaseContract"] as? [String: Any]
        let contractName = releaseContract?["name"] as? String ?? ""
        let contractCriticality = releaseContract?["criticality"] as? String ?? ""
        let evidenceKind = contractName.isEmpty ? (flow["kind"] as? String ?? "flow") : "release-contract"
        func subst(_ s: String) -> String {
            var out = s
            for (k, v) in vars { out = out.replacingOccurrences(of: "$\(k)", with: v) }
            return out
        }

        // Continue from the screen the app is on, rather than restarting it. A demo is one
        // story told in several takes, and relaunching between them throws away the first ten
        // seconds of every recording (home screen, loading, sign-in) and makes each flow sign
        // in again (TM-498). `activate()` foregrounds a running app; `launch()` always restarts
        // one. setUp already activates when no launch arguments are configured, so this is the
        // line that was forcing the restart.
        let continueFromCurrentScreen = (flow["continue"] as? Bool ?? false) || resolve("OCQA_FLOW_CONTINUE") == "1"
        if continueFromCurrentScreen && app.state == .runningForeground {
            app.activate()
        } else {
            app.launch()
        }
        waitForUIStability(timeout: 3.0)
        let contractStart = contractName.isEmpty ? "" : " contract=\(escapeJSON(contractName))"
        print("OCQA_FLOW_RESULT:started total=\(steps.count) name=\(escapeJSON(flow["name"] as? String ?? "flow")) kind=\(evidenceKind)\(contractStart)")

        var failed = 0
        var executed = 0
        var aiIndex = 0
        // TM-497: every step says when it happened, in milliseconds from the flow's start, so a
        // recording can be cut by step name. The JavaScript runners have carried this since the
        // first half of the story; iOS has its own loop and did not, which meant the one platform
        // the demo videos are made on was the one platform whose steps had no times.
        //
        // Contiguous by construction: a step starts where the previous one ended, so its window
        // carries its own settling and waiting — the seconds an editor is looking for.
        let flowStartedAt = Date()
        print("OCQA_FLOW_CLOCK:{\"startedAtEpochMs\":\(Int(flowStartedAt.timeIntervalSince1970 * 1000))}")
        var stepStartMs = 0
        // TM-1464: when the last successful sign-in happened, so a "Save Password?" offer that
        // arrives late is declined before the steps that follow it rather than failing them.
        var lastLoginAt: Date? = nil
        for (i, raw) in steps.enumerated() {
            let idx = i + 1
            executed = idx
            let taskName = (raw["__tappTask"] as? [String: Any])?["name"] as? String ?? ""
            // A step is either {action: value} sugar or {action:..., target/value/...}. Normalize.
            let (action, step) = normalizeFlowStep(raw)
            noteNavigationTitle() // navigation history, so `back` can recognise its control
            let target = subst((step["target"] as? String) ?? "")
            let value = subst((step["value"] as? String) ?? "")
            let timeoutMs = (step["timeoutMs"] as? Int) ?? (step["timeout"] as? Int) ?? flowDefaultTimeoutMs
            var status = "pass"
            var detail = ""
            // Before the step, not after: an alert on screen is what makes the step fail.
            var alertNote = ""
            if alertMode == "allow" || alertMode == "dismiss", let pressed = handleSystemAlert(mode: alertMode) {
                alertNote = "a system alert was \(alertMode == "dismiss" ? "dismissed" : "allowed") first: pressed ‘\(escapeJSON(pressed))’"
            }
            if let at = lastLoginAt, Date().timeIntervalSince(at) < 20, let pressed = dismissPasswordSaveOffer() {
                let note = "iOS's offer to save the password was declined first: pressed ‘\(escapeJSON(pressed))’"
                alertNote = alertNote.isEmpty ? note : "\(alertNote); \(note)"
            }

            // A step that fails with iOS's "Save Password?" offer in front of it — whenever that
            // offer turns up, not only in the moments after a sign-in — declines it and runs once
            // more. Earlier fixes (TM-996, TM-1464) each watched one moment; this is the catch-all.
            var retriedPastPasswordOffer = false
            stepAttempt: while true {
            switch action {
            case "tap":
                var tapStatus = sessionTapById(target)
                // TM-686: the button really is on screen, it just belongs to SpringBoard.
                if tapStatus != "ok", let alertButton = systemAlertButton(labelled: target) {
                    alertButton.tap()
                    waitForUIStability(timeout: 1.5)
                    tapStatus = "ok"
                    detail = "‘\(escapeJSON(target))’ is a system alert's button, not the app's"
                }
                // TM-1464: a late "Save Password?" sheet over the control; decline it and tap again.
                if tapStatus != "ok", let pressed = dismissPasswordSaveOffer() {
                    let note = "iOS's offer to save the password was covering it and was declined: pressed ‘\(escapeJSON(pressed))’"
                    alertNote = alertNote.isEmpty ? note : "\(alertNote); \(note)"
                    tapStatus = sessionTapById(target)
                }
                status = tapStatus == "ok" ? "pass" : "fail"
                if status == "fail" {
                    // Name which of the three it was. "Disabled" in particular sends the
                    // author somewhere completely different from "not found": the control
                    // is right there, and something upstream in the flow has not satisfied
                    // whatever guards it.
                    switch tapStatus {
                    case "disabled":     detail = "‘\(target)’ is on screen but disabled — an earlier step has not met whatever enables it"
                    case "covered":      detail = "‘\(target)’ is on screen but sits under the tab bar, and scrolling did not clear it — a tap there would open a tab instead"
                    case "not_hittable": detail = "‘\(target)’ exists but could not be reached, even after dismissing the keyboard and scrolling"
                    case "ambiguous":    detail = lastAmbiguity
                    default:             detail = "could not find ‘\(target)’ on this screen"
                    }
                    let alertButtons = systemAlertButtonLabels()
                    if !alertButtons.isEmpty {
                        detail += " — a system alert is in the way, offering \(escapeJSON(alertButtons.joined(separator: ", "))); add `alerts: allow` or `alerts: dismiss` to the flow, or tap one of them"
                    }
                }
            case "type":
                status = sessionType(value, id: target.isEmpty ? nil : target) ? "pass" : "fail"
                if status == "fail" { detail = lastTypeFailure.isEmpty ? "no field ‘\(target)’ to type into" : lastTypeFailure }
            case "login":
                let email = subst((step["email"] as? String) ?? "$TEST_EMAIL")
                let password = subst((step["password"] as? String) ?? "$TEST_PASSWORD")
                let result = sessionLogin(email: email, password: password)
                status = result.status == "ok" ? "pass" : "fail"
                if status == "fail" {
                    detail = result.detail.isEmpty ? result.status : result.detail
                    // Firebase's "error accessing the keychain" on a simulator is stale keychain
                    // state, not bad credentials — name the one-line fix (field issue #21).
                    if detail.lowercased().contains("accessing the keychain") {
                        detail += " — simulator keychain is stale; `xcrun simctl erase <udid>` (or Device ▸ Erase All Content and Settings) usually fixes Firebase keychain errors"
                    }
                } else if let pressed = handleSystemAlert(mode: "dismiss") ?? dismissPasswordSaveOffer(within: 1.5) {
                    // TM-996: iOS's own "Save Password?" offer follows a real sign-in
                    // unpredictably — only some runs, regardless of the flow's own `alerts:`
                    // setting, since no flow author expects it. Checked here right after login
                    // succeeds, rather than asking every flow to anticipate it; TM-1464: and again
                    // before each step of the next 20 seconds, because on iOS 27 it can come later.
                    let loginAlertNote = "a system alert was dismissed after signing in: pressed ‘\(escapeJSON(pressed))’"
                    alertNote = alertNote.isEmpty ? loginAlertNote : "\(alertNote); \(loginAlertNote)"
                }
                if status == "pass" { lastLoginAt = Date() }
            case "swipe":
                switch target.lowercased() { case "down": app.swipeDown(); case "left": app.swipeLeft(); case "right": app.swipeRight(); default: app.swipeUp() }
            case "back":
                // Same rule as the session (#10): a back that did not navigate is a failed step,
                // not a silent pass — the rest of the Flow would otherwise run against the wrong
                // screen and fail somewhere unrelated.
                status = sessionBack() == "ok" ? "pass" : "fail"
                if status == "fail" { detail = "back did not navigate: no back control on this screen, or tapping it did not change the screen\(visibleLabelsHint())" }
            case "open_url":
                // A journey starting from an email link ("tap the sign-in link in your receipt")
                // opens it the way the system would hand it to the app under test — not a debug
                // hook or a shell wrapper that writes a token into the app's defaults before launch.
                if let url = URL(string: target), !target.isEmpty {
                    if #available(iOS 16.4, *) {
                        XCUIDevice.shared.system.open(url)
                        waitForUIStability(timeout: 1.5)
                        status = "pass"
                    } else {
                        status = "fail"
                        detail = "open_url needs iOS 16.4 or later on the simulator/device running this Flow"
                    }
                } else {
                    status = "fail"
                    detail = "‘\(target)’ is not a URL open_url can open"
                }
            case "wait":
                Thread.sleep(forTimeInterval: Double(timeoutMs) / 1000.0)
            case "wait_for":
                status = sessionWaitFor(target, timeoutMs: timeoutMs) ? "pass" : "fail"
                if status == "fail" { detail = "‘\(target)’ never appeared within \(timeoutMs)ms\(visibleLabelsHint())" }
            case "assert_screen":
                let ok = pollUntil(timeoutMs: timeoutMs) { (detectTitle(readUITree(app)) ?? "").caseInsensitiveCompare(value.isEmpty ? target : value) == .orderedSame }
                status = ok ? "pass" : "fail"
                if !ok { detail = "expected screen ‘\(value.isEmpty ? target : value)’, saw ‘\(detectTitle(readUITree(app)) ?? "?")’" }
            case "assert_exists":
                let ok = sessionWaitFor(target, timeoutMs: timeoutMs)
                status = ok ? "pass" : "fail"
                if !ok { detail = "‘\(target)’ not found\(visibleLabelsHint())" }
            case "assert_absent":
                waitForUIStability(timeout: 1.5)
                let present = elementPresent(target)
                status = present ? "fail" : "pass"
                if present { detail = "‘\(target)’ was present but should be absent" }
            case "assert_text":
                let of = subst((step["of"] as? String) ?? target)
                let needle = subst((step["contains"] as? String) ?? value)
                let ok = pollUntil(timeoutMs: timeoutMs) { elementTextContains(of, needle) }
                status = ok ? "pass" : "fail"
                if !ok { detail = "‘\(of)’ did not contain ‘\(needle)’" }
            case "assert_ai":
                aiIndex += 1
                let claim = value.isEmpty ? target : value
                let (aiStatus, aiDetail) = judgeWithAI(index: aiIndex, claim: claim)
                status = aiStatus; detail = aiDetail
            default:
                status = "fail"; detail = "unknown action ‘\(action)’"
            }
            if status == "fail", !retriedPastPasswordOffer,
               ["tap", "type", "wait_for", "assert_exists", "assert_screen", "assert_text"].contains(action),
               let pressed = dismissPasswordSaveOffer() {
                retriedPastPasswordOffer = true
                let note = "iOS's offer to save the password was in the way and was declined: pressed ‘\(escapeJSON(pressed))’; the step ran again"
                alertNote = alertNote.isEmpty ? note : "\(alertNote); \(note)"
                status = "pass"; detail = ""
                continue stepAttempt
            }
            break stepAttempt
            }

            // A step the author marked optional reports what it did not find, and the run carries
            // on — as on web, Android and macOS (flow-runtime.js isOptionalStep). iOS ignored the
            // key, so a flow could neither wait for a sometimes-there screen nor skip it (TM-1464).
            if status == "fail" && isOptionalFlowStep(step) {
                status = "skip"
                detail = "optional — \(detail)"
            }

            // App-death is a hard failure for any step (real crash during the flow).
            if app.state != .runningForeground && action != "assert_absent" {
                status = "fail"; detail = "app left the foreground (crash?) during ‘\(action)’"
            }

            let isAssert = action.hasPrefix("assert_")
            let taskEvidence = taskName.isEmpty ? "" : ",\"task\":\"\(escapeJSON(taskName))\""
            let contractEvidence = contractName.isEmpty ? "" : ",\"contract\":\"\(escapeJSON(contractName))\""
            // Kept whatever the step then did: the first version wrote it into `detail` and the
            // tap-failure branch overwrote it, so a run that handled an alert and then failed said
            // nothing about the alert at all.
            if !alertNote.isEmpty { detail = detail.isEmpty ? alertNote : "\(alertNote); \(detail)" }
            let stepEndMs = Int(Date().timeIntervalSince(flowStartedAt) * 1000)
            print("OCQA_FLOW_STEP:{\"index\":\(idx),\"action\":\"\(escapeJSON(action))\",\"target\":\"\(escapeJSON(target.isEmpty ? value : target))\",\"assert\":\(isAssert),\"status\":\"\(status)\",\"detail\":\"\(escapeJSON(detail))\",\"startMs\":\(stepStartMs),\"endMs\":\(stepEndMs)\(taskEvidence)\(contractEvidence)}")
            stepStartMs = stepEndMs
            if status == "fail" {
                failed += 1
                // Web and Android flows write flow-failure-N.png next to the log; iOS buried the
                // evidence in the .xcresult, so seeing the failing screen needed a second run
                // (field issue #8). Write the same file, and keep the XCTest attachment too.
                recordFlowScreenshot(name: "flow-failure-\(idx)")
                // A failed step surfaces as a finding, with the same shape QA findings use.
                let screen = detectTitle(readUITree(app)) ?? "Unknown"
                print("OCQA_ISSUE:{\"type\":\"flow_assertion_failed\",\"severity\":\"high\",\"title\":\"\(escapeJSON("Step \(idx) (\(action)) failed: \(detail)"))\",\"screen\":\"\(escapeJSON(screen))\",\"step\":\(idx)}")
                // Stop on the first failure by default — later steps assume earlier ones succeeded.
                if (flow["continueOnFailure"] as? Bool) != true { break }
            }
            waitForAnimationsToSettle()
        }

        let contractResult = contractName.isEmpty ? "" : ",\"contract\":\"\(escapeJSON(contractName))\",\"criticality\":\"\(escapeJSON(contractCriticality))\""
        print("OCQA_FLOW_RESULT:{\"passed\":\(failed == 0),\"name\":\"\(escapeJSON(flow["name"] as? String ?? "flow"))\",\"kind\":\"\(escapeJSON(evidenceKind))\"\(contractResult),\"total\":\(steps.count),\"executed\":\(executed),\"failed\":\(failed)}")
        if failed > 0 { XCTFail("Flow had \(failed) failed step(s)") }
    }

    private func recordFlowScreenshot(name: String) {
        // Screen capture also works after an app crash and includes system sheets covering it.
        let shot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name.replacingOccurrences(of: "-", with: "_")
        attachment.lifetime = .keepAlways
        add(attachment)
        let evidenceDir = resolve("OCQA_FLOW_EVIDENCE_DIR")
        // A real iPhone cannot write to the Mac; run-flow.sh copies the attachment above out of
        // the result bundle into the same folder instead.
        guard !evidenceDir.isEmpty, !ocqaOnDevice else { return }
        do {
            let directory = URL(fileURLWithPath: evidenceDir)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try shot.pngRepresentation.write(to: directory.appendingPathComponent("\(name).png"), options: .atomic)
        } catch {
            print("OCQA_EVIDENCE_WARNING:Could not write \(name).png: \(error.localizedDescription); screenshot retained in result.xcresult")
        }
    }

    /// Accepts both sugar (`{ tap: "Sign In" }`) and explicit (`{ action: "tap", target: "Sign In" }`).
    /// `optional: true` (or the string "true"), the same reading as flow-runtime.js `isOptionalStep`.
    private func isOptionalFlowStep(_ step: [String: Any]) -> Bool {
        if let b = step["optional"] as? Bool { return b }
        if let s = step["optional"] as? String { return s.lowercased() == "true" }
        return false
    }

    private func normalizeFlowStep(_ raw: [String: Any]) -> (String, [String: Any]) {
        if let action = raw["action"] as? String { return (action.lowercased(), raw) }
        // Sugar: the single key is the action; a string value is target, an object is the params.
        for (k, v) in raw where !k.hasPrefix("__") {
            if let s = v as? String { return (k.lowercased(), ["target": s, "value": s]) }
            if let o = v as? [String: Any] {
                var params = o
                // map {field:} → target for type steps
                if let f = o["field"] as? String, params["target"] == nil { params["target"] = f }
                return (k.lowercased(), params)
            }
            return (k.lowercased(), [:])
        }
        return ("noop", [:])
    }

    private func pollUntil(timeoutMs: Int, _ cond: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000.0)
        repeat { if cond() { return true }; Thread.sleep(forTimeInterval: 0.25) } while Date() < deadline
        return false
    }

    private func elementPresent(_ target: String) -> Bool {
        guard !target.isEmpty else { return false }
        let queries: [XCUIElementQuery] = [app.buttons, app.staticTexts, app.cells, app.links, app.switches, app.textFields, app.otherElements]
        for q in queries where q.byText(target).exists { return true }
        return app.descendants(matching: .any).matching(NSPredicate(format: "identifier == %@ OR label == %@ OR label CONTAINS[c] %@", target, target, target)).firstMatch.exists
    }

    private func elementTextContains(_ of: String, _ needle: String) -> Bool {
        let lc = needle.lowercased()
        for el in readUITree(app) {
            let id = el.identifier.trimmingCharacters(in: .whitespaces)
            let label = el.label.trimmingCharacters(in: .whitespaces)
            if id == of || label == of || label.lowercased().contains(of.lowercased()) {
                if el.value.lowercased().contains(lc) || el.label.lowercased().contains(lc) { return true }
            }
        }
        return false
    }

    /// Routes an `assert_ai` claim to a host-side judge over a file channel (same pattern as vision
    /// escalation). No judge configured ⇒ skipped (not failed), so deterministic flows run anywhere.
    private func judgeWithAI(index: Int, claim: String) -> (String, String) {
        let responsePath = resolve("OCQA_FLOW_AI_RESPONSE_PATH")
        let imageDir = resolve("OCQA_FLOW_AI_IMAGE_DIR")
        guard !responsePath.isEmpty, !imageDir.isEmpty else { return ("skip", "no AI judge configured") }
        try? FileManager.default.createDirectory(atPath: imageDir, withIntermediateDirectories: true)
        let imagePath = (imageDir as NSString).appendingPathComponent("assert-\(index).png")
        guard (try? app.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: imagePath))) != nil else { return ("skip", "screenshot failed") }
        try? FileManager.default.removeItem(atPath: responsePath)
        print("OCQA_FLOW_AI_QUERY:{\"index\":\(index),\"claim\":\"\(escapeJSON(claim))\",\"image\":\"\(escapeJSON(imagePath))\"}")
        let deadline = Date().addingTimeInterval(60)
        while Date() < deadline {
            Thread.sleep(forTimeInterval: 0.4)
            guard let data = try? Data(contentsOf: URL(fileURLWithPath: responsePath)),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  (obj["index"] as? Int) == index else { continue }
            let pass = (obj["pass"] as? Bool) ?? false
            return (pass ? "pass" : "fail", (obj["reason"] as? String) ?? "")
        }
        return ("skip", "AI judge timed out")
    }

    // MARK: - Full Autonomous Exploration

    func testAutonomousExploration() {
        // Autonomous QA is a controlled-state run, not a continuation of whichever screen a
        // developer or previous Tapp invocation left foregrounded. setUp deliberately activates
        // for the single-action/session utilities; reset this full run explicitly and forward the
        // same launch configuration used by deterministic replay.
        if !targetBundleId.isEmpty { app.terminate() }
        app.launchArguments = appLaunchArgs
        app.launchEnvironment = appLaunchEnv
        app.launch()
        _ = app.wait(for: .runningForeground, timeout: 10)

        let maxActions = self.maxActions
        let timeoutSeconds = Double(self.timeoutSeconds)
        var inputOverrides = (config["OCQA_INPUT_OVERRIDES"] as? [String: String]) ?? [:]

        // (Crash safety net registered in setUp — covers launch-phase and mid-run deaths.)

        var visitedStates = Set<String>()
        var stateTransitions: [(from: String, to: String, action: String)] = []
        var actionCounts: [String: Int] = [:]
        var stateActionCounts: [String: Int] = [:] // "stateHash|actionKey" -> count
        // "screenTitle|actionKey" of text fields we've typed into — SCREEN-scoped because anonymous
        // action keys (position buckets) collide across screens (login Password and signup Confirm
        // Password landed in the same bucket, wrongly marking the latter "filled"). Drives
        // form-completion steering's unfilled check; membership is permanent per run (termination).
        var typedFieldKeys = Set<String>()
        // Screens where the one-shot stuck-escape dismiss has already been tried.
        var stuckDismissTried = Set<String>()
        // Trap escapes: a screen whose back/dismiss controls are all dead (e.g. a broken custom
        // Back button with the system gesture disabled) would otherwise strand the WHOLE remaining
        // budget. A relaunch always returns to the root; capped so a relaunch-loop can't eat the run.
        var relaunchEscapesUsed = 0
        var actionCooldownUntilStep: [String: Int] = [:] // actionKey -> next allowed step
        var lastActionKey: String?
        var lastActionFromStateHash: String?
        var previousStateHash: String?
        var repeatedStateCount = 0
        var actionCount = 0
        var issues: [(type: String, severity: String, title: String, desc: String)] = []
        /// De-dupes high-impact findings (failed submits, dead controls) so each is reported once.
        var reportedIssueKeys = Set<String>()
        /// Per-screen scroll-to-discover state — reveals below-the-fold content so off-screen
        /// controls (and the issues on them) are actually reached.
        var screenScrollDepth: [String: Int] = [:]
        var screenScrolledToBottom = Set<String>()
        var screenTitles: [String: String] = [:] // hash -> title
        /// Tracks element keys that appear in multiple distinct screen hashes — likely persistent nav
        var elementScreenPresence: [String: Set<String>] = [:]
        var totalDistinctStates = 0
        var recentStateHashes: [String] = []
        var recentScreenTitles: [String] = []
        var actionsSinceNewState = 0
        var sameScreenStreak = 0
        var screenTextEntryCount: [String: Int] = [:]
        /// Screen title -> count of submits that left us on the same screen (failed login/form)
        var failedSubmits: [String: Int] = [:]
        /// Set once any sign-in (a submit on a screen with a password field) navigates the user
        /// forward. Suppresses false "auth failed" / loop / unresponsive findings when the explorer
        /// later re-pokes the login form (e.g. after tapping Sign Out).
        var authSucceeded = false
        /// Per-screen-title visit count — drives "don't revisit explored screens" logic
        var screenVisitCount: [String: Int] = [:]
        /// Per-screen-title set of action keys already tried — never repeat an action on the same screen
        var screenActionsTried: [String: Set<String>] = [:]
        /// Remembered transitions: "fromTitle|actionKey" -> destination screen title
        var knownTransitions: [String: String] = [:]
        /// Affordance fingerprint of the destination reached by "fromTitle|actionKey" — the set of
        /// interactable-element labels on the destination screen. Used for template-sibling detection.
        var destFingerprint: [String: String] = [:]
        /// Per hub title: affordance fingerprint -> the distinct action keys that led to it. A hub
        /// with any fingerprint reached by >= 2 keys is a repeating template list (e.g. a list of
        /// structurally-identical detail screens), so its remaining siblings can be deferred.
        var hubKeysByFingerprint: [String: [String: Set<String>]] = [:]
        /// Set after performing an action; resolved on next iteration to populate knownTransitions
        var pendingTransitionFrom: (title: String, actionKey: String, hash: String)? = nil
        /// Tracks which tab bar position (0-4) to try next for rotation
        var nextTabRotation = 0
        /// Count of distinct screen titles discovered so far
        var knownScreenTitles = Set<String>()
        /// Step at which we last forced a tab switch
        var lastTabSwitchStep = 0
        /// Tab-bar tabs already visited by the guaranteed early sweep (by label, or position for
        /// unlabeled tabs). See the "Guaranteed tab sweep" block in the main loop.
        var sweptTabLabels = Set<String>()
        /// Sweep lifecycle: done stops the per-iteration tab-bar query entirely (it costs an XCUI
        /// query per iteration); attempts bounds how long a no-tab-bar app keeps paying for it.
        var tabSweepDone = false
        var tabSweepAttempts = 0
        let startTime = Date()

        // ---- Interactive mid-run input ----
        // When the host enables it, the harness pauses on the first screen with input fields and
        // waits for the user to supply values (written to OCQA_INPUT_RESPONSE_PATH). Time spent
        // blocked here is tracked in `totalWaitSeconds` and excluded from the exploration timeout.
        var totalWaitSeconds = 0.0
        var promptedScreens = Set<String>()
        var dontAskAgain = false
        var interactiveInputEnabled = resolve("OCQA_INTERACTIVE_INPUT") == "1"
        let inputResponsePath = ocqaChannelPath(resolve("OCQA_INPUT_RESPONSE_PATH"))
        let inputWaitTimeout = Double(resolve("OCQA_INPUT_WAIT_TIMEOUT", fallback: "30")) ?? 30

        // ---- In-loop vision escalation (opt-in, off by default) ----
        // When the a11y tree goes blank/stuck the structural explorer is out of moves. If the host
        // enabled it, screenshot the screen and ask the host's vision model for the single next tap
        // (normalized coords) or gesture — the model call stays HOST-side; the harness only requests
        // via OCQA_VISION_QUERY and executes the reply. Budgeted so cost/latency stay bounded.
        let visionEscalationEnabled = resolve("OCQA_VISION_ESCALATION") == "1"
        let visionResponsePath = resolve("OCQA_VISION_RESPONSE_PATH")
        let visionImageDir = resolve("OCQA_VISION_IMAGE_DIR")
        let visionEscalationBudget = Int(resolve("OCQA_VISION_BUDGET", fallback: "4")) ?? 4
        let visionWaitTimeout = Double(resolve("OCQA_VISION_WAIT_TIMEOUT", fallback: "60")) ?? 60
        var visionEscalationsUsed = 0

        if !targetBundleId.isEmpty {
            app.activate()
        } else {
            app.launch()
        }

        // Wait for app to settle before the first capture. Uses waitForUIStability (requires TWO
        // consecutive stable element-count reads, not one) — the same check testReplayFlow uses on
        // launch. A single-stable-read check can break mid-animation for a launch-time `.sheet`
        // (e.g. a "Get Started" welcome sheet over a TabView): the sheet's own nav bar isn't in the
        // tree yet, so the first capture reads the screen underneath instead of the sheet, and
        // grounding/replay disagree on the entry screen. Requiring two consecutive stable reads
        // reliably lands after the presentation animation finishes.
        _ = app.descendants(matching: .any).firstMatch.waitForExistence(timeout: 3)
        _ = waitForUIStability(timeout: 2.0)

        signalSettledVisualReady()

        print("OCQA_STATE:exploration_started max_actions=\(maxActions)")

        let testEmail = resolve("OCQA_TEST_EMAIL")
        let testPassword = resolve("OCQA_TEST_PASSWORD")
        // Presence only: never print, persist, or expose credential values. Report rebuilding
        // needs this durable marker to distinguish "not supplied" from "supplied but unused".
        // Decided by what actually reached the run config, not by a separate flag the run config
        // never carried (feedback #3: every iOS run reported credentialsProvided=false).
        if resolve("OCQA_CREDENTIALS_EXPLICIT") == "1" || !testEmail.isEmpty || !testPassword.isEmpty {
            print("OCQA_STATE:credentials_supplied")
        }
        // Capture conditions shared by every screenshot in this run, so a baseline diff across a
        // different device/scale is visibly a layout comparison (feedback #5: iOS reports carried
        // captureContext: null while the changelog promised it).
        do {
            let env = ProcessInfo.processInfo.environment
            let device = env["SIMULATOR_DEVICE_NAME"] ?? env["SIMULATOR_MODEL_IDENTIFIER"] ?? "iOS Simulator"
            let bounds = app.windows.firstMatch.exists ? app.windows.firstMatch.frame : app.frame
            let scale = UIScreen.main.scale
            print("OCQA_CONTEXT:{\"device\":\"\(escapeJSON(device))\",\"viewport\":{\"width\":\(Int(bounds.width.rounded())),\"height\":\(Int(bounds.height.rounded()))},\"deviceScaleFactor\":\(scale)}")
        }

        // --- Explicit login replay (config-driven): a recorded type/tap/wait sequence for custom
        // login UIs the heuristic preamble below can't parse. When configured it takes precedence. ---
        let ranExplicitLogin = executeLoginSteps(resolve("OCQA_LOGIN_STEPS"), email: testEmail, password: testPassword)

        // --- Login preamble: if credentials are provided and login fields are visible, log in first ---
        if !ranExplicitLogin, !testEmail.isEmpty, !testPassword.isEmpty {
            waitForUIStability(timeout: 2.0) // let app fully settle
            var allTextFields = app.textFields.allElementsBoundByIndex.filter { $0.exists && $0.frame.width > 0 }
            var allSecureFields = app.secureTextFields.allElementsBoundByIndex.filter { $0.exists && $0.frame.width > 0 }

            if allSecureFields.count > 1 {
                let existingAccountLabels = ["Back to login", "Back to Login", "Already have an account?", "Sign in instead", "Log in instead"]
                for label in existingAccountLabels {
                    let control = app.buttons.byText(label).exists ? app.buttons.byText(label) : app.staticTexts.byText(label)
                    if control.exists && control.isHittable {
                        control.tap()
                        print("OCQA_STATE:login_preamble_switched_from_signup")
                        Thread.sleep(forTimeInterval: 0.8)
                        waitForUIStability(timeout: 2.0)
                        allTextFields = app.textFields.allElementsBoundByIndex.filter { $0.exists && $0.frame.width > 0 }
                        allSecureFields = app.secureTextFields.allElementsBoundByIndex.filter { $0.exists && $0.frame.width > 0 }
                        break
                    }
                }
            }
            print("OCQA_STATE:login_preamble_fields textFields=\(allTextFields.count) secureFields=\(allSecureFields.count)")

            let emailField = allTextFields.first { f in
                let hint = (f.identifier + " " + (f.placeholderValue ?? "") + " " + f.label).lowercased()
                return hint.contains("email") || hint.contains("e-mail")
            } ?? (allSecureFields.count > 0 ? allTextFields.first : nil)

            let passwordField = allSecureFields.first
                ?? allTextFields.first { f in
                    let hint = (f.identifier + " " + (f.placeholderValue ?? "") + " " + f.label).lowercased()
                    return hint.contains("password") || hint.contains("passcode")
                }

            if let emailF = emailField, emailF.exists, let passF = passwordField, passF.exists {
                // ---- Pause-first at credential surfaces (attended runs must never get surprise
                // typing). When the host wired interactive input, ask BEFORE the preamble types:
                // the prompt shows the known email as its default; Submit overrides the values,
                // Skip skips login entirely, Use-defaults or a 30s timeout (unattended run)
                // proceeds with the configured credentials — the old silent behavior becomes the
                // fallback, not the default.
                var preambleEmail = testEmail
                var preamblePassword = testPassword
                var skipPreambleLogin = false
                if interactiveInputEnabled, !inputResponsePath.isEmpty {
                    let navTitle = app.navigationBars.firstMatch.exists ? app.navigationBars.firstMatch.identifier : ""
                    let promptScreen = navTitle.isEmpty ? "Sign In" : navTitle
                    let emailKey = emailF.identifier.isEmpty ? "email" : emailF.identifier
                    let passKey = passF.identifier.isEmpty ? "password" : passF.identifier
                    let descriptors = [
                        InputDescriptor(key: emailKey, label: "Email", secure: false, placeholder: emailF.placeholderValue ?? ""),
                        InputDescriptor(key: passKey, label: "Password", secure: true, placeholder: passF.placeholderValue ?? ""),
                    ]
                    promptedScreens.insert(normalizeKey(promptScreen)) // don't re-ask in the main loop
                    let action = awaitInteractiveInput(
                        requestId: UUID().uuidString,
                        screenTitle: promptScreen,
                        descriptors: descriptors,
                        responsePath: inputResponsePath,
                        waitTimeout: inputWaitTimeout,
                        overrides: &inputOverrides,
                        totalWaitSeconds: &totalWaitSeconds,
                        dontAskAgain: &dontAskAgain,
                        interactiveEnabled: &interactiveInputEnabled
                    )
                    if action == "skip" {
                        skipPreambleLogin = true
                        print("OCQA_STATE:login_preamble_skipped_by_user")
                    } else if action == "submit" {
                        let screenKey = normalizeKey(promptScreen)
                        if let v = inputOverrides["screen:\(screenKey)|\(emailKey)"] ?? inputOverrides[emailKey], !v.isEmpty {
                            preambleEmail = v
                        }
                        if let v = inputOverrides["screen:\(screenKey)|\(passKey)"] ?? inputOverrides[passKey], !v.isEmpty {
                            preamblePassword = v
                        }
                    } // "defaults" / "dont_ask" / "timeout" → proceed with the configured creds
                }

                if !skipPreambleLogin {
                print("OCQA_STATE:login_preamble_attempting")
                emailF.tap()
                Thread.sleep(forTimeInterval: 0.3)
                emailF.typeText(preambleEmail)
                Thread.sleep(forTimeInterval: 0.3)

                passF.tap()
                Thread.sleep(forTimeInterval: 0.3)
                passF.typeText(preamblePassword)
                Thread.sleep(forTimeInterval: 0.3)

                // Dismiss keyboard
                let keyboard = app.keyboards.firstMatch
                if keyboard.exists {
                    let aboveKeyboard = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
                    aboveKeyboard.tap()
                    Thread.sleep(forTimeInterval: 0.3)
                }

                // Find and tap login/sign-in button
                let loginLabels = ["Log In", "Login", "Sign In", "Sign in", "log in", "LOG IN", "SIGN IN"]
                var tappedLogin = false
                for label in loginLabels {
                    let btn = app.buttons.byText(label)
                    if btn.exists && btn.isHittable {
                        btn.tap()
                        tappedLogin = true
                        break
                    }
                    let st = app.staticTexts.byText(label)
                    if st.exists && st.isHittable {
                        st.tap()
                        tappedLogin = true
                        break
                    }
                }
                if tappedLogin {
                    print("OCQA_STATE:login_preamble_submitted")
                    Thread.sleep(forTimeInterval: 2.0)
                    waitForUIStability(timeout: 4.0)
                } else {
                    // Two-step auth: try entering email + tapping Continue, then handle password on next screen
                    let continueLabels = ["Continue", "Next", "Submit", "Proceed", "Get Started"]
                    var tappedContinue = false
                    for label in continueLabels {
                        let btn = app.buttons.byText(label)
                        if btn.exists && btn.isHittable {
                            btn.tap()
                            tappedContinue = true
                            break
                        }
                    }
                    if tappedContinue {
                        print("OCQA_STATE:login_preamble_continue_tapped")
                        Thread.sleep(forTimeInterval: 1.5)
                        // Now look for password field on the next screen
                        let passFieldAfter = app.secureTextFields.firstMatch
                        if passFieldAfter.exists {
                            passFieldAfter.tap()
                            Thread.sleep(forTimeInterval: 0.3)
                            passFieldAfter.typeText(preamblePassword)
                            Thread.sleep(forTimeInterval: 0.3)
                            for label in loginLabels + continueLabels {
                                let btn = app.buttons.byText(label)
                                if btn.exists && btn.isHittable {
                                    btn.tap()
                                    print("OCQA_STATE:login_preamble_two_step_submitted")
                                    Thread.sleep(forTimeInterval: 2.0)
                                    waitForUIStability(timeout: 4.0)
                                    break
                                }
                            }
                        }
                    } else {
                        print("OCQA_STATE:login_preamble_no_submit_button")
                    }
                }

                // OTP / verification code step — look for numeric code fields after login submission
                Thread.sleep(forTimeInterval: 0.5)
                let otpLabels = ["code", "otp", "verification", "passcode", "one-time", "pin"]
                let otpCandidate = app.textFields.allElementsBoundByIndex.first { f in
                    let hint = (f.identifier + " " + (f.placeholderValue ?? "") + " " + f.label).lowercased()
                    return otpLabels.contains { hint.contains($0) }
                }
                if let otpField = otpCandidate, otpField.exists, otpField.isHittable {
                    let testOTP = resolve("OCQA_TEST_OTP", fallback: "123456")
                    otpField.tap()
                    Thread.sleep(forTimeInterval: 0.3)
                    otpField.typeText(testOTP)
                    print("OCQA_STATE:otp_entered")
                    Thread.sleep(forTimeInterval: 0.3)
                    for label in ["Verify", "Continue", "Submit", "Confirm"] {
                        let btn = app.buttons.byText(label)
                        if btn.exists && btn.isHittable { btn.tap(); break }
                    }
                    Thread.sleep(forTimeInterval: 2.0)
                }
                } // !skipPreambleLogin
            }
        }

        // Early-death guard: an app that dies at launch or during the login preamble must
        // surface as a CRITICAL crash finding — not as an XCTest "Failed to resolve query"
        // error with zero markers (which reports 0 findings and, against a baseline, would
        // sail through a regression gate). Found via corpus bug-seeding: a state-restoring
        // app that crashes in its restored screen dies here, before the loop's crash checks.
        if app.state != .runningForeground {
            _ = app.wait(for: .runningForeground, timeout: 5)
        }
        if app.state != .runningForeground {
            print("OCQA_ISSUE:{\"type\":\"crash\",\"severity\":\"critical\",\"title\":\"App crashed at launch/startup\",\"screen\":\"Launch\",\"step\":0}")
            didEmitComplete = true
            print("OCQA_COMPLETE:{\"actions\":0,\"states\":0,\"issues\":1,\"screens\":\"\",\"outcome\":\"crash_at_launch\"}")
            return
        }

        // Dismiss an observed system alert directly. A blind app.tap() here used to press
        // whichever app control occupied the center BEFORE the first screen was recorded,
        // so the explorer could then flag its own second tap as unresponsive (issue #27).
        let startupAlert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
        if startupAlert.exists {
            for label in ["Allow While Using App", "Allow Once", "OK", "Allow", "Don't Allow"] {
                let button = startupAlert.buttons.byText(label)
                if button.exists && button.isHittable {
                    button.tap()
                    waitForAnimationsToSettle()
                    break
                }
            }
        }

        // Record the TRUE initial screen (e.g. a "Get Started" welcome sheet) before
        // navigateToRootScreen() below auto-dismisses it. Without this, grounding (AI-generate,
        // coverage) never sees the app's real launch screen or its dismiss control (e.g. "Continue")
        // — it only sees the post-dismiss root ("Dashboard") — while a fresh replay of a
        // Flow (no auto-dismiss there; see testReplayFlow) DOES see the undismissed sheet, so a
        // generated flow's first assertion mismatched. Emitting it here as a normal OCQA_STATE makes
        // it the grounding's startScreen with its real tap targets, same shape a recorded Flow sees.
        let initialElements = readUITree(app)
        let initialTitle = detectTitle(initialElements) ?? "Unknown"
        let initialInputs = detectInputDescriptors(in: initialElements)
        let initialInteractable = initialElements.filter { $0.isEnabled && isInteractable($0.type) }
        let initialRole = classifyScreenRole(title: initialTitle, elements: initialElements, inputs: initialInputs, interactable: initialInteractable)
        let initialSummary = describeScreen(title: initialTitle, role: initialRole, elements: initialElements, inputs: initialInputs, interactable: initialInteractable)
        let initialAtext = visionTextInventory(initialElements).map { "\"\(escapeJSON($0))\"" }.joined(separator: ",")
        let initialInputJson = initialInputs.map { descriptor in
            "{\"key\":\"\(escapeJSON(descriptor.key))\",\"label\":\"\(escapeJSON(descriptor.label))\",\"secure\":\(descriptor.secure ? "true" : "false"),\"placeholder\":\"\(escapeJSON(descriptor.placeholder))\"}"
        }.joined(separator: ",")
        let initialControlsJson = mapControlsJSON(initialElements)
        print("OCQA_STATE:{\"screen\":\"\(escapeJSON(initialTitle))\",\"hash\":\"\(computeHash(initialElements))\",\"elements\":\(initialElements.count),\"action\":0,\"role\":\"\(escapeJSON(initialRole))\",\"summary\":\"\(escapeJSON(initialSummary))\",\"settled\":\(isScreenSettled() ? "true" : "false"),\"atext\":[\(initialAtext)],\"inputs\":[\(initialInputJson)],\"controls\":[\(initialControlsJson)]}")

        // The launch surface is real evidence even when root normalization immediately dismisses
        // it. Attach it before the first action so the HTML report's "every screen explored" claim
        // includes onboarding/login sheets rather than beginning at the post-dismiss destination.
        let initialScreenshot = app.screenshot()
        let initialAttachment = XCTAttachment(screenshot: initialScreenshot)
        initialAttachment.name = "state_0_\(initialTitle.replacingOccurrences(of: " ", with: "_"))"
        initialAttachment.lifetime = .keepAlways
        add(initialAttachment)

        navigateToRootScreen(actionCount: &actionCount)

        // The first state is the true customer launch surface. Directed replay begins after
        // deterministic root normalization, so persist that separate navigation anchor in the
        // shared UI Map instead of pretending onboarding was skipped by a graph edge.
        let navigationRootElements = readUITree(app)
        let navigationRootTitle = detectTitle(navigationRootElements) ?? "Unknown"
        let navigationRootInputs = detectInputDescriptors(in: navigationRootElements)
        let navigationRootInteractable = navigationRootElements.filter { $0.isEnabled && isInteractable($0.type) }
        let navigationRootRole = classifyScreenRole(title: navigationRootTitle, elements: navigationRootElements, inputs: navigationRootInputs, interactable: navigationRootInteractable)
        let navigationRootControls = mapControlsJSON(navigationRootElements)
        print("OCQA_NAVIGATION_ROOT:{\"screen\":\"\(escapeJSON(navigationRootTitle))\",\"role\":\"\(escapeJSON(navigationRootRole))\",\"controls\":[\(navigationRootControls)]}")

        // ---- Directed (targeted) exploration ----
        // Beeline from the root to the requested screen as fast as possible by following the route
        // (control labels learned from prior runs), then fall into the normal loop to explore from
        // there. Tab rotation is disabled below in directed mode so we stay in the target's area.
        if !targetScreen.isEmpty {
            beelineToTarget(target: targetScreen, route: route, actionCount: &actionCount, maxActions: maxActions)
        }

        // Honest stop accounting: "action-budget" only survives when the while-condition itself
        // ends the loop; every break records what actually stopped exploration so the report can
        // say "navigation-trap" or "frontier-drained" instead of blessing a 15/20 run "completed".
        var explorationStopCause = "action-budget"
        var leftAppObservations = 0
        // A loop the EXPLORER created by going back is its own traversal strategy, not an app
        // defect (field issue #9: "Personal Info ↔ back" filed as a finding). Remember when we
        // last navigated backwards so the loop detector can tell the two apart.
        var lastExplorerBackStep = -99
        var systemSurfaceEscapes = 0
        while actionCount < maxActions {
            // Subtract time spent paused for interactive input so human typing never eats the budget.
            if Date().timeIntervalSince(startTime) - totalWaitSeconds > timeoutSeconds {
                print("OCQA_STATE:timeout_reached")
                explorationStopCause = "time-budget"
                break
            }

            // ---- Tab rotation: move to a new tab only once the current tab has gone STALE ----
            // (≥ tabRotationInterval actions on this tab AND a short drought of new screens). This
            // lets the explorer fully exhaust a tab's screens — including nested NavigationLinks —
            // before wandering off, which improves real coverage and makes deep screens reliably
            // reachable. The previous fixed-interval rotation (plus an early warmup sweep) abandoned
            // rich screens before their links were visited.
            let tabRotationInterval = 6
            if targetScreen.isEmpty   // directed mode stays in the target's area — no tab rotation
                && actionCount > 0
                && (actionCount - lastTabSwitchStep) >= tabRotationInterval
                && actionsSinceNewState >= 3
                && nextTabRotation < 5 {
                let rotationElements = readUITree(app).filter { $0.isEnabled && $0.isHittable && isInteractable($0.type) }
                guard hasVisibleGlobalNavigation(rotationElements, screenBounds: screenBounds) else {
                    lastTabSwitchStep = actionCount
                    continue
                }
                // Skip position 0 (home tab) since we usually start there — try other tabs first
                let rotationOrder = [1, 2, 3, 4, 0]
                if nextTabRotation < rotationOrder.count {
                    let tabIdx = rotationOrder[nextTabRotation]
                    // First go back to root of current tab
                    for _ in 0..<5 {
                        if tryGoBack() {
                            Thread.sleep(forTimeInterval: 0.3)
                        } else {
                            break
                        }
                    }
                    tapTab(atRotationIndex: tabIdx)
                    nextTabRotation += 1
                    lastTabSwitchStep = actionCount
                    actionCount += 1
                    print("OCQA_ACTION:{\"type\":\"tab_rotation\",\"tab_index\":\(tabIdx),\"step\":\(actionCount),\"narrative\":\"\(escapeJSON(recoveryNarrative("tab_rotation", screen: "")))\"}")
                    Thread.sleep(forTimeInterval: 0.5)
                    emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                    continue
                }
            }

            // ---- Left-app handoff: an observation, not a defect ----
            // A tapped control can legitimately hand the user to a system surface or another
            // app (mail composer, Settings, App Store, share sheet). Without this check the
            // next tree read sees a backgrounded app, titles the screen "Unknown", and the
            // hang/blank detectors file false HIGH findings (field report № 6 #26). Record
            // the handoff against the action that caused it, come back, and keep exploring.
            if app.state != .runningForeground {
                leftAppObservations += 1
                let causeAction = pendingTransitionFrom?.actionKey ?? "previous action"
                let causeScreen = pendingTransitionFrom?.title ?? "Unknown"
                print("OCQA_ACTION:{\"type\":\"left_app\",\"target\":\"\(escapeJSON(causeAction))\",\"screen\":\"\(escapeJSON(causeScreen))\",\"step\":\(actionCount),\"narrative\":\"\(escapeJSON("'\(causeAction)' handed off to a system surface or another app — returning to the app under test."))\"}")
                pendingTransitionFrom = nil
                app.activate()
                _ = app.wait(for: .runningForeground, timeout: 5)
                Thread.sleep(forTimeInterval: 1.0)
                if app.state == .runningForeground {
                    emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                    continue
                }
                if leftAppObservations >= 3 {
                    explorationStopCause = "left-app-unrecovered"
                    break
                }
                continue
            }

            var elements = readUITree(app)
            if elements.isEmpty {
                // App may have gone to background, crashed, or be unresponsive.
                print("OCQA_STATE:empty_tree_reactivating step=\(actionCount)")
                app.activate()
                Thread.sleep(forTimeInterval: 2.0)
                elements = readUITree(app)
                if elements.isEmpty {
                    print("OCQA_STATE:empty_tree_after_retry step=\(actionCount)")
                    // A dead app (didn't come back on reactivate) is a CRASH — often from an ASYNC
                    // failure a few hundred ms after the action (e.g. a background captcha fetch),
                    // so it surfaces here at the next tree read rather than at the early crash check.
                    // Report it against the action that led here instead of breaking silently. (Real:
                    // Wikipedia's WMFCaptchaViewController.refreshImage assertionFailure crashes the
                    // app during login — a genuine production crash Tapp must surface.)
                    if app.state != .runningForeground {
                        let where_ = pendingTransitionFrom?.title ?? "the previous screen"
                        let crashKey = "crash-async:\(where_)"
                        if !reportedIssueKeys.contains(crashKey) {
                            reportedIssueKeys.insert(crashKey)
                            issues.append((type: "crash", severity: "critical", title: "App crashed during \(where_)",
                                           desc: "The app terminated and did not recover after the action on '\(where_)' — likely an unhandled error or assertion failure (possibly from an async task started by that action)."))
                            print("OCQA_ISSUE:{\"type\":\"crash\",\"severity\":\"critical\",\"title\":\"\(escapeJSON("App crashed during \(where_)"))\",\"screen\":\"\(escapeJSON(where_))\",\"step\":\(actionCount)}")
                        }
                    }
                    explorationStopCause = "app-crashed"
                    break
                }
            }
            let stateHash = computeHash(elements)
            let screenTitle = detectTitle(elements)
            let titleStr = screenTitle ?? "Unknown"

            // Resolve pending transition from previous action — now emit with real destination
            if let pending = pendingTransitionFrom {
                knownTransitions["\(pending.title)|\(pending.actionKey)"] = titleStr
                pendingTransitionFrom = nil
                if pending.hash != stateHash {
                    // Real navigation: record the destination's affordance fingerprint under the hub
                    // it was reached from, so a hub that reaches >= 2 same-fingerprint screens can be
                    // detected as a repeating template list. Only destinations that have real content
                    // affordances participate — content-less screens (just text / a spinner) are never
                    // treated as a template, so they (and any finding in their text) are never skipped.
                    let (fp, contentCount) = affordanceFingerprint(elements)
                    if contentCount >= 1 {
                        destFingerprint["\(pending.title)|\(pending.actionKey)"] = fp
                        hubKeysByFingerprint[pending.title, default: [:]][fp, default: []].insert(pending.actionKey)
                    }

                    let escapedFrom = escapeJSON(pending.title)
                    let escapedTo   = escapeJSON(titleStr)
                    let escapedAct  = escapeJSON(pending.actionKey)
                    print("OCQA_TRANSITION_RESOLVED:{\"from\":\"\(escapedFrom)\",\"fromHash\":\"\(pending.hash)\",\"to\":\"\(escapedTo)\",\"toHash\":\"\(stateHash)\",\"action\":\"\(escapedAct)\"}")
                }
            }
            screenVisitCount[titleStr, default: 0] += 1
            knownScreenTitles.insert(titleStr)

            // If the last action returned us to the same state, cooldown that action key.
            if let lastActionKey, let lastFrom = lastActionFromStateHash, lastFrom == stateHash {
                let currentCooldown = actionCooldownUntilStep[lastActionKey] ?? 0
                actionCooldownUntilStep[lastActionKey] = max(currentCooldown, actionCount + 18)
            }

            if let title = screenTitle {
                screenTitles[stateHash] = title
            }

            // Track which elements appear on which screens (for persistent-nav detection)
            if !visitedStates.contains(stateHash) {
                totalDistinctStates += 1
                actionsSinceNewState = 0
                for el in elements where el.isEnabled && isInteractable(el.type) {
                    let key = actionKey(for: el)
                    elementScreenPresence[key, default: []].insert(stateHash)
                }
            } else {
                actionsSinceNewState += 1
            }

            recentStateHashes.append(stateHash)
            recentScreenTitles.append(titleStr)
            if recentStateHashes.count > 12 {
                recentStateHashes.removeFirst(recentStateHashes.count - 12)
                recentScreenTitles.removeFirst(recentScreenTitles.count - 12)
            }

            if previousStateHash == stateHash {
                repeatedStateCount += 1
            } else {
                repeatedStateCount = 0
            }
            if let previousHash = previousStateHash,
               let previousTitle = screenTitles[previousHash],
               previousTitle == titleStr {
                sameScreenStreak += 1
            } else {
                sameScreenStreak = 0
            }
            previousStateHash = stateHash

            visitedStates.insert(stateHash)

            // Bail out only when we're genuinely making no progress — i.e. not discovering new
            // states. A stable, correct screen title alone is NOT stuck (a rich screen can have
            // many controls worth tapping), so the title-streak path also requires a new-state drought.
            if actionsSinceNewState >= 14 || (sameScreenStreak >= 10 && actionsSinceNewState >= 5) {
                let escaped = escapeJSON(titleStr)
                print("OCQA_STATE:stuck_same_screen screen=\(escaped) streak=\(sameScreenStreak) actions_without_new_state=\(actionsSinceNewState) step=\(actionCount)")
                // Deterministic escape first: a modal sheet (booking calendar, picker) traps the
                // explorer with value-selection controls that never yield a new state — a stuck
                // break here ends the WHOLE RUN (observed: died at 17/100 actions inside a real
                // app's authenticated area). Try dismissing the screen once before bailing.
                if !stuckDismissTried.contains(titleStr) {
                    stuckDismissTried.insert(titleStr)
                    if tryGoBack() {
                        actionCount += 1
                        print("OCQA_ACTION:{\"type\":\"back\",\"reason\":\"stuck_escape\",\"step\":\(actionCount),\"screen\":\"\(escaped)\",\"narrative\":\"\(escapeJSON("Dismissing the \(titleStr) screen — nothing here leads anywhere new."))\"}")
                        actionsSinceNewState = 0
                        sameScreenStreak = 0
                        emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                        continue
                    }
                }
                // Last resort before bailing: ask vision for one directed move (if enabled + budget).
                // A win resets the drought counter and keeps exploration alive on a screen the
                // structural heuristics have exhausted.
                if visionEscalationEnabled, visionEscalationsUsed < visionEscalationBudget,
                   !visionResponsePath.isEmpty,
                   visionEscalate(app: app, screenTitle: titleStr, reason: "stuck_same_screen",
                                  actionCount: &actionCount, usedCount: &visionEscalationsUsed,
                                  responsePath: visionResponsePath, imageDir: visionImageDir,
                                  waitTimeout: visionWaitTimeout) {
                    actionsSinceNewState = 0
                    sameScreenStreak = 0
                    emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                    continue
                }
                // Deterministic trap escape: dismiss failed (or already tried) and we're still
                // pinned to this screen — relaunch to the root and keep exploring instead of
                // ending the whole run. The novelty bias then steers toward unexplored screens.
                if relaunchEscapesUsed < 2, actionCount < maxActions {
                    relaunchEscapesUsed += 1
                    actionCount += 1
                    print("OCQA_ACTION:{\"type\":\"relaunch\",\"reason\":\"trap_escape\",\"step\":\(actionCount),\"screen\":\"\(escaped)\",\"narrative\":\"\(escapeJSON("The \(titleStr) screen has no working way back — relaunching the app to continue exploring elsewhere."))\"}")
                    app.terminate()
                    Thread.sleep(forTimeInterval: 1.0)
                    app.launch()
                    _ = app.wait(for: .runningForeground, timeout: 10)
                    Thread.sleep(forTimeInterval: 1.0)
                    actionsSinceNewState = 0
                    sameScreenStreak = 0
                    emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                    continue
                }
                explorationStopCause = "stuck-no-progress"
                break
            }

            let detectedInputs = detectInputDescriptors(in: elements)
            let inputJsonArray = detectedInputs.map { descriptor in
                "{\"key\":\"\(escapeJSON(descriptor.key))\",\"label\":\"\(escapeJSON(descriptor.label))\",\"secure\":\(descriptor.secure ? "true" : "false"),\"placeholder\":\"\(escapeJSON(descriptor.placeholder))\"}"
            }.joined(separator: ",")
            let interactableForSummary = elements.filter { $0.isEnabled && isInteractable($0.type) }
            let screenRole = classifyScreenRole(title: titleStr, elements: elements, inputs: detectedInputs, interactable: interactableForSummary)
            let screenSummary = describeScreen(title: titleStr, role: screenRole, elements: elements, inputs: detectedInputs, interactable: interactableForSummary)

            // Emit screen state. `settled` marks a resting screenshot (no keyboard/menu/sheet up) so
            // the post-run vision pass can prefer un-ambiguous captures (see isScreenSettled). `atext`
            // is the fuller a11y text inventory that grounds the vision reviewer (see visionTextInventory).
            let escapedTitle = escapeJSON(titleStr)
            let settled = isScreenSettled()
            let visibleTextInventory = visionTextInventory(elements)
            let atextJson = visibleTextInventory.map { "\"\(escapeJSON($0))\"" }.joined(separator: ",")
            let controlsJson = mapControlsJSON(elements)
            print("OCQA_STATE:{\"screen\":\"\(escapedTitle)\",\"hash\":\"\(stateHash)\",\"elements\":\(elements.count),\"action\":\(actionCount),\"role\":\"\(escapeJSON(screenRole))\",\"summary\":\"\(escapeJSON(screenSummary))\",\"settled\":\(settled ? "true" : "false"),\"atext\":[\(atextJson)],\"inputs\":[\(inputJsonArray)],\"controls\":[\(controlsJson)]}")

            // Signing out after a successful login is a completed auth cycle, not a navigation
            // trap and not lost-form-state. Stop cleanly instead of probing the root login screen
            // for an impossible back path or expecting credentials to persist after logout.
            if authSucceeded && detectedInputs.contains(where: { $0.secure }) {
                print("OCQA_STATE:auth_cycle_complete screen=\(escapedTitle) step=\(actionCount)")
                explorationStopCause = "auth-cycle-complete"
                break
            }

            // ---- Persistence probe: on a fresh RE-ARRIVAL at a screen, fields we previously
            // typed into (and verified visible in the a11y value) should still hold their value.
            // An empty field here means the entered state was silently lost on navigation —
            // the "value does not persist" bug class. Only fires on arrival from a DIFFERENT
            // screen (same-screen re-reads can't have lost state to navigation).
            if lastProbeTitle != titleStr, lastProbeTitle != "" {
                for (memKey, typed) in typedFieldMemory {
                    let parts = memKey.split(separator: "|", maxSplits: 1).map(String.init)
                    guard parts.count == 2, parts[0] == titleStr, !reportedPersistenceKeys.contains(memKey) else { continue }
                    let fieldKey = parts[1]
                    guard let el = elements.first(where: {
                        ($0.type.contains("TextField") || $0.type.contains("rawValue: 49") || $0.type.contains("TextView") || $0.type.contains("rawValue: 52"))
                            && ($0.identifier == fieldKey || $0.label == fieldKey)
                    }) else { continue }
                    let current = el.value.trimmingCharacters(in: .whitespacesAndNewlines)
                    let ph = el.xcElement?.placeholderValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    if current.isEmpty || current == ph {
                        reportedPersistenceKeys.insert(memKey)
                        let t = "Entered value did not persist: '\(fieldKey)' on \(titleStr)"
                        issues.append((type: "state_persistence", severity: "medium", title: t,
                                       desc: "Typed '\(typed)' into this field earlier in the run; after navigating away and returning, the field is empty — entered state was silently lost."))
                        print("OCQA_ISSUE:{\"type\":\"state_persistence\",\"severity\":\"medium\",\"title\":\"\(escapeJSON(t))\",\"screen\":\"\(escapedTitle)\",\"control\":\"\(escapeJSON(fieldKey))\",\"step\":\(actionCount),\"desc\":\"Typed '\(escapeJSON(typed))' into this field earlier in the run; after navigating away and returning, the field is empty — entered state was silently lost.\"}")
                    }
                }
            }
            lastProbeTitle = titleStr

            // ---- Keyboard occlusion: a keyboard-covered control DROPS OUT of the a11y tree
            // entirely (measured: with the keyboard up, a bottom-pinned Submit vanished from the
            // read; geometry/isHittable never see it). So the signal is disappearance: remember
            // each screen's primary-action buttons from keyboard-DOWN reads; if the keyboard is
            // up and a remembered primary button is gone from the tree, it's covered — the
            // "keyboard covers the button" class (missing keyboard avoidance). Screens WITH
            // avoidance keep the button visible/present while typing (clean-variant proof).
            let primaryWords = ["submit", "save", "send", "sign in", "log in", "continue", "post", "confirm"]
            let currentPrimaryButtons = Set(elements.compactMap { el -> String? in
                guard el.type.contains("Button") || el.type.contains("rawValue: 9") else { return nil }
                let lbl = el.label.lowercased()
                return primaryWords.contains(where: { lbl.contains($0) }) ? el.label : nil
            })
            let kb = app.keyboards.firstMatch
            if kb.exists {
                for remembered in (settledPrimaryButtons[titleStr] ?? []) where !currentPrimaryButtons.contains(remembered) {
                    let occKey = "kbocc:\(titleStr)|\(remembered)"
                    guard !reportedIssueKeys.contains(occKey) else { continue }
                    reportedIssueKeys.insert(occKey)
                    let t = "Keyboard covers the '\(remembered)' button"
                    issues.append((type: "keyboard_occlusion", severity: "medium", title: t,
                                   desc: "While typing on '\(titleStr)', the '\(remembered)' button disappears under the keyboard and cannot be tapped — the screen lacks keyboard avoidance."))
                    print("OCQA_ISSUE:{\"type\":\"keyboard_occlusion\",\"severity\":\"medium\",\"title\":\"\(escapeJSON(t))\",\"screen\":\"\(escapedTitle)\",\"control\":\"\(escapeJSON(remembered))\",\"step\":\(actionCount)}")
                }
            } else if !currentPrimaryButtons.isEmpty {
                settledPrimaryButtons[titleStr, default: []].formUnion(currentPrimaryButtons)
            }

            // ---- Interactive input: pause ONLY on credential/login forms, where a real value
            // genuinely matters and a default would be wrong. Optional in-app fields (search,
            // "special instructions", notes, etc.) get a smart default during normal action
            // selection and exploration keeps moving — autonomous runs must never freeze waiting for
            // input that an unattended user can't provide. (This is what caused multi-minute stalls
            // on detail screens like RestaurantDemo's item pages.)
            let promptKey = normalizeKey(titleStr)
            let needsRealInput = detectedInputs.contains { $0.secure } || screenRole == "login" || screenRole == "signup"
            if interactiveInputEnabled, !dontAskAgain, !inputResponsePath.isEmpty,
               needsRealInput, !promptedScreens.contains(promptKey),
               detectedInputs.contains(where: { hasNoOverride(key: $0.key, screen: titleStr, in: inputOverrides) }) {
                promptedScreens.insert(promptKey) // mark before waiting so we never double-ask
                // Prompt title: on unlabeled login screens, detectTitle can only grab hero copy
                // ("Personal training.") — prose is a worse prompt header than the screen's role.
                let titleIsProse = titleStr.hasSuffix(".") || titleStr.hasSuffix("!") || titleStr.split(separator: " ").count > 4
                let promptTitle = titleIsProse
                    ? (screenRole == "signup" ? "Sign Up" : "Sign In")
                    : titleStr
                awaitInteractiveInput(
                    requestId: UUID().uuidString,
                    screenTitle: titleStr,
                    displayTitle: promptTitle,
                    descriptors: detectedInputs,
                    responsePath: inputResponsePath,
                    waitTimeout: inputWaitTimeout,
                    overrides: &inputOverrides,
                    totalWaitSeconds: &totalWaitSeconds,
                    dontAskAgain: &dontAskAgain,
                    interactiveEnabled: &interactiveInputEnabled
                )
            }

            // ---- System-owned surface: catalogue, back out, never score ----
            // The share sheet and the extensions it hosts run inside the app process, so the
            // left-app detector (which watches the frontmost process) cannot see them. Their
            // tree is Apple's or a third party's, not the app's: report the handoff as an
            // observation and leave, instead of filing blank/limited findings against it.
            if let systemSurface = systemSurfaceName(elements, title: titleStr) {
                let surfaceKey = "system_surface:\(systemSurface)"
                if !reportedIssueKeys.contains(surfaceKey) {
                    reportedIssueKeys.insert(surfaceKey)
                    print("OCQA_ACTION:{\"type\":\"system_surface\",\"target\":\"\(escapeJSON(systemSurface))\",\"screen\":\"\(escapedTitle)\",\"step\":\(actionCount),\"narrative\":\"\(escapeJSON("Reached \(systemSurface), a system-owned surface — its content belongs to iOS, not the app under test. Backing out."))\"}")
                }
                actionCount += 1
                systemSurfaceEscapes += 1
                let escaped = dismissSystemSurface(currentTitle: titleStr)
                // Never let a surface we refuse to explore eat the whole budget: a share sheet
                // that will not dismiss is a dead end for the run, not a reason to keep trying.
                if !escaped && systemSurfaceEscapes >= 3 {
                    print("OCQA_STATE:system_surface_unrecoverable screen=\(escapedTitle) step=\(actionCount)")
                    explorationStopCause = "system-surface-unrecoverable"
                    break
                }
                emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                continue
            }

            // Screenshot
            let screenshot = app.screenshot()
            let attachment = XCTAttachment(screenshot: screenshot)
            attachment.name = "state_\(actionCount)_\(titleStr.replacingOccurrences(of: " ", with: "_"))"
            attachment.lifetime = .keepAlways
            add(attachment)

            // ---- Error / failure surface detection ----
            // A visible error/failure message is a high-impact signal that something broke.
            if let errorText = detectErrorSurface(elements) {
                let short = String(errorText.prefix(60))
                let errKey = "error:\(titleStr)|\(short.lowercased())"
                if !reportedIssueKeys.contains(errKey) {
                    reportedIssueKeys.insert(errKey)
                    let issueTitle = "Error message shown: \(short)"
                    issues.append((type: "error_surface", severity: "high", title: issueTitle, desc: "A failure/error message is visible on '\(titleStr)': \(short)"))
                    print("OCQA_ISSUE:{\"type\":\"error_surface\",\"severity\":\"high\",\"title\":\"\(escapeJSON(issueTitle))\",\"screen\":\"\(escapedTitle)\",\"step\":\(actionCount)}")
                }
            }

            // ---- Stuck-loading / hang detection ----
            // A loading indicator that never resolves is a hang or a silently-failed load. Poll
            // briefly; DemoApp's 1.2s dashboard spinner resolves and is not flagged.
            // Only when the spinner IS the screen: a loading indicator alongside substantial
            // content is an infinite-scroll/pagination loader, not a hang (observed FP on a
            // content-feed app: post detail + replies-loading spinner flagged app_hang HIGH).
            let visibleTextCount = elements.filter { isStaticTextType($0.type) && normalizeVisibleText($0.label).count >= 3 }.count
            if screenVisitCount[titleStr] ?? 0 <= 1, visibleTextCount <= 4,
               hasIndeterminateLoadingIndicator() {
                let loadingKey = "loading:\(titleStr)"
                if !reportedIssueKeys.contains(loadingKey) {
                    var resolved = false
                    let deadline = Date().addingTimeInterval(8.0)
                    while Date() < deadline {
                        Thread.sleep(forTimeInterval: 1.0)
                        if !hasIndeterminateLoadingIndicator() {
                            resolved = true
                            break
                        }
                    }
                    if !resolved {
                        reportedIssueKeys.insert(loadingKey)
                        let issueTitle = "Screen stuck loading: \(titleStr)"
                        issues.append((type: "app_hang", severity: "high", title: issueTitle, desc: "A loading indicator on '\(titleStr)' did not resolve after 8s — likely a hang or a silently failed load."))
                        print("OCQA_ISSUE:{\"type\":\"app_hang\",\"severity\":\"high\",\"title\":\"\(escapeJSON(issueTitle))\",\"screen\":\"\(escapedTitle)\",\"step\":\(actionCount)}")
                    }
                }
            }

            // ---- Carousel handling ----
            // A page indicator means the screen advances by SWIPING, not tapping. The only tappable
            // control is often a Back button, so the explorer would otherwise leave after page one.
            // Swipe through the pages (bounded) so every page is observed, then fall through to
            // normal exploration once content stops changing.
            if app.pageIndicators.firstMatch.exists {
                let swipeKey = "carousel:\(titleStr)"
                let swipesDone = actionCounts[swipeKey] ?? 0
                if swipesDone < 6 {
                    swipeScreenLeft()
                    actionCounts[swipeKey, default: 0] += 1
                    actionCount += 1
                    Thread.sleep(forTimeInterval: 0.5)
                    let afterElements = readUITree(app)
                    let changed = !afterElements.isEmpty && computeHash(afterElements) != stateHash
                    let carouselName = titleStr.isEmpty || titleStr == "Unknown" ? "the carousel" : "the \(titleStr) carousel"
                    print("OCQA_ACTION:{\"type\":\"swipe\",\"direction\":\"left\",\"reason\":\"carousel_page\",\"step\":\(actionCount),\"screen\":\"\(escapedTitle)\",\"narrative\":\"\(escapeJSON("Swiping through \(carouselName) to the next page."))\"}")
                    if !changed { actionCounts[swipeKey] = 999 } // reached the last page
                    emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                    continue
                }
            }

            // Exclude on-screen keyboard keys from the candidate pool — we never want to "explore"
            // by pressing individual keys (that's how we ended up tapping "shift").
            let kbFrame = keyboardFrame()
            let interactable = elements.filter {
                $0.isEnabled && $0.isHittable && isInteractable($0.type) && !isExternalLink($0)
                    && !(kbFrame.height > 0 && $0.frame.midY >= kbFrame.minY && !isTextField($0.type))
            }
            let globalNavElements = interactable.filter { isLikelyGlobalNavigation($0, screenBounds: screenBounds) }
            let nonGlobalCandidates = interactable.filter { !isLikelyGlobalNavigation($0, screenBounds: screenBounds) }
            let candidatePool = nonGlobalCandidates.isEmpty ? interactable : nonGlobalCandidates

            // If keyboard occludes a likely submit action (Continue / Sign Up / Next), dismiss it first.
            if shouldDismissKeyboardForSubmit(elements: elements) {
                dismissKeyboardIfNeeded()
                actionCount += 1
                print("OCQA_ACTION:{\"type\":\"keyboard_dismiss\",\"reason\":\"reveal_submit\",\"step\":\(actionCount),\"screen\":\"\(escapedTitle)\",\"narrative\":\"\(escapeJSON(recoveryNarrative("keyboard_dismiss", screen: titleStr)))\"}")
                Thread.sleep(forTimeInterval: 0.3)
                emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                continue
            }

            // ---- Blank-screen detection ----
            // Distinguish between "no a11y labels / custom UI" vs genuinely empty.
            // A system Back/Close affordance is navigation chrome, not screen content. Treat a
            // destination whose only usable control is that chrome as blank too; otherwise an
            // EmptyView pushed by NavigationStack looks like a healthy one-control screen.
            let contentInteractables = interactable.filter {
                !isNavBackButton($0) && !isLikelyGlobalNavigation($0, screenBounds: screenBounds)
            }
            if visibleTextInventory.isEmpty && contentInteractables.isEmpty {
                let blankKey = "blank:\(titleStr)"
                let blankCount = (actionCounts[blankKey] ?? 0) + 1
                actionCounts[blankKey] = blankCount
                if blankCount == 1 {
                    issues.append((type: "blank_screen", severity: "medium", title: "Blank or inaccessible screen: \(titleStr)", desc: "Screen has \(elements.count) elements, none interactable"))
                    print("OCQA_ISSUE:{\"type\":\"blank_screen\",\"severity\":\"medium\",\"title\":\"Blank or inaccessible screen\",\"screen\":\"\(escapedTitle)\",\"element_count\":\(elements.count),\"step\":\(actionCount)}")
                }
                // Before giving up on a blank/inaccessible screen, escalate to vision (if enabled) —
                // the a11y tree is empty but a real user could still see and tap something. A single
                // vision-directed action can unstick a custom-drawn/canvas UI the structural pass is
                // blind to. Bounded by budget; on any non-action reply we fall through to conclude.
                if visionEscalationEnabled, visionEscalationsUsed < visionEscalationBudget,
                   !visionResponsePath.isEmpty, blankCount >= 2 {
                    if visionEscalate(app: app, screenTitle: titleStr, reason: "blank_surface",
                                      actionCount: &actionCount, usedCount: &visionEscalationsUsed,
                                      responsePath: visionResponsePath, imageDir: visionImageDir,
                                      waitTimeout: visionWaitTimeout) {
                        emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                        continue
                    }
                }
                // If consistently blank for 3+ consecutive reads on same screen, treat as limited-surface
                if blankCount >= 3 && sameScreenStreak >= 2 {
                    print("OCQA_ISSUE:{\"type\":\"limited_surface\",\"severity\":\"high\",\"title\":\"Limited interaction surface\",\"screen\":\"\(escapedTitle)\",\"desc\":\"App surface not accessible via standard accessibility APIs\",\"step\":\(actionCount)}")
                    didEmitComplete = true
                    print("OCQA_COMPLETE:{\"actions\":\(actionCount),\"states\":\(visitedStates.count),\"issues\":\(issues.count + 1),\"screens\":\"\",\"outcome\":\"limited_surface\"}")
                    return
                }
            }

            // ---- Navigation-loop detection ----
            // A cycle must actually move across distinct states. Four identical reads satisfy the
            // arithmetic shape A,A,A,A of the old period-2 check, which mislabeled ordinary
            // scroll/probe recovery on a stable screen as a navigation loop.
            if recentStateHashes.count >= 6 {
                let recent = recentStateHashes
                // Distinct structural hashes are not enough: a list and its detail rows can share
                // one navigation title and alternate A/B while the explorer intentionally samples
                // different rows. Calling that a navigation loop is a false positive. Require the
                // cycle to cross distinct user-visible screen titles as well.
                let hasLoop2 = recent.count >= 4 &&
                    recent[recent.count - 1] == recent[recent.count - 3] &&
                    recent[recent.count - 2] == recent[recent.count - 4] &&
                    Set(recent.suffix(2)).count == 2 &&
                    Set(recentScreenTitles.suffix(2)).count == 2
                let hasLoop3 = recent.count >= 6 &&
                    recent[recent.count - 1] == recent[recent.count - 4] &&
                    recent[recent.count - 2] == recent[recent.count - 5] &&
                    recent[recent.count - 3] == recent[recent.count - 6] &&
                    Set(recent.suffix(3)).count == 3 &&
                    Set(recentScreenTitles.suffix(3)).count == 3
                let period = hasLoop2 ? 2 : 3
                let explorerDroveTheLoop = actionCount - lastExplorerBackStep <= period * 2
                if (hasLoop2 || hasLoop3) && !explorerDroveTheLoop && !(authSucceeded && detectedInputs.contains { $0.secure }) {
                    let loopKey = "nav_loop:\(titleStr)"
                    if actionCounts[loopKey] == nil {
                        issues.append((type: "navigation_loop", severity: "low", title: "Navigation loop detected (period \(period))", desc: "Exploration is cycling between the same \(period) screens"))
                        print("OCQA_ISSUE:{\"type\":\"navigation_loop\",\"severity\":\"low\",\"title\":\"Navigation loop\",\"screen\":\"\(escapedTitle)\",\"period\":\(period),\"step\":\(actionCount)}")
                        actionCounts[loopKey] = 1
                    }
                }
            }

            // Do not infer an unresponsive app merely from an unchanged state streak: recovery
            // gestures (scroll, carousel probe, center probe) are expected to be no-ops on many
            // healthy screens. Labeled controls have a stronger detector below: a direct tap plus
            // two delayed, content-signature reads. Hangs have their own time-based detector.

            if interactable.count < 3 {
                print("OCQA_STATE:low_interactable screen=\(escapedTitle) total=\(elements.count) interactable=\(interactable.count) global=\(globalNavElements.count) nonGlobal=\(nonGlobalCandidates.count)")
            }

            // ---- Dead end ----
            if candidatePool.isEmpty {
                let deadEndKey = "deadEnd:\(titleStr)"
                let deadEndCount = actionCounts[deadEndKey] ?? 0
                actionCounts[deadEndKey, default: 0] += 1

                // If we've been stuck on this dead-end screen 3+ times, use blind tab escape
                if deadEndCount >= 3 {
                    let tabBarY = screenBounds.height > 0 ? screenBounds.height - 30 : 820.0
                    let screenW = screenBounds.width > 0 ? screenBounds.width : 402.0
                    let tabPositions: [CGFloat] = [0.12, 0.31, 0.5, 0.69, 0.88]
                    let tabTryKey = "deadEndTab:\(titleStr)"
                    let tabIndex = actionCounts[tabTryKey] ?? 0
                    if tabIndex < tabPositions.count {
                        let xPos = screenW * tabPositions[tabIndex]
                        let coord = app.coordinate(withNormalizedOffset: .zero)
                            .withOffset(CGVector(dx: xPos, dy: tabBarY))
                        coord.tap()
                        actionCounts[tabTryKey, default: 0] += 1
                        actionCount += 1
                        print("OCQA_ACTION:{\"type\":\"tap\",\"target\":\"tab_bar_pos_\(tabIndex)\",\"reason\":\"dead_end_tab_escape\",\"step\":\(actionCount),\"screen\":\"\(escapedTitle)\",\"narrative\":\"\(escapeJSON(recoveryNarrative("dead_end_tab_escape", screen: titleStr)))\"}")
                        Thread.sleep(forTimeInterval: 0.5)
                        continue
                    }
                    // All tab positions tried — truly stuck
                    print("OCQA_STATE:truly_stuck_dead_end screen=\(escapedTitle) step=\(actionCount)")
                    emitNavigationTrap(titleStr: titleStr, escapedTitle: escapedTitle, step: actionCount, reported: &reportedIssueKeys, issues: &issues)
                    explorationStopCause = "navigation-trap"
                    break
                }

                // Exhausting Tapp's untried candidate pool is not itself a user-visible dead end:
                // leaf screens commonly have only a working Back control that was already mapped.
                // Recover first; only the stronger navigation-trap path below emits a finding when
                // every real back/dismiss route fails.
                // tryGoBack does swipe-down as its last resort (sheet dismiss)
                let preBackTitle = titleStr
                let backWorked = tryGoBack()
                lastExplorerBackStep = actionCount
                actionCount += 1
                Thread.sleep(forTimeInterval: 0.3)
                let postElements = readUITree(app)
                let postTitle = detectTitle(postElements) ?? "Unknown"
                if (backWorked || postTitle != preBackTitle) && postTitle != preBackTitle {
                    print("OCQA_ACTION:{\"type\":\"back\",\"reason\":\"dead_end_escape\",\"from\":\"\(escapedTitle)\",\"to\":\"\(escapeJSON(postTitle))\",\"step\":\(actionCount),\"screen\":\"\(escapedTitle)\",\"narrative\":\"\(escapeJSON(recoveryNarrative("back_dead_end", screen: titleStr, to: postTitle)))\"}")
                    continue
                }
                if actionCount >= maxActions { break }
                // Swipe right (back gesture) as another option
                let swipeStart = app.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.5))
                let swipeEnd = app.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5))
                swipeStart.press(forDuration: 0.05, thenDragTo: swipeEnd)
                actionCount += 1
                Thread.sleep(forTimeInterval: 0.5)
                let postSwipeElements = readUITree(app)
                let postSwipeTitle = detectTitle(postSwipeElements) ?? "Unknown"
                if postSwipeTitle != preBackTitle {
                    print("OCQA_ACTION:{\"type\":\"swipe_back\",\"reason\":\"dead_end_escape\",\"to\":\"\(escapeJSON(postSwipeTitle))\",\"step\":\(actionCount),\"screen\":\"\(escapedTitle)\",\"narrative\":\"\(escapeJSON(recoveryNarrative("swipe_back", screen: titleStr, to: postSwipeTitle)))\"}")
                    continue
                }
                continue
            }

            // ---- Guaranteed tab sweep (coverage floor for tab-bar apps) ----
            // The explorer prioritizes in-screen content, so a deep first tab can consume the
            // whole action budget before another tab is ever tapped (measured: DemoApp's Settings
            // tab was never entered across 7 separate 45-action runs — mutation-recall benchmark).
            // Visit each tab once, early, so every tab ROOT gets registered and issue-scanned;
            // depth exploration then continues as before. One tab per iteration, so the normal
            // state capture/issue detection runs between sweep taps. Sheets/modals covering the
            // tab bar make the buttons non-hittable, which naturally defers the sweep — the
            // attempts bound keeps a no-tab-bar app from paying the query cost forever.
            // app.state is a cheap local check; XCUI element queries against a dead/crashed app
            // can stall for long timeouts per call — never pay that just to look for tabs.
            // Directed PR exploration has already spent a reviewed map path reaching one changed
            // surface. Keep the remaining bounded budget there; an early global tab sweep would
            // immediately abandon the target and make "observed" mean only that it flashed by.
            if targetScreen.isEmpty && !tabSweepDone && app.state == .runningForeground {
                let sweepTabs = app.tabBars.buttons.allElementsBoundByIndex
                    .filter { $0.exists && $0.isHittable }
                    .sorted { $0.frame.midX < $1.frame.midX }
                if sweepTabs.count >= 2 {
                    func sweepKey(_ el: XCUIElement, _ idx: Int) -> String {
                        let label = el.label.trimmingCharacters(in: .whitespacesAndNewlines)
                        return label.isEmpty ? "tab_idx_\(idx)" : label
                    }
                    for (i, tab) in sweepTabs.enumerated() where tab.isSelected {
                        sweptTabLabels.insert(sweepKey(tab, i))
                    }
                    if let (idx, target) = sweepTabs.enumerated().first(where: { i, el in
                        !el.isSelected && !sweptTabLabels.contains(sweepKey(el, i))
                    }) {
                        let key = sweepKey(target, idx)
                        sweptTabLabels.insert(key)
                        // A tab sweep is a real semantic navigation action. Preserve it in the
                        // same pending-transition channel as ordinary taps so the UI Map can
                        // connect the current screen to the tab destination. In particular, this
                        // may be the run's final allowed action; the terminal observation below
                        // resolves it instead of leaving a disconnected destination node.
                        pendingTransitionFrom = (title: titleStr, actionKey: key, hash: stateHash)
                        target.tap()
                        actionCount += 1
                        lastTabSwitchStep = actionCount
                        print("OCQA_ACTION:{\"type\":\"tap\",\"target\":\"\(escapeJSON(key))\",\"reason\":\"tab_sweep\",\"step\":\(actionCount),\"screen\":\"\(escapedTitle)\",\"narrative\":\"\(escapeJSON("Visiting the “\(key)” tab to map the app's main sections"))\"}")
                        Thread.sleep(forTimeInterval: 0.8)
                        emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                        continue
                    }
                    tabSweepDone = true   // every visible tab visited once — stop querying
                } else {
                    tabSweepAttempts += 1
                    if tabSweepAttempts >= 40 { tabSweepDone = true }   // no (usable) tab bar
                }
            }

            // ---- Screen-title-aware DFS action selection ----
            // Only consider actions not yet tried on this screen title
            let triedHere = screenActionsTried[titleStr] ?? []
            let freshCandidates = candidatePool.filter { !triedHere.contains(actionKey(for: $0)) }

            // Prioritize actions leading to UNDISCOVERED screens, then others
            let newScreenCandidates = freshCandidates.filter { el in
                let key = actionKey(for: el)
                if let destTitle = knownTransitions["\(titleStr)|\(key)"] {
                    // Known destination — only try if we haven't visited it many times
                    return (screenVisitCount[destTitle] ?? 0) < 12
                }
                // Unknown destination — always try first!
                return true
            }
            
            var activeCandidates = newScreenCandidates.isEmpty ? freshCandidates : newScreenCandidates

            // ---- Template-sibling deferral (affordance fingerprint) ----
            // If this hub reached >= 2 destinations with the SAME affordance fingerprint (the set of
            // interactable-element labels — *what you can do* on a screen), it's a repeating template
            // list, e.g. a list of structurally-identical detail screens. Defer its same-template
            // links — proven-redundant ones and unvisited siblings predicted to match — so the budget
            // goes to novel screens first. This only REORDERS: ways to leave are never deferred, and
            // deferred links stay in the pool (visited if nothing novel remains), so per-screen issue
            // detection still runs on every screen actually visited — no finding is suppressed.
            // (Affordance, not structural: validated that this collapses identical siblings while
            // keeping screens whose actions differ — e.g. an error screen's "Retry" — distinct.)
            //
            // Scoped to DIRECTED exploration (a beeline-to-a-screen run, where tab-rotation is off and
            // the goal is to thoroughly cover one area): there, skipping redundant siblings reaches
            // more of the target area. In broad autonomous mode it's left off — A/B testing showed the
            // freed budget there just re-treads already-explored tabs rather than reaching novel
            // screens, so it only lowered the distinct-screen count without benefit.
            let hubTemplateFps = targetScreen.isEmpty
                ? Set<String>()
                : Set((hubKeysByFingerprint[titleStr] ?? [:]).filter { $0.value.count >= 2 }.keys)
            if !hubTemplateFps.isEmpty {
                let novelCandidates = activeCandidates.filter { el in
                    if isNavBackButton(el) || isLikelyGlobalNavigation(el, screenBounds: screenBounds) { return true }
                    let key = actionKey(for: el)
                    if let fp = destFingerprint["\(titleStr)|\(key)"] {
                        return !hubTemplateFps.contains(fp)   // proven same-template destination — defer
                    }
                    return false   // unvisited sibling on a confirmed template hub — predict redundant, defer
                }
                if !novelCandidates.isEmpty { activeCandidates = novelCandidates }
            }

            // Allow one text entry per distinct field on the screen so multi-field forms
            // (e.g. Create Account with 4 fields) get every field filled — not just the first
            // two. Capped at 8 to avoid runaway re-entry on pathological screens. The
            // prefer-pending-fields logic below keeps us moving to empty fields each time.
            let textFieldCap = max(2, min(detectedInputs.count, 8))
            let textEntriesHere = screenTextEntryCount[titleStr, default: 0]
            if textEntriesHere >= textFieldCap {
                activeCandidates = activeCandidates.filter { !isTextField($0.type) }
            }

            // Prefer text fields that still need input before revisiting already-filled fields.
            let pendingTextFields = activeCandidates.filter { isTextField($0.type) && elementNeedsInput($0, in: app) }
            if !pendingTextFields.isEmpty {
                activeCandidates = pendingTextFields
            } else if detectedInputs.count >= 2 {
                // Form likely complete on this screen: prioritize submit/continue controls next.
                let submitCandidates = activeCandidates.filter { isLikelySubmitControl($0) }
                if !submitCandidates.isEmpty {
                    activeCandidates = submitCandidates
                }
            }

            if (screenVisitCount[titleStr] ?? 0) >= 2 {
                let exploratoryCandidates = activeCandidates.filter { isLikelyExploratoryNavigation($0) }
                if !exploratoryCandidates.isEmpty {
                    activeCandidates = exploratoryCandidates
                } else {
                    let namedCandidates = activeCandidates.filter { !isAnonymousControl($0) }
                    if !namedCandidates.isEmpty {
                        activeCandidates = namedCandidates
                    }
                }
            }

            if (screenVisitCount[titleStr] ?? 0) >= 3 {
                let dismissCandidates = activeCandidates.filter { isLikelyDismissControl($0) }
                if !dismissCandidates.isEmpty {
                    activeCandidates = dismissCandidates
                }
            }

            // If a form on this screen already failed to submit (e.g. bad login), stop
            // re-typing into its fields and re-submitting. Prefer anything that navigates
            // away — links like "Sign Up"/"Forgot password", or other tabs.
            if (failedSubmits[titleStr] ?? 0) >= 1 {
                let escapeCandidates = activeCandidates.filter { !isTextField($0.type) && !isLikelySubmitControl($0) }
                if !escapeCandidates.isEmpty {
                    activeCandidates = escapeCandidates
                }
            }

            // Prefer real CONTENT over ways to LEAVE the screen (back / global nav). On a scrollable
            // screen whose only remaining options are to leave, first scroll to reveal below-the-fold
            // content — so off-screen controls (and the issues on them) are actually reached, instead
            // of bailing out the moment the visible content is exhausted.
            let contentCandidates = activeCandidates.filter {
                !isNavBackButton($0) && !isLikelyGlobalNavigation($0, screenBounds: screenBounds)
            }
            if contentCandidates.isEmpty, !activeCandidates.isEmpty,
               isScrollableScreen(), !screenScrolledToBottom.contains(titleStr),
               (screenScrollDepth[titleStr] ?? 0) < 8 {
                let beforeSig = contentSignature(elements)
                performScroll(in: app, upward: true) // swipe up = reveal content further down
                screenScrollDepth[titleStr, default: 0] += 1
                actionCount += 1
                Thread.sleep(forTimeInterval: 0.5)
                let afterEls = readUITree(app)
                if afterEls.isEmpty || contentSignature(afterEls) == beforeSig {
                    screenScrolledToBottom.insert(titleStr) // nothing new revealed — reached bottom
                }
                print("OCQA_ACTION:{\"type\":\"scroll\",\"direction\":\"down\",\"reason\":\"discover_below_fold\",\"step\":\(actionCount),\"screen\":\"\(escapedTitle)\",\"narrative\":\"\(escapeJSON(recoveryNarrative("scroll_reveal", screen: titleStr)))\"}")
                emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                continue
            }
            if !contentCandidates.isEmpty {
                activeCandidates = contentCandidates
            }

            // No untried actions on this screen — escape
            if activeCandidates.isEmpty {
                // Try scrolling to reveal hidden content (once per direction per screen)
                if !triedHere.contains("scroll:up") {
                    performScroll(in: app, upward: true)
                    screenActionsTried[titleStr, default: []].insert("scroll:up")
                    actionCount += 1
                    print("OCQA_ACTION:{\"type\":\"scroll\",\"direction\":\"up\",\"reason\":\"screen_exhausted\",\"step\":\(actionCount),\"screen\":\"\(escapedTitle)\",\"narrative\":\"\(escapeJSON(recoveryNarrative("scroll_reveal", screen: titleStr)))\"}")
                    Thread.sleep(forTimeInterval: 0.5)
                    emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                    continue
                }
                if !triedHere.contains("scroll:down") {
                    performScroll(in: app, upward: false)
                    screenActionsTried[titleStr, default: []].insert("scroll:down")
                    actionCount += 1
                    print("OCQA_ACTION:{\"type\":\"scroll\",\"direction\":\"down\",\"reason\":\"screen_exhausted\",\"step\":\(actionCount),\"screen\":\"\(escapedTitle)\",\"narrative\":\"\(escapeJSON(recoveryNarrative("scroll_back", screen: titleStr)))\"}")
                    Thread.sleep(forTimeInterval: 0.5)
                    emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                    continue
                }
                // Try tapping unexplored areas before giving up
                if !triedHere.contains("tap:center") {
                    let center = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
                    center.tap()
                    screenActionsTried[titleStr, default: []].insert("tap:center")
                    actionCount += 1
                    print("OCQA_ACTION:{\"type\":\"tap\",\"target\":\"center_unexplored\",\"reason\":\"screen_exhausted\",\"step\":\(actionCount),\"screen\":\"\(escapedTitle)\",\"narrative\":\"\(escapeJSON(recoveryNarrative("center_probe", screen: titleStr)))\"}")
                    Thread.sleep(forTimeInterval: 0.5)
                    emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                    continue
                }
                // Try swipe-left (carousel/onboarding advance) before giving up
                if !triedHere.contains("swipe:left") {
                    let midY = screenBounds.height / 2
                    let swipeStart = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: screenBounds.width * 0.8, dy: midY))
                    let swipeEnd = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: screenBounds.width * 0.2, dy: midY))
                    swipeStart.press(forDuration: 0.05, thenDragTo: swipeEnd)
                    screenActionsTried[titleStr, default: []].insert("swipe:left")
                    actionCount += 1
                    print("OCQA_ACTION:{\"type\":\"swipe\",\"direction\":\"left\",\"reason\":\"carousel_probe\",\"step\":\(actionCount),\"screen\":\"\(escapedTitle)\",\"narrative\":\"\(escapeJSON(recoveryNarrative("carousel_probe", screen: titleStr)))\"}")
                    Thread.sleep(forTimeInterval: 0.5)
                    emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                    continue
                }
                // Try edge-swipe from left (drawer reveal) before giving up
                if !triedHere.contains("edge_swipe:left") {
                    let desc = performEdgeSwipeLeft(in: app)
                    screenActionsTried[titleStr, default: []].insert("edge_swipe:left")
                    actionCount += 1
                    print("OCQA_ACTION:{\"type\":\"\(desc)\",\"reason\":\"drawer_probe\",\"step\":\(actionCount),\"screen\":\"\(escapedTitle)\",\"narrative\":\"\(escapeJSON(recoveryNarrative("drawer_probe", screen: titleStr)))\"}")
                    Thread.sleep(forTimeInterval: 0.6)
                    let postEdgeElements = readUITree(app)
                    let postEdgeTitle = detectTitle(postEdgeElements) ?? titleStr
                    if postEdgeTitle != titleStr {
                        emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                        continue
                    }
                    emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                    continue
                }
                // Scrolling done — try to go back and verify the screen actually changed
                let preBackTitle = titleStr
                let backResult = tryGoBack()
                lastExplorerBackStep = actionCount
                actionCount += 1
                Thread.sleep(forTimeInterval: 0.3)
                let postBackElements = readUITree(app)
                let postBackTitle = detectTitle(postBackElements) ?? "Unknown"
                if postBackTitle != preBackTitle {
                    print("OCQA_ACTION:{\"type\":\"back\",\"reason\":\"screen_exhausted\",\"screen\":\"\(escapedTitle)\",\"to\":\"\(escapeJSON(postBackTitle))\",\"step\":\(actionCount),\"narrative\":\"\(escapeJSON(recoveryNarrative("back_exhausted", screen: titleStr, to: postBackTitle)))\"}")
                    emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                    continue
                }
                if backResult {
                    // Back button worked but screen title didn't change (same-titled parent)
                    print("OCQA_ACTION:{\"type\":\"back\",\"reason\":\"screen_exhausted_same_title\",\"screen\":\"\(escapedTitle)\",\"step\":\(actionCount),\"narrative\":\"\(escapeJSON(recoveryNarrative("back_same_title", screen: titleStr)))\"}")
                    emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                    continue
                }
                // Back didn't change screens — fall through to global nav
                print("OCQA_ACTION:{\"type\":\"back\",\"reason\":\"screen_exhausted_failed\",\"screen\":\"\(escapedTitle)\",\"step\":\(actionCount),\"narrative\":\"\(escapeJSON(recoveryNarrative("back_failed", screen: titleStr)))\"}")
                if actionCount >= maxActions { break }
                // Stuck on this screen — use global navigation (tab bar) to reach unexplored areas
                let globalNav = interactable
                    .filter { isLikelyGlobalNavigation($0, screenBounds: screenBounds) }
                    .filter { el in
                        let key = actionKey(for: el)
                        // Allow retrying global nav if it leads to undiscovered screens
                        if let dest = knownTransitions["\(titleStr)|\(key)"] {
                            // Only skip if we've explored it many times (9+)
                            return (screenVisitCount[dest] ?? 0) < 9
                        }
                        return true
                    }
                if !globalNav.isEmpty {
                    activeCandidates = globalNav
                } else {
                    // No visible global nav — try coordinate-tapping the tab bar area
                    // Tab bars are typically at the very bottom of the screen
                    let tabBarY = screenBounds.height > 0 ? screenBounds.height - 30 : 820.0
                    let screenW = screenBounds.width > 0 ? screenBounds.width : 402.0
                    let tabPositions: [CGFloat] = [0.12, 0.31, 0.5, 0.69, 0.88]
                    let tabTryKey = "tabTry:\(titleStr)"
                    let tabIndex = actionCounts[tabTryKey] ?? 0
                    if tabIndex < tabPositions.count {
                        let xPos = screenW * tabPositions[tabIndex]
                        let coord = app.coordinate(withNormalizedOffset: .zero)
                            .withOffset(CGVector(dx: xPos, dy: tabBarY))
                        coord.tap()
                        actionCounts[tabTryKey, default: 0] += 1
                        actionCount += 1
                        print("OCQA_ACTION:{\"type\":\"tap\",\"target\":\"tab_bar_pos_\(tabIndex)\",\"reason\":\"blind_tab_escape\",\"x\":\(Int(xPos)),\"y\":\(Int(tabBarY)),\"step\":\(actionCount),\"screen\":\"\(escapedTitle)\",\"narrative\":\"\(escapeJSON(recoveryNarrative("blind_tab_escape", screen: titleStr)))\"}")
                        Thread.sleep(forTimeInterval: 0.5)
                        emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                        continue
                    }
                    // All tab positions tried — try swipe-to-dismiss (sheet/modal)
                    let swipeStart = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
                    let swipeEnd = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.9))
                    swipeStart.press(forDuration: 0.1, thenDragTo: swipeEnd)
                    lastExplorerBackStep = actionCount
                    actionCount += 1
                    print("OCQA_ACTION:{\"type\":\"swipe_dismiss\",\"reason\":\"escape_stuck\",\"step\":\(actionCount),\"screen\":\"\(escapedTitle)\",\"narrative\":\"\(escapeJSON(recoveryNarrative("swipe_dismiss", screen: titleStr)))\"}")
                    Thread.sleep(forTimeInterval: 0.5)
                    // Check if screen changed
                    let postSwipeElements = readUITree(app)
                    let postSwipeTitle = detectTitle(postSwipeElements) ?? "Unknown"
                    if postSwipeTitle != titleStr {
                        emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                        continue
                    }
                    // Truly stuck — break
                    print("OCQA_STATE:truly_stuck screen=\(escapedTitle) step=\(actionCount)")
                    emitNavigationTrap(titleStr: titleStr, escapedTitle: escapedTitle, step: actionCount, reported: &reportedIssueKeys, issues: &issues)
                    explorationStopCause = "navigation-trap"
                    break
                }
            }

            // Sort and select best candidate
            let persistentThreshold = max(2, totalDistinctStates / 2)
            // A real phone: never choose a control that could spend money, message someone or
            // change their account (phoneRefusedPattern). Fields are typed into, not pressed.
            var phoneSafeCandidates = activeCandidates
            if ocqaOnDevice {
                let refused = activeCandidates.filter { !isTextField($0.type) && (refusedOnPhone($0.label) || refusedOnPhone($0.identifier)) }
                if !refused.isEmpty {
                    phoneSafeCandidates = activeCandidates.filter { candidate in !refused.contains { $0.frame == candidate.frame && $0.label == candidate.label } }
                    for control in refused where phoneRefusedReported.insert("\(titleStr)|\(control.label)|\(control.identifier)").inserted {
                        let name = control.label.isEmpty ? control.identifier : control.label
                        print("OCQA_STATE:refused_on_phone screen=\(escapedTitle) control=\(escapeJSON(name))")
                    }
                }
            }
            var sorted = prioritizeElements(phoneSafeCandidates, actionCounts: actionCounts,
                                            elementScreenPresence: elementScreenPresence,
                                            persistentThreshold: persistentThreshold,
                                            screenBounds: screenBounds)

            // ---- Credential-surface policy: catalogue, don't exercise (parity with web). ----
            // Without explicitly supplied credentials — or interactive overrides for this screen —
            // a login/signup surface is evidence, not a playground: typing sample values and
            // tapping Sign In / Forgot Password fires real requests against whatever backend the
            // build points at (production, for a bare-app run). Fields are still catalogued into
            // STATE, the report says sign-in was not checked, and navigation away stays allowed.
            let credentialFlowLocked = (screenRole == "login" || screenRole == "signup" || detectedInputs.contains { $0.secure })
                && (testEmail.isEmpty || testPassword.isEmpty)
                && !detectedInputs.contains(where: { !hasNoOverride(key: $0.key, screen: titleStr, in: inputOverrides) })
            if credentialFlowLocked {
                if !reportedIssueKeys.contains("credlock:\(titleStr)") {
                    reportedIssueKeys.insert("credlock:\(titleStr)")
                    print("OCQA_STATE:credential_form_catalogued screen=\(escapedTitle) fields=\(detectedInputs.count)")
                }
                sorted = sorted.filter { !isTextField($0.type) && !isCredentialFlowControl($0) }
            }

            // ---- Form-completion steering ----
            // A half-filled form is one tap from progress (submit) or oblivion (Close/Cancel
            // discards everything typed). While the screen has unfilled text fields, fill the
            // topmost next (forms read top-to-bottom); once all are filled, prefer the primary
            // submit; and while the form is in progress, push dismiss-style controls to the very
            // back of the queue. (First real-app run: the explorer filled 3 of 4 signup fields,
            // then tapped the sheet's Close button.) Bounded: each field is typed once
            // (actionCounts guard), so this can never trap the explorer on a screen.
            // Tree-based (not pool-based): the candidate pool empties as elements get acted on
            // (tried-here dedup etc.), but the form is still there — steering must see the real
            // screen or it abandons a form whose remaining field the pool has dropped (observed:
            // signup's Confirm Password missing from the pool while hittable in the tree).
            // Termination is per-field via typedFieldKeys, so this can never loop.
            let treeHasFields = !credentialFlowLocked && elements.contains(where: { isTextField($0.type) })
            let unfilledFields = credentialFlowLocked ? [SimpleElement]() : elements.filter {
                isTextField($0.type) && $0.isEnabled && $0.isHittable
                    && fieldLooksUnfilled($0, screen: titleStr, typedKeys: typedFieldKeys)
            }
            if treeHasFields {
                // Observability for form steering: which fields the pool actually contains vs the
                // full tree, so field-skipped bugs are diagnosable from any run log.
                let treeFields = elements.filter { isTextField($0.type) }
                let poolDesc = activeCandidates.filter { isTextField($0.type) }
                    .map { "\(actionKey(for: $0))@\(Int($0.frame.midY))" }.joined(separator: ",")
                let treeDesc = treeFields.map { "\(Int($0.frame.midY)):h\($0.isHittable ? 1 : 0)e\($0.isEnabled ? 1 : 0)" }.joined(separator: ",")
                print("OCQA_STATE:form_steering step=\(actionCount) pool=[\(poolDesc)] tree=[\(treeDesc)] unfilled=\(unfilledFields.count) kb=\(app.keyboards.firstMatch.exists ? 1 : 0)")
            }
            if let nextField = unfilledFields.min(by: { $0.frame.minY < $1.frame.minY }) {
                let nextKey = actionKey(for: nextField)
                sorted = [nextField] + sorted.filter { actionKey(for: $0) != nextKey }
                let (dismiss, rest) = sorted.dropFirst().reduce(into: ([SimpleElement](), [SimpleElement]())) {
                    if isDismissControl($1) { $0.0.append($1) } else { $0.1.append($1) }
                }
                sorted = [nextField] + rest + dismiss
            } else if treeHasFields, !app.keyboards.firstMatch.exists,
                      let submit = sorted.first(where: { isLikelySubmitControl($0) && (actionCounts[actionKey(for: $0)] ?? 0) == 0 }) {
                let submitKey = actionKey(for: submit)
                sorted = [submit] + sorted.filter { actionKey(for: $0) != submitKey }
            } else if treeHasFields, app.keyboards.firstMatch.exists,
                      (actionCounts["kbreveal:\(titleStr)"] ?? 0) < max(2, elements.filter { isTextField($0.type) }.count) {
                // With the keyboard up, field values are UNRELIABLE (a never-typed SecureField can
                // read as filled) and the submit may be occluded — settle the keyboard before
                // choosing a submit or leaving. (Observed live: submit tapped before Confirm
                // Password was filled → "Passwords do not match.") Bounded per screen by field
                // count so a stubborn keyboard can't loop this forever.
                actionCounts["kbreveal:\(titleStr)", default: 0] += 1
                dismissKeyboardIfNeeded()
                actionCount += 1
                repeatedStateCount = 0 // settling the keyboard is progress, not a frozen screen
                print("OCQA_ACTION:{\"type\":\"keyboard_dismiss\",\"reason\":\"reveal_submit_after_fill\",\"step\":\(actionCount),\"screen\":\"\(escapedTitle)\",\"narrative\":\"\(escapeJSON("Hiding the keyboard to look for the form's submit button."))\"}")
                Thread.sleep(forTimeInterval: 0.3)
                emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                continue
            } else if (screenRole == "login" || screenRole == "signup"),
                      !app.keyboards.firstMatch.exists,
                      screenTextEntryCount[titleStr, default: 0] >= 2,
                      // Interactable controls only — a static TITLE like "Create Account" matches
                      // the submit tokens but is not a control the user can tap.
                      !elements.contains(where: { isInteractable($0.type) && $0.isEnabled && isLikelySubmitControl($0) }),
                      !reportedIssueKeys.contains("nosubmit:\(titleStr)") {
                // A credentials form we FILLED (≥2 fields) with the keyboard down and still no
                // submit control anywhere in the tree — the user cannot complete this flow.
                // Found on a real app: a signup sheet with four fields and only a Close button.
                // Scoped to login/signup roles: settings-style forms legitimately auto-save.
                reportedIssueKeys.insert("nosubmit:\(titleStr)")
                let issueTitle = "Form has no submit control: \(titleStr)"
                issues.append((type: "form_no_submit", severity: "medium", title: issueTitle,
                               desc: "Filled the form on '\(titleStr)' but found no button to submit it — the flow cannot be completed."))
                print("OCQA_ISSUE:{\"type\":\"form_no_submit\",\"severity\":\"medium\",\"title\":\"\(escapeJSON(issueTitle))\",\"screen\":\"\(escapedTitle)\",\"step\":\(actionCount)}")
            }

            // ---- Numeric-grid (calendar) handling ----
            // Day cells in a booking calendar are value-selection, not navigation — each tap
            // "succeeds" without a new state, so a month of cells can eat the whole budget
            // (observed live: 3,4,5,6,7,8 tapped in sequence until the run died). After two
            // bare-numeric buttons on this screen have been tried, push the rest to the back.
            let numericTriedHere = (screenActionsTried[titleStr] ?? []).filter {
                $0.hasPrefix("label:") && Int($0.dropFirst("label:".count)) != nil
            }.count
            if numericTriedHere >= 2 {
                let (numericCells, others) = sorted.reduce(into: ([SimpleElement](), [SimpleElement]())) {
                    if Int($1.label.trimmingCharacters(in: .whitespaces)) != nil { $0.0.append($1) } else { $0.1.append($1) }
                }
                if !numericCells.isEmpty { sorted = others + numericCells }
            }

            guard let target = sorted.first else { explorationStopCause = "frontier-drained"; break }

            if !isTextField(target.type) {
                dismissKeyboardIfNeeded()
            }

            // Compare with the screen immediately before the action, after keyboard dismissal.
            let preContentSig = contentSignature(readUITree(app))
            let actionDesc = performSmartAction(
                on: target,
                in: app,
                screenTitle: titleStr,
                inputOverrides: inputOverrides,
                elementTapCount: actionCounts[actionKey(for: target), default: 0],
                screenElements: elements,
                screenRole: screenRole
            )
            let key = actionKey(for: target)
            actionCounts[key, default: 0] += 1
            let stateKey = "\(stateHash)|\(key)"
            stateActionCounts[stateKey, default: 0] += 1
            if isTextField(target.type) {
                typedFieldKeys.insert("\(titleStr)|\(key)")
                // Typing changes field VALUES, which the (value-blind) state hash can't see — now
                // that keyboard elements are excluded from the tree, a multi-field fill is a run of
                // identical hashes. That's progress, not a frozen screen: keep the repeated-state
                // counter from false-firing "Unresponsive UI" mid-form.
                repeatedStateCount = 0
            }
            lastActionKey = key
            lastActionFromStateHash = stateHash
            screenActionsTried[titleStr, default: []].insert(key)
            if isTextField(target.type) {
                screenTextEntryCount[titleStr, default: 0] += 1
            }
            pendingTransitionFrom = (title: titleStr, actionKey: key, hash: stateHash)
            actionCount += 1

            let targetName = target.identifier.isEmpty ? target.label : target.identifier
            let escapedTarget = escapeJSON(targetName)
            let actionType = isTextField(target.type) ? "type" : "tap"
            let actionNarrative = narrate(action: actionType, target: target, screenTitle: titleStr, actionDesc: actionDesc)
            let escapedNarrative = escapeJSON(actionNarrative)
            print("OCQA_ACTION:{\"type\":\"\(actionType)\",\"target\":\"\(escapedTarget)\",\"elementType\":\"\(target.type)\",\"step\":\(actionCount),\"x\":\(Int(target.frame.midX)),\"y\":\(Int(target.frame.midY)),\"narrative\":\"\(escapedNarrative)\",\"screen\":\"\(escapedTitle)\"}")

            waitForAnimationsToSettle()

            // ---- Early crash check ----
            // If the action just killed the app, report it NOW — before any tree/submit query below,
            // which would throw "Application is not running" and record a spurious test failure while
            // the crash itself goes unreported. app.state is non-throwing even when the app is dead.
            // (Found on a real app: a login submit terminated the app; the run limped on but emitted
            // no crash finding.) Try one relaunch to distinguish a hard crash from a transient exit.
            let stateAfterAction = app.state
            if stateAfterAction != .runningForeground {
                print("OCQA_STATE:app_left_foreground step=\(actionCount) state=\(stateAfterAction.rawValue)")
                let crashKey = "crash:\(titleStr)|\(key)"
                // A terminated process is already proof of an in-run crash. Relaunching it may
                // succeed, but that must not erase the user-visible failure that just happened.
                if stateAfterAction == .notRunning && !reportedIssueKeys.contains(crashKey) {
                    reportedIssueKeys.insert(crashKey)
                    issues.append((type: "crash", severity: "critical", title: "App crashed after \(actionType) on \(titleStr)",
                                   desc: "The app process terminated after \(actionType) '\(targetName)' on '\(titleStr)'."))
                    print("OCQA_ISSUE:{\"type\":\"crash\",\"severity\":\"critical\",\"title\":\"\(escapeJSON("App crashed after \(actionType) on \(titleStr)"))\",\"screen\":\"\(escapedTitle)\",\"control\":\"\(escapedTarget)\",\"step\":\(actionCount)}")
                }
                app.activate()
                Thread.sleep(forTimeInterval: 3.0)
                if app.state != .runningForeground {
                    if !reportedIssueKeys.contains(crashKey) {
                        reportedIssueKeys.insert(crashKey)
                        issues.append((type: "crash", severity: "critical", title: "App crashed after \(actionType) on \(titleStr)",
                                       desc: "The app terminated after \(actionType) '\(targetName)' on '\(titleStr)' and did not recover on relaunch."))
                        print("OCQA_ISSUE:{\"type\":\"crash\",\"severity\":\"critical\",\"title\":\"\(escapeJSON("App crashed after \(actionType) on \(titleStr)"))\",\"screen\":\"\(escapedTitle)\",\"control\":\"\(escapedTarget)\",\"step\":\(actionCount)}")
                    }
                    explorationStopCause = "app-crashed"
                    break
                }
                print("OCQA_STATE:app_reactivated step=\(actionCount)")
                emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                continue
            }

            // After a submit/login tap, the result is usually a network round-trip. Wait for the
            // screen to actually change (success navigation or inline error) before continuing,
            // so we don't evaluate the next action against a still-loading screen.
            if !isTextField(target.type) && isLikelySubmitControl(target) {
                print("OCQA_STATE:awaiting_submit_result screen=\(escapedTitle) step=\(actionCount)")
                waitForSubmitResult(previousHash: stateHash)
                // Evaluate the submit result. A submit that navigates away OR changes the visible
                // content (an inline "Saved"/"Thanks" confirmation, a validation error) DID have an
                // effect. Only a submit that leaves us on the same screen with NO content change is a
                // genuine failed submit/sign-in.
                let postSubmit = readUITree(app)
                let postSubmitTitle = detectTitle(postSubmit) ?? "Unknown"
                let postSubmitContentChanged = !postSubmit.isEmpty && contentSignature(postSubmit) != preContentSig
                let onAuthScreen = detectedInputs.contains { $0.secure }
                if postSubmitTitle != titleStr {
                    // Moved forward — success. Remember a successful sign-in so a later re-poke of the
                    // login form (after Sign Out) isn't mis-reported as an auth failure.
                    if onAuthScreen { authSucceeded = true }
                } else if !postSubmitContentChanged {
                    // Still on the same screen with no visible change — record it so we stop re-filling
                    // and re-submitting the same form and instead navigate away.
                    failedSubmits[titleStr, default: 0] += 1
                    print("OCQA_STATE:submit_no_change screen=\(escapedTitle) attempts=\(failedSubmits[titleStr, default: 0])")
                    let submitKey = "submitfail:\(titleStr)"
                    // Only a genuine, novel failure counts: a strong submit/sign-in control, an actual
                    // form present, not an already-selected segment, and NOT a login screen we've
                    // already authenticated past (Sign Out → re-login churn, not a product defect).
                    if !reportedIssueKeys.contains(submitKey)
                        && isStrongSubmitControl(target)
                        && !detectedInputs.isEmpty
                        && !target.isSelected
                        && !(onAuthScreen && authSucceeded) {
                        reportedIssueKeys.insert(submitKey)
                        let issueType = onAuthScreen ? "auth_failed" : "submit_failed"
                        let issueTitle = onAuthScreen ? "Sign-in did not succeed" : "Form submission had no effect"
                        let issueDesc = "Tapping '\(targetName)' on '\(titleStr)' left the user on the same screen with no visible change — likely a failed \(onAuthScreen ? "sign-in" : "validation or broken action")."
                        issues.append((type: issueType, severity: "high", title: issueTitle, desc: issueDesc))
                        print("OCQA_ISSUE:{\"type\":\"\(issueType)\",\"severity\":\"high\",\"title\":\"\(escapeJSON(issueTitle))\",\"screen\":\"\(escapedTitle)\",\"control\":\"\(escapedTarget)\",\"step\":\(actionCount)}")
                    }
                }
            } else if !isTextField(target.type) {
                // ---- No-op / dead control detection ----
                // A labeled BUTTON that produces NO visible change (no navigation, no content or
                // value change) is likely a dead control — exactly the "clicking a button does
                // nothing" case. We compare a content signature (labels + values) so controls that
                // only change a value (counters, toggles) are never falsely flagged, exclude
                // selection/value controls, and observe unchanged controls for a bounded window
                // to allow asynchronous updates. NATIVE buttons only (rawValue:9): web buttons/links live
                // inside a WKWebView, whose dynamic DOM changes aren't reliably reflected in the
                // accessibility tree, so we can't measure their responsiveness this way.
                let isButton = target.type.contains("rawValue: 9")
                let isToggle = target.type.contains("Switch") || target.type.contains("Toggle") || target.type.contains("rawValue: 40")
                // Require a human-readable VISIBLE LABEL — not just a dotted developer identifier
                // like "resident.home.curatedForYou" (those are usually containers exposed as buttons,
                // not real tappable controls a user would expect to act).
                let humanLabel = target.label.trimmingCharacters(in: .whitespacesAndNewlines)
                let named = !humanLabel.isEmpty && !isSymbolLikeLabel(humanLabel)
                    && !(humanLabel.contains(".") && !humanLabel.contains(" "))
                let noOpKey = "noop:\(titleStr)|\(key)"
                if isButton && !isToggle && named
                    && !isSelectionOrValueControl(target)
                    && !isInsideSelectionContainer(target)
                    && !isSystemHandoffControl(humanLabel)
                    && app.state == .runningForeground && !reportedIssueKeys.contains(noOpKey) {
                    let remaining = timeoutSeconds - (Date().timeIntervalSince(startTime) - totalWaitSeconds)
                    // A shortened observation is inconclusive, never evidence of a dead control.
                    if remaining >= 8.0 {
                        let response = observeControlResponse(previousContent: preContentSig)
                        if response == .unchanged {
                            reportedIssueKeys.insert(noOpKey)
                            // A dead NAVIGATION control (Back/Close/Done/Cancel) is worse than a dead
                            // feature button: it strands the user on the screen (and strands this
                            // explorer — see the reachability-loss regression it causes). HIGH, not low.
                            let navLabels: Set<String> = ["back", "close", "done", "cancel", "dismiss", "exit"]
                            let isNavControl = navLabels.contains(humanLabel.lowercased())
                            let sev = isNavControl ? "high" : "low"
                            let issueTitle = isNavControl
                                ? "Navigation control does nothing: '\(humanLabel)' — users may be stuck on this screen"
                                : "Control may be unresponsive: '\(humanLabel)'"
                            let issueDesc = "Tapping '\(humanLabel)' on '\(titleStr)' produced no observable navigation, content, selection, or enabled-state change within 8 seconds."
                            issues.append((type: "unresponsive_element", severity: sev, title: issueTitle, desc: issueDesc))
                            print("OCQA_ISSUE:{\"type\":\"unresponsive_element\",\"severity\":\"\(sev)\",\"title\":\"\(escapeJSON(issueTitle))\",\"screen\":\"\(escapedTitle)\",\"control\":\"\(escapeJSON(humanLabel))\",\"step\":\(actionCount)}")
                        }
                    }
                }
            }

            // ---- App left foreground / crash detection ----
            // Check both .exists and .state — external links may cause either to fail
            let stateAfterDelayedChecks = app.state
            let appInForeground = stateAfterDelayedChecks == .runningForeground
            if !appInForeground || !app.exists {
                print("OCQA_STATE:app_left_foreground step=\(actionCount) state=\(stateAfterDelayedChecks.rawValue)")
                let crashKey = "crash:\(titleStr)|\(key)"
                if stateAfterDelayedChecks == .notRunning && !reportedIssueKeys.contains(crashKey) {
                    reportedIssueKeys.insert(crashKey)
                    issues.append((type: "crash", severity: "critical",
                                   title: "App crashed after \(actionType) on \(titleStr)",
                                   desc: "The app process terminated after: \(actionDesc)"))
                    print("OCQA_ISSUE:{\"type\":\"crash\",\"severity\":\"critical\",\"title\":\"\(escapeJSON("App crashed after \(actionType) on \(titleStr)"))\",\"screen\":\"\(escapedTitle)\",\"control\":\"\(escapedTarget)\",\"step\":\(actionCount)}")
                }
                app.activate()
                Thread.sleep(forTimeInterval: 3.0)
                if app.state != .runningForeground {
                    if !reportedIssueKeys.contains(crashKey) {
                        reportedIssueKeys.insert(crashKey)
                        issues.append((type: "crash", severity: "critical",
                                       title: "App not recoverable",
                                       desc: "App left foreground after: \(actionDesc)"))
                        print("OCQA_ISSUE:{\"type\":\"crash\",\"severity\":\"critical\",\"title\":\"App not recoverable\",\"action\":\"\(escapedTarget)\",\"step\":\(actionCount)}")
                    }
                    explorationStopCause = "app-crashed"
                    break
                }
                print("OCQA_STATE:app_reactivated step=\(actionCount)")
                emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
                continue
            }

            // ---- Track transition ----
            stateTransitions.append((from: stateHash, to: "deferred", action: actionDesc))
            print("OCQA_TRANSITION:{\"from\":\"\(escapedTitle)\",\"fromHash\":\"\(stateHash)\",\"to\":\"pending\",\"action\":\"\(escapedTarget)\"}")

            emitProgress(action: actionCount, maxActions: maxActions, states: visitedStates.count)
        }

        // The action budget is checked at the top of the loop. Previously, when the last allowed
        // action navigated, the loop ended before reading the resulting state: screenshots could
        // contain the destination, but OCQA_STATE/TRANSITION evidence (and therefore the shared UI
        // Map) stopped at the source. Resolve exactly one outstanding terminal transition and emit
        // the grounded destination without taking another action.
        if let pending = pendingTransitionFrom, app.state == .runningForeground {
            Thread.sleep(forTimeInterval: 0.4)
            let terminalElements = readUITree(app)
            if !terminalElements.isEmpty {
                let terminalHash = computeHash(terminalElements)
                let terminalTitle = detectTitle(terminalElements) ?? "Unknown"
                knownTransitions["\(pending.title)|\(pending.actionKey)"] = terminalTitle
                pendingTransitionFrom = nil
                if pending.hash != terminalHash {
                    print("OCQA_TRANSITION_RESOLVED:{\"from\":\"\(escapeJSON(pending.title))\",\"fromHash\":\"\(pending.hash)\",\"to\":\"\(escapeJSON(terminalTitle))\",\"toHash\":\"\(terminalHash)\",\"action\":\"\(escapeJSON(pending.actionKey))\"}")
                }
                knownScreenTitles.insert(terminalTitle)
                screenTitles[terminalHash] = terminalTitle
                visitedStates.insert(terminalHash)

                let terminalInputs = detectInputDescriptors(in: terminalElements)
                let terminalInputJSON = terminalInputs.map { descriptor in
                    "{\"key\":\"\(escapeJSON(descriptor.key))\",\"label\":\"\(escapeJSON(descriptor.label))\",\"secure\":\(descriptor.secure ? "true" : "false"),\"placeholder\":\"\(escapeJSON(descriptor.placeholder))\"}"
                }.joined(separator: ",")
                let terminalInteractable = terminalElements.filter { $0.isEnabled && isInteractable($0.type) }
                let terminalRole = classifyScreenRole(title: terminalTitle, elements: terminalElements, inputs: terminalInputs, interactable: terminalInteractable)
                let terminalSummary = describeScreen(title: terminalTitle, role: terminalRole, elements: terminalElements, inputs: terminalInputs, interactable: terminalInteractable)
                let terminalTextJSON = visionTextInventory(terminalElements).map { "\"\(escapeJSON($0))\"" }.joined(separator: ",")
                let terminalControlsJSON = mapControlsJSON(terminalElements)
                print("OCQA_STATE:{\"screen\":\"\(escapeJSON(terminalTitle))\",\"hash\":\"\(terminalHash)\",\"elements\":\(terminalElements.count),\"action\":\(actionCount),\"role\":\"\(escapeJSON(terminalRole))\",\"summary\":\"\(escapeJSON(terminalSummary))\",\"settled\":\(isScreenSettled() ? "true" : "false"),\"atext\":[\(terminalTextJSON)],\"inputs\":[\(terminalInputJSON)],\"controls\":[\(terminalControlsJSON)]}")
            }
        }

        let uniqueScreens = screenTitles.values
        let screenList = Array(Set(uniqueScreens)).sorted().joined(separator: ",")
        didEmitComplete = true
        print("OCQA_COMPLETE:{\"actions\":\(actionCount),\"states\":\(visitedStates.count),\"issues\":\(issues.count),\"screens\":\"\(screenList)\",\"stop\":\"\(explorationStopCause)\",\"timedOut\":\(explorationStopCause == "time-budget" ? "true" : "false")}")

        let finalScreenshot = app.screenshot()
        let finalAttachment = XCTAttachment(screenshot: finalScreenshot)
        finalAttachment.name = "final_state"
        finalAttachment.lifetime = .keepAlways
        add(finalAttachment)
    }

    // MARK: - Helpers

    private struct SimpleElement {
        let type: String
        let identifier: String
        let label: String
        let value: String
        let isSelected: Bool
        let frame: CGRect
        let isEnabled: Bool
        let isHittable: Bool
        let xcElement: XCUIElement?
    }

    /// Compact semantic control inventory for the shared Tapp UI Map. Values are
    /// deliberately excluded: typed credentials and customer content never enter
    /// the map marker. Host-side map normalization performs additional PII redaction.
    private func mapControlsJSON(_ elements: [SimpleElement]) -> String {
        elements.filter { element in
            isInteractable(element.type)
                && (!element.identifier.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || !element.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }.prefix(60).map { element in
            let lower = element.type.lowercased()
            let secure = lower.contains("secure")
            let kind: String
            if lower.contains("textfield") || lower.contains("textview") || lower.contains("rawvalue: 49") || lower.contains("rawvalue: 50") || lower.contains("rawvalue: 52") {
                kind = secure ? "secureField" : "field"
            } else if lower.contains("tab") { kind = "tab" }
            else if lower.contains("switch") || lower.contains("toggle") { kind = "toggle" }
            else if lower.contains("link") { kind = "link" }
            else { kind = "button" }
            let label = element.label.isEmpty ? element.identifier : element.label
            return "{\"kind\":\"\(kind)\",\"type\":\"\(escapeJSON(element.type))\",\"identifier\":\"\(escapeJSON(element.identifier))\",\"accessibilityId\":\"\(escapeJSON(element.identifier))\",\"label\":\"\(escapeJSON(label))\",\"secure\":\(secure ? "true" : "false"),\"enabled\":\(element.isEnabled ? "true" : "false"),\"hittable\":\(element.isHittable ? "true" : "false")}"
        }.joined(separator: ",")
    }

    private func readUITree(_ app: XCUIApplication) -> [SimpleElement] {
        // Check app is accessible before attempting snapshot
        guard app.state == .runningForeground else { return [] }
        // Try snapshot-based read first — single IPC call, ~100x faster
        var elements: [SimpleElement]
        if let snapshotElements = readViaSnapshot(app), !snapshotElements.isEmpty {
            elements = snapshotElements
        } else {
            // Fallback to element-by-element read (pre-Xcode 15 or snapshot failure)
            guard app.state == .runningForeground else { return [] }
            elements = readElementByElement(app)
        }
        // Augment with accessible web content from any WKWebView containers
        elements += extractWebViewElements(app, existingCount: elements.count)

        // The system keyboard is not part of the app's surface. With it in the tree, every form
        // screen's hash flips between keyboard-up/keyboard-down variants — read as a false
        // "navigation loop" (period 2) that aborted exploration mid-form — and its keys inflate
        // the distinct-state count. Drop keyboard-region elements (keeping text fields, which can
        // legitimately sit near the keyboard's top edge); the keyboard itself remains observable
        // via app.keyboards for the settled flag and dismissal logic.
        let kb = app.keyboards.firstMatch
        if kb.exists {
            let kbFrame = kb.frame
            if kbFrame.height > 0 {
                elements = elements.filter { isTextField($0.type) || $0.frame.midY < kbFrame.minY }
            }
        }
        return elements
    }

    /// Extract accessible links/buttons/text from embedded WKWebView containers.
    /// WKWebViews expose a limited accessibility subtree; we harvest what's available.
    private func extractWebViewElements(_ app: XCUIApplication, existingCount: Int) -> [SimpleElement] {
        guard existingCount < 150 else { return [] } // skip if tree already dense
        let safeScreen = screenBounds.width > 0 ? screenBounds : CGRect(x: 0, y: 0, width: 390, height: 844)

        // SNAPSHOT-based harvest — one IPC per webview. The previous per-element version resolved
        // every link/button property with a live query (8+ round-trips per link, each with an idle
        // wait); on a Wikipedia article that was ~40s of "Find the X Link" per few actions and made
        // WebView-heavy apps time out their budget. Property reads on a snapshot are free.
        let firstWV = app.webViews.firstMatch
        guard firstWV.exists else { return [] }

        // Web content loads asynchronously — when we first land on a web screen the accessibility
        // tree may be empty. Give it a moment to populate before harvesting.
        var rootSnap = try? firstWV.snapshot()
        if (rootSnap?.children.isEmpty ?? true) {
            _ = firstWV.links.firstMatch.waitForExistence(timeout: 2.5)
            rootSnap = try? firstWV.snapshot()
        }
        guard let root = rootSnap else { return [] }

        var webElements: [SimpleElement] = []
        var links = 0, buttons = 0, fields = 0, secures = 0, texts = 0

        func harvest(_ snap: XCUIElementSnapshot) {
            guard webElements.count < 60 else { return }
            let frame = snap.frame
            let visible = frame.width > 0 && frame.height > 0
                && frame.origin.x.isFinite && frame.origin.y.isFinite
                && safeScreen.contains(CGPoint(x: frame.midX, y: frame.midY))

            var typeName: String?
            switch snap.elementType {
            case .link:            links += 1;   if links <= 30 { typeName = "Link" }
            case .button:          buttons += 1; if buttons <= 20 { typeName = "Button" }
            case .textField:       fields += 1;  if fields <= 10 { typeName = "TextField" }
            case .secureTextField: secures += 1; if secures <= 5 { typeName = "SecureTextField" }
            case .staticText:      texts += 1
            default: break
            }
            if visible, let typeName {
                webElements.append(SimpleElement(
                    type: typeName,
                    identifier: snap.identifier,
                    label: snap.label,
                    value: (snap.value as? String) ?? "",
                    isSelected: snap.isSelected,
                    frame: frame,
                    isEnabled: snap.isEnabled,
                    isHittable: visible && snap.isEnabled,
                    xcElement: nil // taps fall back to coordinates; typing re-resolves live by frame
                ))
            }
            for child in snap.children {
                guard webElements.count < 60 else { return }
                if let c = child as? XCUIElementSnapshot { harvest(c) }
            }
        }
        harvest(root)

        print("OCQA_STATE:webview_probe links=\(links) buttons=\(buttons) staticTexts=\(texts) textFields=\(fields) harvested=\(webElements.count)")
        return webElements
    }

    /// Reads the full UI tree via a single snapshot() call — dramatically faster than
    /// per-element queries since it's one IPC round-trip for the entire hierarchy.
    private func readViaSnapshot(_ app: XCUIApplication) -> [SimpleElement]? {
        guard let snapshot = try? app.snapshot() else { return nil }

        var elements: [SimpleElement] = []
        let limit = 200
        let safeScreen = screenBounds.width > 0 ? screenBounds : CGRect(x: 0, y: 0, width: 500, height: 1000)

        func walk(_ snap: XCUIElementSnapshot) {
            guard elements.count < limit else { return }

            let frame = snap.frame
            if frame.width > 0, frame.height > 0,
               frame.origin.x.isFinite, frame.origin.y.isFinite,
               frame.width.isFinite, frame.height.isFinite {

                let hittable = snap.isEnabled && safeScreen.contains(CGPoint(x: frame.midX, y: frame.midY))
                elements.append(SimpleElement(
                    type: String(describing: snap.elementType),
                    identifier: snap.identifier,
                    label: snap.label ?? "",
                    value: (snap.value as? String) ?? "",
                    isSelected: snap.isSelected,
                    frame: frame,
                    isEnabled: snap.isEnabled,
                    isHittable: hittable,
                    xcElement: nil
                ))
            }

            for child in snap.children {
                guard elements.count < limit else { return }
                if let childSnap = child as? XCUIElementSnapshot {
                    walk(childSnap)
                }
            }
        }

        walk(snapshot)
        return elements
    }

    /// Fallback element-by-element read — slower but works on all Xcode versions.
    private func readElementByElement(_ app: XCUIApplication) -> [SimpleElement] {
        var elements: [SimpleElement] = []
        let query = app.descendants(matching: .any)
        _ = query.firstMatch.waitForExistence(timeout: 5)
        let count = query.count

        let safeScreen = screenBounds.width > 0 ? screenBounds : CGRect(x: 0, y: 0, width: 500, height: 1000)

        for i in 0..<min(count, 150) {
            let el = query.element(boundBy: i)
            guard el.exists else { continue }

            let frame = el.frame
            guard frame.width > 0, frame.height > 0,
                  frame.origin.x.isFinite, frame.origin.y.isFinite,
                  frame.width.isFinite, frame.height.isFinite else { continue }

            let hittable = el.isEnabled && safeScreen.contains(CGPoint(x: frame.midX, y: frame.midY))

            elements.append(SimpleElement(
                type: String(describing: el.elementType),
                identifier: el.identifier,
                label: el.label,
                value: (el.value as? String) ?? "",
                isSelected: el.isSelected,
                frame: frame,
                isEnabled: el.isEnabled,
                isHittable: hittable,
                xcElement: el
            ))
        }
        return elements
    }

    private func actionKey(for element: SimpleElement) -> String {
        let id = element.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        if !id.isEmpty { return "id:\(id)" }
        let label = element.label.trimmingCharacters(in: .whitespacesAndNewlines)
        if !label.isEmpty { return "label:\(label)" }

        let bucketX = Int(element.frame.midX / 80)
        let bucketY = Int(element.frame.midY / 72)
        if element.type.contains("Cell") || element.type.contains("rawValue: 75") {
            return "anonCell:\(bucketY)"
        }
        if element.type.contains("Button") || element.type.contains("rawValue: 9") {
            return "anonButton:\(bucketX)x\(bucketY)"
        }
        return "anon:\(bucketX)x\(bucketY):\(element.type)"
    }

    /// Structural fingerprint of a screen.
    /// Identity = (element type, stable identifier if present, interactability, coarse grid position).
    /// Free-text labels are deliberately excluded so cosmetic changes
    /// (greetings, counts, timestamps, badges) don't fork a screen into duplicates.
    /// Acceptance: "Good Evening Luis" and "Good Morning Luis" hash identical.
    private func computeHash(_ elements: [SimpleElement]) -> String {
        let structure = elements.map { el -> String in
            let id = el.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
            let interactable = isInteractable(el.type) ? "1" : "0"
            // 40px grid: stable against minor reflows but still distinguishes layouts.
            let gridX = Int(el.frame.midX / 40)
            let gridY = Int(el.frame.midY / 40)
            return "\(el.type):\(id):\(interactable):\(gridX):\(gridY)"
        }.sorted().joined(separator: "|")
        var hash: UInt64 = 5381
        for byte in structure.utf8 {
            hash = ((hash << 5) &+ hash) &+ UInt64(byte)
        }
        return String(hash, radix: 16)
    }

    /// Affordance fingerprint: a hash of the SET of labels of *content* interactable elements — i.e.
    /// *what you can do* on a screen, EXCLUDING global navigation (tab bar) and the back button
    /// (which appear on nearly every screen). Unlike computeHash (which keys on element
    /// type/identifier/position and so gives a different value to every screen whose nav-title
    /// differs), this collapses structurally-identical sibling screens that offer the same actions
    /// (e.g. a list of detail screens reachable from one hub) while keeping screens whose action set
    /// differs distinct — an error screen's "Retry"/"Warning" or an empty state's "Add Report" keep
    /// those screens separate, so a template-skip built on this never skips a screen that hides a
    /// finding. Returns the content-affordance count too: a screen with ZERO content affordances
    /// (just text/a spinner — e.g. a changelog or a loading screen) is deliberately NOT eligible to
    /// form a template, because its identity lives in its text (which we can't fingerprint) and may
    /// hide a finding. (Empirically validated against real captured UI trees before adopting.)
    private func affordanceFingerprint(_ elements: [SimpleElement]) -> (fingerprint: String, contentCount: Int) {
        var labels = Set<String>()
        for el in elements where isInteractable(el.type) {
            if isNavBackButton(el) || isLikelyGlobalNavigation(el, screenBounds: screenBounds) { continue }
            let label = el.label.trimmingCharacters(in: .whitespacesAndNewlines)
            let id = el.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
            let key = (label.isEmpty ? id : label).lowercased()
            if !key.isEmpty { labels.insert(key) }
        }
        let joined = labels.sorted().joined(separator: "|")
        var hash: UInt64 = 5381
        for byte in joined.utf8 {
            hash = ((hash << 5) &+ hash) &+ UInt64(byte)
        }
        return (String(hash, radix: 16), labels.count)
    }

    /// Dismiss any launch-time sheet/modal (e.g. a "Get Started" welcome sheet) then walk back to the
    /// navigation root and reset to the first tab if the app has a tab bar. Used at the start of
    /// autonomous exploration so wandering/coverage logic always starts from a stable, canonical
    /// screen rather than a one-time onboarding modal. NOT used by flow replay — a Flow's own first
    /// step (e.g. `tap: Continue`) is expected to dismiss a launch sheet if the recording/grounding
    /// captured one; the caller emits an OCQA_STATE for the true initial screen before calling this,
    /// so exploration/grounding never swallows a launch-time sheet without a trace.
    private func navigateToRootScreen(actionCount: inout Int) {
        // First dismiss any sheets. Every dismissal that actually changes the screen is emitted as
        // a real OCQA_ACTION so the coverage graph gets a genuine launch-screen → root edge — without
        // it the launch screen is an island: the Flows visual editor can't script past it, and a
        // flow authored from the (only-connected) post-dismiss root fails on fresh replay, which
        // launches to the undismissed sheet.
        for _ in 0..<3 {
            let preElements = readUITree(app)
            let preTitle = detectTitle(preElements)
            // Conservative dismiss controls first (unambiguous close semantics, safe anywhere).
            // Primary-CTA labels (Continue/Get Started/…) are only tried when a modal is actually
            // occluding the app's own chrome — on a plain root screen a "Continue" is a normal
            // navigation (e.g. a wizard) and must be left to exploration proper, not the preamble.
            var candidates = ["Close", "Cancel", "Done", "Dismiss"]
            if isLikelySheetPresented() {
                candidates += ["Continue", "Get Started", "Not Now", "Skip", "OK", "Maybe Later"]
            }
            var tappedLabel: String? = nil
            for label in candidates {
                let btn = app.buttons.byText(label)
                if btn.exists && btn.isHittable {
                    btn.tap()
                    Thread.sleep(forTimeInterval: 0.5)
                    tappedLabel = label
                    break
                }
            }
            if tappedLabel == nil {
                // Try swiping down to dismiss sheet
                let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
                let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.9))
                start.press(forDuration: 0.1, thenDragTo: end)
                Thread.sleep(forTimeInterval: 0.5)
            }
            let postElements = readUITree(app)
            let postTitle = detectTitle(postElements)
            if postTitle == preTitle { break } // didn't change — no more sheets
            // The screen changed: record the dismissal as a normal action so the transition is a
            // real, replayable edge (tap) or at least a visible one (swipe) in the coverage graph.
            actionCount += 1
            if let label = tappedLabel {
                print("OCQA_ACTION:{\"type\":\"tap\",\"target\":\"\(escapeJSON(label))\",\"reason\":\"launch_sheet_dismiss\",\"step\":\(actionCount),\"screen\":\"\(escapeJSON(preTitle ?? "Unknown"))\",\"narrative\":\"\(escapeJSON("Dismissing the launch screen via '\(label)'."))\"}")
                print("OCQA_TRANSITION_RESOLVED:{\"from\":\"\(escapeJSON(preTitle ?? "Unknown"))\",\"to\":\"\(escapeJSON(postTitle ?? "Unknown"))\",\"action\":\"\(escapeJSON(label))\",\"type\":\"tap\"}")
            } else {
                print("OCQA_ACTION:{\"type\":\"swipe\",\"direction\":\"down\",\"reason\":\"launch_sheet_dismiss\",\"step\":\(actionCount),\"screen\":\"\(escapeJSON(preTitle ?? "Unknown"))\",\"narrative\":\"\(escapeJSON("Swiping down to dismiss the launch sheet."))\"}")
                print("OCQA_TRANSITION_RESOLVED:{\"from\":\"\(escapeJSON(preTitle ?? "Unknown"))\",\"to\":\"\(escapeJSON(postTitle ?? "Unknown"))\",\"action\":\"swipe down\",\"type\":\"swipe\"}")
            }
        }
        // Then go back through navigation stack (only via verified back buttons, never toolbar actions)
        for _ in 0..<10 {
            if let navBack = safeNavBarBackButton() {
                navBack.tap()
                Thread.sleep(forTimeInterval: 0.5)
            } else {
                break
            }
        }
        // If a visible tab bar exists, reset to the first tab. Avoid blind taps for non-tab apps.
        let rootElements = readUITree(app)
        let rootInteractable = rootElements.filter { $0.isEnabled && $0.isHittable && isInteractable($0.type) }
        if hasVisibleGlobalNavigation(rootInteractable, screenBounds: screenBounds) {
            tapTab(atRotationIndex: 0)
            Thread.sleep(forTimeInterval: 0.5)
        }
        print("OCQA_STATE:navigated_to_root")
    }

    /// True when a modal overlay is likely covering the app's own chrome: a tab bar or navigation
    /// bar that EXISTS but is not hittable is occluded by a presented sheet/fullscreen cover. On a
    /// plain root screen (wizard step, form) all chrome is hittable, so this stays false and the
    /// preamble won't tap navigation-y CTAs like "Continue" that aren't dismissals there.
    private func isLikelySheetPresented() -> Bool {
        let tabBar = app.tabBars.firstMatch
        if tabBar.exists && !tabBar.isHittable { return true }
        for bar in app.navigationBars.allElementsBoundByIndex where bar.exists && !bar.isHittable {
            return true
        }
        return false
    }

    /// The frontmost navigation bar's title, or nil. When sheets stack multiple bars, prefer the
    /// last (frontmost) one. This is the canonical XCUITest way to identify a screen — far more
    /// reliable than scraping static text, which picks up section headers and list rows.
    private func navigationBarTitle() -> String? {
        let bars = app.navigationBars.allElementsBoundByIndex.filter { $0.exists }
        guard !bars.isEmpty else { return nil }
        // Frontmost first: a nav bar behind a presented sheet is not hittable, so a hittable bar
        // (the sheet's own) wins. This is what makes a composer/detail sheet read as its real
        // title (e.g. "New Task") instead of the screen underneath it ("Todo List").
        let ordered = bars.sorted { ($0.isHittable ? 1 : 0) > ($1.isHittable ? 1 : 0) }
        for bar in ordered {
            if let title = titleFromBar(bar) { return title }
        }
        return nil
    }

    private func titleFromBar(_ bar: XCUIElement) -> String? {
        guard bar.exists else { return nil }
        let id = bar.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        if !id.isEmpty, isLikelyTitleText(id) { return id }
        // SwiftUI sometimes leaves the bar's identifier empty and renders the title as a
        // static-text child instead.
        let child = bar.staticTexts.allElementsBoundByIndex
            .first { $0.exists && !$0.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        if let child {
            let lbl = normalizeVisibleText(child.label)
            if !lbl.isEmpty, isLikelyTitleText(lbl) { return lbl }
        }
        return nil
    }

    /// Content fingerprint including labels + values — unlike computeHash (which deliberately
    /// ignores free text), this changes when a control updates a value (counter, toggle, inline
    /// text). Used to tell a genuinely dead button ("nothing happened") from one that only changed
    /// a value.
    private func contentSignature(_ elements: [SimpleElement]) -> String {
        elements.map { "\($0.type)|\($0.identifier)|\($0.label)|\($0.value)|\($0.isSelected)|\($0.isEnabled)" }.sorted().joined(separator: "~")
    }

    private enum ControlResponse { case changed, unchanged, unobserved }

    /// Stable element counts only establish that animations settled; they say nothing about a
    /// pending network response. Exit immediately on a semantic change, but require the full
    /// observation window before reporting a no-op. Missing trees and ongoing loading cannot
    /// establish that a control is inert.
    private func observeControlResponse(previousContent: String, timeout: TimeInterval = 8.0) -> ControlResponse {
        guard !previousContent.isEmpty else { return .unobserved }
        let deadline = Date().addingTimeInterval(timeout)
        while true {
            guard app.state == .runningForeground else { return .unobserved }
            let current = readUITree(app)
            guard !current.isEmpty else { return .unobserved }
            if contentSignature(current) != previousContent { return .changed }
            if Date() >= deadline {
                return hasIndeterminateLoadingIndicator() ? .unobserved : .unchanged
            }
            Thread.sleep(forTimeInterval: min(0.25, max(0, deadline.timeIntervalSinceNow)))
        }
    }

    /// Machine identifiers sometimes leak into a11y titles — mangled runtime type names
    /// ("_TtGC7SwiftUI32NavigationStackHosting", "_UIContextMenuActionsOnlyView") and raw hex
    /// asset/state ids ("5aadc347c4d963a0") — never a real screen title, and they read as broken
    /// output on every finding/coverage row they touch.
    private func isMangledTypeName(_ s: String) -> Bool {
        if s.hasPrefix("_") { return true }
        if !s.contains(" ") && (s.contains("SwiftUI") || s.contains("Hosting") || s.contains("ViewController")) { return true }
        // Long all-hex token (an image/state id) with no spaces.
        if s.count >= 12, !s.contains(" "), s.allSatisfy({ $0.isHexDigit }) { return true }
        // Module.Class identifiers ("Wikipedia.SinglePageWebView") — dotted CamelCase with no
        // spaces. Titles like "Node.js" survive (component after the dot starts lowercase).
        if !s.contains(" "),
           s.range(of: "^[A-Za-z][A-Za-z0-9]*\\.[A-Z][A-Za-z0-9.]*$", options: .regularExpression) != nil {
            return true
        }
        return false
    }

    private func detectTitle(_ elements: [SimpleElement]) -> String? {
        // Most reliable signal: the SwiftUI navigation-bar title (queried live).
        if let navTitle = navigationBarTitle(), !isMangledTypeName(navTitle) { return navTitle }

        // NavigationBar = rawValue: 74 (snapshot fallback)
        if let navTitle = elements.first(where: { $0.type.contains("rawValue: 74") || $0.type.contains("NavigationBar") }) {
            if !navTitle.identifier.isEmpty, !isMangledTypeName(navTitle.identifier) { return navTitle.identifier }
            if !navTitle.label.isEmpty, !isMangledTypeName(navTitle.label) { return navTitle.label }
        }

        let screenHeight = screenBounds.height > 0 ? screenBounds.height : 900
        let screenWidth = screenBounds.width > 0 ? screenBounds.width : 390
        let centerX = screenWidth / 2

        let staticTexts = elements
            .filter { isStaticTextType($0.type) }
            .map { ($0, normalizeVisibleText($0.label)) }
            .filter { !$0.1.isEmpty && isLikelyTitleText($0.1) }

        // Prefer centered, prominent text in upper ~65% of screen.
        let centeredCandidates = staticTexts
            .filter { item in
                let el = item.0
                return el.frame.minY < screenHeight * 0.65
                    && abs(el.frame.midX - centerX) <= screenWidth * 0.22
                    && el.frame.width >= screenWidth * 0.22
                    && el.frame.height <= 64
            }
            .sorted { lhs, rhs in
                let l = lhs.0
                let r = rhs.0
                if abs(l.frame.midX - centerX) != abs(r.frame.midX - centerX) {
                    return abs(l.frame.midX - centerX) < abs(r.frame.midX - centerX)
                }
                if l.frame.minY != r.frame.minY {
                    return l.frame.minY < r.frame.minY
                }
                return (l.frame.width * l.frame.height) > (r.frame.width * r.frame.height)
            }

        if let best = centeredCandidates.first?.1 {
            return best
        }

        // Fallback to upper text region with broader threshold.
        let topCandidates = staticTexts
            .filter { $0.0.frame.minY < screenHeight * 0.45 }
            .sorted { lhs, rhs in
                let l = lhs.0
                let r = rhs.0
                let lArea = l.frame.width * l.frame.height
                let rArea = r.frame.width * r.frame.height
                if lArea != rArea { return lArea > rArea }
                return abs(l.frame.midX - centerX) < abs(r.frame.midX - centerX)
            }

        if let top = topCandidates.first?.1 {
            return top
        }

        // Final fallback for tabbed root screens where no good header text is visible.
        if let tabTitle = selectedTabTitle(), !tabTitle.isEmpty {
            return tabTitle
        }

        // Last resort: the topmost meaningful on-screen text. For custom SwiftUI screens that
        // expose no nav bar or centered header, this beats labelling everything "Unknown".
        if let firstText = collectVisibleTexts(elements, limit: 1).first {
            return firstText
        }

        return nil
    }

    private func isInteractable(_ type: String) -> Bool {
        let interactableRawValues = [9, 39, 40, 42, 43, 49, 50, 53, 54, 56, 75]
        for rv in interactableRawValues {
            if type.contains("rawValue: \(rv)") { return true }
        }
        let types = ["Button", "TextField", "SecureTextField", "Link", "Cell",
                     "Switch", "Slider", "Tab", "MenuItem", "SegmentedControl",
                     "Picker", "Toggle", "Stepper", "DatePicker"]
        return types.contains(where: { type.contains($0) })
    }

    private func isTextField(_ type: String) -> Bool {
        // 52 = textView — chat composers/notes boxes; typeable exactly like fields.
        return type.contains("TextField") || type.contains("SecureTextField") || type.contains("TextView") ||
               type.contains("rawValue: 49") || type.contains("rawValue: 50") || type.contains("rawValue: 52")
    }

    /// Secure (password) field. The runtime reports the type as "rawValue: 50", NOT the friendly
    /// "SecureTextField" string — checking only the latter missed password fields, which broke
    /// password masking, auth-vs-form classification, and login screen-role detection.
    private func isSecureTextField(_ type: String) -> Bool {
        return type.contains("SecureTextField") || type.contains("rawValue: 50")
    }

    /// Checks if an element is likely an external link that will leave the app
    private func isExternalLink(_ element: SimpleElement) -> Bool {
        let text = (element.identifier + " " + element.label).lowercased()
        let externalPrefixes = ["open in ", "download on ", "get it on ", "available on ", "order on ", "buy on "]
        if externalPrefixes.contains(where: { text.contains($0) }) { return true }
        // Legal / help / "learn more" links open web content (in-app browser or Safari) that is
        // out of QA scope AND a hang trap: the external page may never reach idle, so the NEXT
        // XCUITest query blocks to its 60s timeout and ABORTS the whole run (observed on Wikipedia
        // onboarding: tapping "Privacy policy" ended the run). Match whole words so app content
        // like a "Terms" tab isn't wrongly skipped.
        let externalWordSets: [[String]] = [
            ["privacy", "policy"], ["terms", "of", "service"], ["terms", "of", "use"],
            ["terms", "and", "conditions"], ["cookie", "policy"], ["learn", "more", "about"],
        ]
        let words = Set(text.split(whereSeparator: { !$0.isLetter }).map(String.init))
        return externalWordSets.contains { $0.allSatisfy(words.contains) }
    }

    /// The leading navigation-bar back button (top-left). It shouldn't be a primary exploration
    /// candidate — otherwise the explorer leaves a screen before exploring/scrolling it. Going back
    /// is still handled explicitly as a recovery action (tryGoBack) once the screen is exhausted.
    private func isNavBackButton(_ element: SimpleElement) -> Bool {
        guard element.type.contains("Button") || element.type.contains("rawValue: 9") else { return false }
        let h = screenBounds.height > 0 ? screenBounds.height : 900
        let w = screenBounds.width > 0 ? screenBounds.width : 390
        return element.frame.midY < h * 0.12 && element.frame.midX < w * 0.22
    }

    private func isLikelyGlobalNavigation(_ element: SimpleElement, screenBounds: CGRect) -> Bool {
        let screenHeight = screenBounds.height > 0 ? screenBounds.height : 1000
        let bottomZoneThreshold = screenHeight * 0.88
        let inBottomZone = element.frame.midY >= bottomZoneThreshold

        // Tab bar elements (rawValue: 53 = TabBar, 54 = Tab)
        if element.type.contains("rawValue: 53") || element.type.contains("rawValue: 54") ||
           element.type.contains("TabBar") || element.type.contains("Tab") {
            return true
        }

        // Only treat bottom-zone elements as global nav if they also match nav tokens
        if inBottomZone {
            let navTokens = ["home", "profile", "account", "settings", "menu", "more", "dashboard", "tasks", "inbox", "search", "activity", "explore"]
            let text = (element.identifier + " " + element.label).lowercased()
            return navTokens.contains { text.contains($0) }
        }

        return false
    }

    private func selectedTabTitle() -> String? {
        let selectedPred = NSPredicate(format: "isSelected == 1")
        let selected = app.tabBars.buttons.matching(selectedPred).allElementsBoundByIndex
            .first { $0.exists && !$0.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        if let selected {
            return selected.label.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        let allTabs = app.tabBars.buttons.allElementsBoundByIndex
            .filter { $0.exists && $0.isHittable && !$0.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        if allTabs.count >= 2 {
            return allTabs.first?.label.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return nil
    }

    private func tapTab(atRotationIndex tabIdx: Int) {
        let allTabs = app.tabBars.buttons.allElementsBoundByIndex
            .filter { $0.exists && $0.isHittable }
            .sorted { $0.frame.midX < $1.frame.midX }

        if !allTabs.isEmpty {
            let safeIdx = max(0, min(tabIdx, allTabs.count - 1))
            allTabs[safeIdx].tap()
            return
        }

        // Fallback for tab bars that don't expose buttons reliably in this runtime.
        let tabBarY = screenBounds.height > 0 ? screenBounds.height - 30 : 820.0
        let screenW = screenBounds.width > 0 ? screenBounds.width : 402.0
        let tabPositions: [CGFloat] = [0.12, 0.31, 0.5, 0.69, 0.88]
        let safeIdx = max(0, min(tabIdx, tabPositions.count - 1))
        let xPos = screenW * tabPositions[safeIdx]
        app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: xPos, dy: tabBarY)).tap()
    }

    // MARK: - Directed (targeted) exploration

    /// Beeline from the current (root) screen to `target` as fast as possible by tapping each
    /// control label in `route` (learned from prior runs). Emits the same OCQA markers as normal
    /// exploration so the path is recorded and narrated ("Heading to X: tapping Y").
    @discardableResult
    private func beelineToTarget(target: String, route: [String], actionCount: inout Int, maxActions: Int) -> Bool {
        print("OCQA_STATE:directed_start target=\(escapeJSON(target)) route_len=\(route.count)")
        if currentTitleMatches(target) {
            print("OCQA_STATE:directed_reached target=\(escapeJSON(target)) step=\(actionCount)")
            emitPrExplorationTarget(status: "observed", screen: target)
            return true
        }
        for (routeIndex, label) in route.enumerated() {
            if actionCount >= maxActions { break }
            let elements = readUITree(app)
            let titleStr = detectTitle(elements) ?? "Unknown"
            let escapedTitle = escapeJSON(titleStr)
            let inputs = detectInputDescriptors(in: elements)
            let interactable = elements.filter { $0.isEnabled && isInteractable($0.type) }
            let role = classifyScreenRole(title: titleStr, elements: elements, inputs: inputs, interactable: interactable)
            let summary = describeScreen(title: titleStr, role: role, elements: elements, inputs: inputs, interactable: interactable)
            print("OCQA_STATE:{\"screen\":\"\(escapedTitle)\",\"hash\":\"\(computeHash(elements))\",\"elements\":\(elements.count),\"action\":\(actionCount),\"role\":\"\(escapeJSON(role))\",\"summary\":\"\(escapeJSON(summary))\",\"inputs\":[]}")

            let directedTimeout = routeIndex < routeTimeouts.count ? routeTimeouts[routeIndex] : 0
            let tapped = tapControlByLabel(label, timeoutSeconds: directedTimeout)
            actionCount += 1
            let narrative = "Heading to \(target): tapping \(label)."
            print("OCQA_ACTION:{\"type\":\"tap\",\"target\":\"\(escapeJSON(label))\",\"reason\":\"directed_route\",\"step\":\(actionCount),\"screen\":\"\(escapedTitle)\",\"narrative\":\"\(escapeJSON(narrative))\"}")
            if !tapped {
                print("OCQA_STATE:directed_step_missed label=\(escapeJSON(label)) step=\(actionCount)")
            }
            waitForAnimationsToSettle()
            let afterElements = readUITree(app)
            let afterTitle = detectTitle(afterElements) ?? "Unknown"
            let afterInputs = detectInputDescriptors(in: afterElements)
            let afterInteractable = afterElements.filter { $0.isEnabled && isInteractable($0.type) }
            let afterRole = classifyScreenRole(title: afterTitle, elements: afterElements, inputs: afterInputs, interactable: afterInteractable)
            let afterSummary = describeScreen(title: afterTitle, role: afterRole, elements: afterElements, inputs: afterInputs, interactable: afterInteractable)
            let afterControls = mapControlsJSON(afterElements)
            print("OCQA_STATE:{\"screen\":\"\(escapeJSON(afterTitle))\",\"hash\":\"\(computeHash(afterElements))\",\"elements\":\(afterElements.count),\"action\":\(actionCount),\"role\":\"\(escapeJSON(afterRole))\",\"summary\":\"\(escapeJSON(afterSummary))\",\"inputs\":[],\"controls\":[\(afterControls)]}")
            if titleStr.caseInsensitiveCompare(afterTitle) != .orderedSame {
                print("OCQA_TRANSITION_RESOLVED:{\"from\":\"\(escapedTitle)\",\"to\":\"\(escapeJSON(afterTitle))\",\"action\":\"\(escapeJSON(label))\"}")
            }
            emitProgress(action: actionCount, maxActions: maxActions, states: 0)
            if afterTitle.caseInsensitiveCompare(target) == .orderedSame {
                print("OCQA_STATE:directed_reached target=\(escapeJSON(target)) step=\(actionCount)")
                emitPrExplorationTarget(status: "observed", screen: afterTitle)
                return true
            }
        }
        let reached = currentTitleMatches(target)
        print("OCQA_STATE:directed_\(reached ? "reached" : "not_reached") target=\(escapeJSON(target)) step=\(actionCount)")
        emitPrExplorationTarget(status: reached ? "observed" : "failed", screen: reached ? target : "", error: reached ? "" : "The observed UI Map path did not reach its target screen")
        return reached
    }

    private func emitPrExplorationTarget(status: String, screen: String, error: String = "") {
        guard !prExplorationTargetId.isEmpty else { return }
        let errorField = error.isEmpty ? "" : ",\"error\":\"\(escapeJSON(error))\""
        print("OCQA_PR_TARGET:{\"targetId\":\"\(escapeJSON(prExplorationTargetId))\",\"status\":\"\(escapeJSON(status))\",\"screen\":\"\(escapeJSON(screen))\"\(errorField)}")
    }

    private func currentTitleMatches(_ target: String) -> Bool {
        guard !target.isEmpty else { return false }
        let current = detectTitle(readUITree(app)) ?? ""
        return current.caseInsensitiveCompare(target) == .orderedSame
    }

    /// Tap a control identified by its visible label/title. Tries fast element queries first, then a
    /// case-insensitive contains match, then a coordinate tap on the matching snapshot element.
    @discardableResult
    private func tapControlByLabel(_ label: String, timeoutSeconds: TimeInterval = 0) -> Bool {
        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let deadline = Date().addingTimeInterval(max(0, timeoutSeconds))
        repeat {
            for query in [app.buttons, app.cells, app.links, app.staticTexts] {
                let el = query.byText(trimmed)
                if el.exists && el.isHittable { el.tap(); return true }
            }
            let exact = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", trimmed)).allElementsBoundByIndex
            if let match = exact.first(where: { $0.exists && $0.isHittable }) { match.tap(); return true }
            let contains = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", trimmed)).allElementsBoundByIndex
            if let match = contains.first(where: { $0.exists && $0.isHittable }) { match.tap(); return true }
            // Fall back to the flat snapshot (coordinate tap on the closest label match).
            if let hit = readUITree(app).first(where: {
                $0.isHittable && isInteractable($0.type)
                    && ($0.label.caseInsensitiveCompare(trimmed) == .orderedSame
                        || $0.label.localizedCaseInsensitiveContains(trimmed))
            }) {
                app.coordinate(withNormalizedOffset: .zero)
                    .withOffset(CGVector(dx: hit.frame.midX, dy: hit.frame.midY)).tap()
                return true
            }
            if (exact + contains).contains(where: { $0.exists && !$0.isHittable }) { app.swipeUp() }
            if Date() < deadline { Thread.sleep(forTimeInterval: 0.2) }
        } while Date() < deadline
        return false
    }

    private func hasVisibleGlobalNavigation(_ elements: [SimpleElement], screenBounds: CGRect) -> Bool {
        elements.filter { isLikelyGlobalNavigation($0, screenBounds: screenBounds) }.count >= 2
    }

    private func isAnonymousControl(_ element: SimpleElement) -> Bool {
        element.identifier.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && element.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func isLikelyExploratoryNavigation(_ element: SimpleElement) -> Bool {
        if isTextField(element.type) { return false }
        if isLikelySubmitControl(element) { return true }
        if isAnonymousControl(element) { return false }

        let text = (element.identifier + " " + element.label).lowercased()
        let mutationTokens = [
            "delete", "remove", "reset", "increment", "decrement", "mark complete",
            "mark incomplete", "toggle", "enable", "disable", "archive"
        ]
        if mutationTokens.contains(where: { text.contains($0) }) {
            return false
        }

        if element.type.contains("Cell") || element.type.contains("rawValue: 75") {
            return true
        }
        if element.type.contains("Link") || element.type.contains("rawValue: 39") {
            return true
        }
        if element.type.contains("Button") || element.type.contains("rawValue: 9") {
            return true
        }
        return false
    }

    private func prioritizeElements(
        _ elements: [SimpleElement],
        actionCounts: [String: Int],
        elementScreenPresence: [String: Set<String>],
        persistentThreshold: Int,
        screenBounds: CGRect
    ) -> [SimpleElement] {
        let bottomBarY = screenBounds.height > 0 ? screenBounds.height * 0.88 : 850.0

        return elements.sorted { a, b in
            let keyA = actionKey(for: a)
            let keyB = actionKey(for: b)

            let persistA = (elementScreenPresence[keyA]?.count ?? 0) >= persistentThreshold
            let persistB = (elementScreenPresence[keyB]?.count ?? 0) >= persistentThreshold
            if persistA != persistB { return !persistA }

            let navA = isLikelyExploratoryNavigation(a)
            let navB = isLikelyExploratoryNavigation(b)
            if navA != navB { return navA }

            let countA = actionCounts[keyA] ?? 0
            let countB = actionCounts[keyB] ?? 0
            if countA != countB { return countA < countB }

            let anonymousA = isAnonymousControl(a)
            let anonymousB = isAnonymousControl(b)
            if anonymousA != anonymousB { return !anonymousA }

            let inBarA = a.frame.midY > bottomBarY
            let inBarB = b.frame.midY > bottomBarY
            if inBarA != inBarB { return !inBarA }

            let submitA = isLikelyPrimarySubmitControl(a)
            let submitB = isLikelyPrimarySubmitControl(b)
            if submitA != submitB { return submitA }

            let pa = baseTypePriority(a.type)
            let pb = baseTypePriority(b.type)
            return pa > pb
        }
    }

    private func baseTypePriority(_ type: String) -> Int {
        if type.contains("Cell") || type.contains("rawValue: 75") { return 5 }
        if type.contains("Link") || type.contains("rawValue: 39") { return 4 }
        if type.contains("Button") || type.contains("rawValue: 9") { return 4 }
        if type.contains("SegmentedControl") || type.contains("Picker") { return 3 }
        if type.contains("TextField") || type.contains("rawValue: 49") || type.contains("rawValue: 50") { return 2 }
        if type.contains("Switch") || type.contains("Toggle") || type.contains("rawValue: 40") { return 1 }
        return 0
    }

    private func isLikelySubmitControl(_ element: SimpleElement) -> Bool {
        let text = (element.label + " " + element.identifier).lowercased()
        let submitTokens = [
            "continue", "next", "submit", "sign up", "create account",
            "register", "finish", "done", "save", "log in", "login", "sign in"
        ]
        let negativeTokens = [
            "with apple", "with google", "with facebook", "forgot", "help",
            "terms", "privacy", "learn more", "cancel", "back"
        ]
        guard submitTokens.contains(where: { text.contains($0) }) else { return false }
        return !negativeTokens.contains(where: { text.contains($0) })
    }

    /// Stricter than isLikelySubmitControl — used only to decide whether a "stayed on the same
    /// screen" outcome is a real failed submit/sign-in. Excludes ambiguous tokens like "done"/"next"
    /// that are commonly filter segments or toolbar buttons (which caused false positives).
    private func isStrongSubmitControl(_ element: SimpleElement) -> Bool {
        let text = (element.label + " " + element.identifier).lowercased()
        let strong = ["sign in", "sign-in", "log in", "login", "signin",
                      "sign up", "create account", "register", "submit", "continue", "save"]
        let negative = ["with apple", "with google", "with facebook", "forgot", "cancel", "back", "skip"]
        guard strong.contains(where: { text.contains($0) }) else { return false }
        return !negative.contains(where: { text.contains($0) })
    }

    /// A text field we haven't put a value into yet. The typed-keys guard is the loop-safety:
    /// once typed into on this screen (even if the value never shows in the a11y tree — custom
    /// fields), a field counts as filled, so form-completion steering always terminates. The set is
    /// screen-scoped because anonymous action keys (position buckets) collide across screens.
    private func fieldLooksUnfilled(_ element: SimpleElement, screen: String, typedKeys: Set<String>) -> Bool {
        guard !typedKeys.contains("\(screen)|\(actionKey(for: element))") else { return false }
        let value = element.value.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.isEmpty { return true }
        // A filled SecureField renders its value as bullets; any other non-empty value on a
        // never-typed secure field is its placeholder showing through (common under the keyboard,
        // where placeholderValue isn't resolvable) — treat as unfilled. (Live consequence: the
        // signup submit was tapped before Confirm Password → "Passwords do not match.")
        if isSecureTextField(element.type) && !value.contains("•") { return true }
        // An empty field often reports its placeholder as the value.
        let placeholder = element.xcElement?.placeholderValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return !placeholder.isEmpty && value == placeholder
    }

    /// Dismiss-style controls (Close/Cancel/X) that discard a form in progress. Deprioritized —
    /// never excluded — while unfilled fields remain, so they stay available as an escape hatch.
    /// Any control that advances a credential flow: submitting, account recovery, account
    /// creation, or third-party auth. Used by the credential-surface lock — none of these may
    /// fire when no credentials were supplied, because each one sends real traffic to the
    /// app's live backend. Navigation controls (tabs, Skip, Continue as guest) do not match.
    private func isCredentialFlowControl(_ element: SimpleElement) -> Bool {
        if isLikelySubmitControl(element) { return true }
        let text = (element.label + " " + element.identifier).lowercased()
        let flowTokens = ["forgot", "reset password", "recover", "with apple", "with google",
                          "with facebook", "create account", "sign up", "verification code",
                          "magic link", "resend"]
        return flowTokens.contains(where: { text.contains($0) })
    }

    private func isDismissControl(_ element: SimpleElement) -> Bool {
        let label = element.label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let id = element.identifier.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let tokens: Set<String> = ["close", "cancel", "dismiss", "x", "xmark"]
        return tokens.contains(label) || tokens.contains(id) || id.hasPrefix("xmark.")
    }

    /// Controls whose effect happens in SYSTEM UI presented by another process — OAuth sign-in
    /// (ASAuthorizationController / ASWebAuthenticationSession) and Apple Pay sheets. Those never
    /// register in this app's accessibility tree, so "no visible change after tapping" is the
    /// EXPECTED outcome of a working control, not evidence of a dead one. Excluded from
    /// unresponsive-element detection (first real-app run flagged "Continue with Apple/Google").
    private func isSystemHandoffControl(_ label: String) -> Bool {
        let l = label.lowercased()
        if l.contains("apple pay") { return true }
        let verbs = ["continue with", "sign in with", "sign up with", "log in with", "login with"]
        let providers = ["apple", "google", "facebook", "twitter", "github", "microsoft", "amazon", "linkedin", "x"]
        for v in verbs where l.hasPrefix(v) {
            let rest = l.dropFirst(v.count).trimmingCharacters(in: .whitespaces)
            // Whole-word provider match ("apple", "apple id") — not a prefix, so e.g.
            // "continue with xfinity" is NOT treated as the "x" provider.
            let firstWord = rest.split(separator: " ").first.map(String.init) ?? rest
            if providers.contains(firstWord) { return true }
        }
        return false
    }

    /// Selection/value controls (segmented-control segments, stepper +/- buttons) legitimately
    /// produce no change when already-selected or at a boundary, so they must be excluded from
    /// "dead control" detection to avoid false positives.
    private func isSelectionOrValueControl(_ element: SimpleElement) -> Bool {
        if element.isSelected { return true }
        let name = (element.label + " " + element.identifier).lowercased()
        if name.contains("increment") || name.contains("decrement") { return true }
        // Reversible state-toggle buttons: their effect is a value/state flip that SwiftUI Forms
        // don't always reflect promptly in the accessibility tree, causing no-op false positives.
        let toggleVerbs = ["mark complete", "mark incomplete", "mark done", "mark as", "reopen",
                           "toggle", "favorite", "unfavorite", "follow", "unfollow", "like",
                           "show more", "show less", "read more", "expand", "collapse"]
        return toggleVerbs.contains { name.contains($0) }
    }

    /// True if the control sits inside a segmented control or picker — selecting a segment whose
    /// filtered result happens to look identical is not a "dead control". Uses live queries (only
    /// called when we're about to flag, so the cost is negligible).
    private func isInsideSelectionContainer(_ element: SimpleElement) -> Bool {
        let center = CGPoint(x: element.frame.midX, y: element.frame.midY)
        for container in app.segmentedControls.allElementsBoundByIndex where container.exists {
            if container.frame.contains(center) { return true }
        }
        for container in app.pickers.allElementsBoundByIndex where container.exists {
            if container.frame.contains(center) { return true }
        }
        // Calendar / date-picker cells ("Monday, June 1", "Month") select a value rather than
        // navigate — a tap legitimately changes nothing the value-blind hash can see, so they
        // must not be flagged as dead controls (observed: 4 FPs on one booking screen).
        for container in app.datePickers.allElementsBoundByIndex where container.exists {
            if container.frame.contains(center) { return true }
        }
        return false
    }

    private func isLikelyDismissControl(_ element: SimpleElement) -> Bool {
        let text = (element.label + " " + element.identifier).lowercased()
        let dismissTokens = ["done", "close", "cancel", "dismiss", "back", "skip", "not now"]
        let negative = ["delete", "remove", "reset", "logout"]
        guard dismissTokens.contains(where: { text.contains($0) }) else { return false }
        guard !negative.contains(where: { text.contains($0) }) else { return false }
        return element.type.contains("Button") || element.type.contains("rawValue: 9")
    }

    private func isLikelyPrimarySubmitControl(_ element: SimpleElement) -> Bool {
        guard isLikelySubmitControl(element) else { return false }
        guard element.type.contains("Button") || element.type.contains("rawValue: 9") else { return false }

        let screenHeight = screenBounds.height > 0 ? screenBounds.height : 1000
        // Primary CTA buttons are often lower half and wide.
        let lowerHalf = element.frame.midY > screenHeight * 0.45
        let wideEnough = element.frame.width > 120
        return lowerHalf || wideEnough
    }

    private func shouldDismissKeyboardForSubmit(elements: [SimpleElement]) -> Bool {
        let keyboard = app.keyboards.firstMatch
        guard keyboard.exists, keyboard.frame.height > 0 else { return false }
        let keyboardTop = keyboard.frame.minY

        return elements.contains { el in
            guard isLikelySubmitControl(el) else { return false }
            // If submit control is overlapped by keyboard, dismiss keyboard first.
            return el.frame.maxY >= keyboardTop - 8
        }
    }

    private func resolveTextElement(for element: SimpleElement, in app: XCUIApplication) -> XCUIElement? {
        if !element.identifier.isEmpty {
            let tf = app.textFields.byText(element.identifier)
            if tf.exists { return tf }
            let stf = app.secureTextFields.byText(element.identifier)
            if stf.exists { return stf }
        }

        let allTextFields = app.textFields.allElementsBoundByIndex + app.secureTextFields.allElementsBoundByIndex
        let tapped = CGPoint(x: element.frame.midX, y: element.frame.midY)
        return allTextFields
            .filter { $0.exists && $0.frame.width > 0 }
            .min(by: {
                let d1 = abs($0.frame.midX - tapped.x) + abs($0.frame.midY - tapped.y)
                let d2 = abs($1.frame.midX - tapped.x) + abs($1.frame.midY - tapped.y)
                return d1 < d2
            })
    }

    private func elementNeedsInput(_ element: SimpleElement, in app: XCUIApplication) -> Bool {
        guard isTextField(element.type) else { return false }
        guard let resolved = resolveTextElement(for: element, in: app), resolved.exists else { return true }

        guard let current = resolved.value as? String else { return true }
        let value = current.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.isEmpty { return true }

        let placeholder = (resolved.placeholderValue ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let lower = value.lowercased()
        if !placeholder.isEmpty && lower == placeholder { return true }
        if lower == "optional" { return true }
        if lower.contains("enter ") && lower.contains("password") { return true }

        return false
    }

    private func performSmartAction(
        on element: SimpleElement,
        in app: XCUIApplication,
        screenTitle: String,
        inputOverrides: [String: String],
        elementTapCount: Int = 0,
        screenElements: [SimpleElement] = [],
        screenRole: String = ""
    ) -> String {
        let frame = element.frame
        guard frame.width > 0, frame.height > 0 else {
            return "skip_invalid_frame"
        }

        let coord = app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: frame.midX, dy: frame.midY))

        if isTextField(element.type) {
            // Resolve the real XCUIElement so XCUITest can scroll it into view before tapping.
            // Coordinate taps cannot scroll and get fooled when the keyboard occludes lower
            // fields — that's why multi-field forms (e.g. Create Account) only filled the top
            // two fields. Tapping the resolved element auto-scrolls it above the keyboard.
            let resolvedField: XCUIElement? = {
                if let xc = element.xcElement, xc.exists { return xc }
                return resolveTextElement(for: element, in: app)
            }()

            if let field = resolvedField, field.exists {
                // If a keyboard from a previous field is occluding this one, drop it first so
                // the tap lands on the field rather than a key, then XCUITest scrolls it up.
                if app.keyboards.firstMatch.exists && !field.isHittable {
                    dismissKeyboardIfNeeded()
                    Thread.sleep(forTimeInterval: 0.25)
                }
                field.tap()
            } else {
                coord.tap()
            }
            Thread.sleep(forTimeInterval: 0.4)

            // Check if keyboard appeared — if not, the field didn't gain focus
            let keyboard = app.keyboards.firstMatch
            guard keyboard.waitForExistence(timeout: 1.5) else {
                let name = element.identifier.isEmpty ? element.label : element.identifier
                return "tap(\(name))_no_keyboard"
            }

            // Bare SwiftUI TextFields often expose NO label/identifier of their own — their meaning
            // lives in a nearby static text ("Email", "Full Name"). Use the same inference the
            // input-descriptor path uses, so the default value matches the field's purpose
            // (email → a real address) instead of a generic "test" that any validation rejects.
            let ownHint = (element.identifier + element.label).trimmingCharacters(in: .whitespacesAndNewlines)
            let inferredLabel = ownHint.isEmpty ? (inferFieldLabel(for: element, in: screenElements) ?? "") : ""
            let effectiveLabel = element.label.isEmpty ? inferredLabel : element.label
            let hint = (element.identifier + " " + element.label + " " + inferredLabel).lowercased()
            let isSecure = isSecureTextField(element.type) || hint.contains("password") || hint.contains("passcode")
            let testText: String
            var isOverride = false
            if let overrideValue = resolveInputOverride(screenTitle: screenTitle, element: element, overrides: inputOverrides), !overrideValue.isEmpty {
                testText = overrideValue
                isOverride = true
            } else {
                testText = defaultInputValue(label: effectiveLabel, identifier: element.identifier,
                                             secure: isSecure, screenRole: screenRole)
            }
            lastTypedWasOverride = isOverride
            lastTypedSecure = isSecure

            // Explicit, parseable marker of exactly what value was entered (masked if secure).
            let fieldName = element.identifier.isEmpty ? effectiveLabel : element.identifier
            let displayValue = isSecure ? String(repeating: "•", count: min(8, max(4, testText.count))) : testText
            print("OCQA_INPUT:{\"field\":\"\(escapeJSON(fieldName))\",\"value\":\"\(escapeJSON(displayValue))\",\"source\":\"\(isOverride ? "user_override" : "auto")\",\"secure\":\(isSecure),\"screen\":\"\(escapeJSON(screenTitle))\"}")
            if let field = resolvedField, field.exists {
                replaceText(on: field, with: testText)
            } else if let xcEl = element.xcElement, xcEl.exists {
                replaceText(on: xcEl, with: testText)
            } else if let resolved = resolveTextElement(for: element, in: app) {
                resolved.tap()
                Thread.sleep(forTimeInterval: 0.3)
                if keyboard.exists {
                    replaceText(on: resolved, with: testText)
                }
            }

            // The typed text is VISIBLE on screen — but does the field expose it to accessibility?
            // If its a11y value still reads empty (or just the placeholder), VoiceOver and any
            // accessibility-driven tooling see nothing: a real a11y defect, found live on a real
            // app's login form (custom-styled fields). Secure fields are exempt — masking is
            // intentional. One report per screen.
            if !isSecure, !testText.isEmpty, !valueHiddenReported.contains(screenTitle) {
                Thread.sleep(forTimeInterval: 0.2)
                let checkEl = (resolvedField?.exists == true) ? resolvedField : resolveTextElement(for: element, in: app)
                if let checkEl, checkEl.exists {
                    let v = ((checkEl.value as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let ph = (checkEl.placeholderValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    // Persistence probe memory: only values PROVEN visible in the a11y value are
                    // remembered — a11y-hidden fields must not later read as "didn't persist".
                    // And only PERSISTENT-CLASS fields (profile/settings data users expect to
                    // stick): transient composers (feedback, message, search, comment) clear by
                    // design and must never fire this probe (measured FP on a clean fixture).
                    let persistentWords = ["name", "email", "phone", "username", "address", "city", "zip", "company", "title", "nickname", "bio"]
                    let fieldHint = (fieldName + " " + effectiveLabel).lowercased()
                    if v.contains(testText), persistentWords.contains(where: { fieldHint.contains($0) }) {
                        typedFieldMemory["\(screenTitle)|\(fieldName)"] = testText
                    }
                    if v.isEmpty || v == ph {
                        valueHiddenReported.insert(screenTitle)
                        let issueTitle = "Field content invisible to accessibility: \(screenTitle)"
                        print("OCQA_ISSUE:{\"type\":\"a11y_value_hidden\",\"severity\":\"low\",\"title\":\"\(escapeJSON(issueTitle))\",\"screen\":\"\(escapeJSON(screenTitle))\",\"desc\":\"Text typed into a field on '\(escapeJSON(screenTitle))' is visible on screen but the field's accessibility value reads empty — invisible to VoiceOver and accessibility tooling.\"}")
                    }
                }
            }

            // Try to advance focus to the next field or dismiss keyboard where supported.
            if keyboard.exists {
                for key in ["Next", "Done", "Go", "Return", "Continue"] {
                    let keyButton = keyboard.buttons[key]
                    if keyButton.exists && keyButton.isHittable {
                        keyButton.tap()
                        Thread.sleep(forTimeInterval: 0.2)
                        break
                    }
                }
            }
            let name = element.identifier.isEmpty ? element.label : element.identifier
            return "type(\(name), \"\(testText)\")"
        }

        // Long-press for cells and images (context menus, quick actions)
        // Only long-press after we've tapped this element at least twice without nav change
        let longPressTypes = ["Cell", "Image"]
        if longPressTypes.contains(element.type) && elementTapCount >= 2 {
            coord.press(forDuration: 1.2)
            let name = element.identifier.isEmpty ? element.label : element.identifier
            return "long_press(\(name))"
        }



        coord.tap()
        return "tap(\(element.identifier.isEmpty ? element.label : element.identifier))"
    }

    /// Attempt a swipe-left or swipe-right gesture on the given element (carousel/onboarding).
    private func performSwipeLateral(on element: SimpleElement, in app: XCUIApplication, direction: String) -> String {
        let frame = element.frame
        let startX: CGFloat = direction == "left" ? frame.maxX - 10 : frame.minX + 10
        let endX: CGFloat = direction == "left" ? frame.minX + 10 : frame.maxX - 10
        let midY = frame.midY
        let start = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: startX, dy: midY))
        let end = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: endX, dy: midY))
        start.press(forDuration: 0.05, thenDragTo: end)
        let name = element.identifier.isEmpty ? element.label : element.identifier
        return "swipe_\(direction)(\(name))"
    }

    /// Full-width leftward swipe across the screen middle — advances a paged carousel.
    private func swipeScreenLeft() {
        let midY = screenBounds.height > 0 ? screenBounds.height / 2 : 400
        let w = screenBounds.width > 0 ? screenBounds.width : 390
        let start = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: w * 0.85, dy: midY))
        let end = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: w * 0.15, dy: midY))
        start.press(forDuration: 0.05, thenDragTo: end)
    }

    /// Attempt an edge-swipe from the left edge (drawer/hamburger reveal).
    private func performEdgeSwipeLeft(in app: XCUIApplication) -> String {
        let midY = screenBounds.height > 0 ? screenBounds.height / 2 : 400
        let start = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 5, dy: midY))
        let end = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: screenBounds.width * 0.6, dy: midY))
        start.press(forDuration: 0.05, thenDragTo: end)
        return "edge_swipe_right"
    }

    private static let nonBackNavActionLabels: Set<String> = [
        "share", "delete", "remove", "add", "new", "create", "compose", "edit", "save",
        "more", "sign out", "log out", "settings", "search", "filter", "menu", "info", "help",
    ]

    /// Find an actual navigation-bar back button without ever tapping an unrelated toolbar action
    /// like Add, Share, or Delete.
    private func safeNavBarBackButton() -> XCUIElement? {
        let isBackAffordance = NSPredicate(format:
            "label ==[c] 'Back' OR label BEGINSWITH[c] 'Back to' OR identifier ==[c] 'BackButton' OR identifier CONTAINS[c] 'back-button'")
        if let explicit = app.navigationBars.buttons.matching(isBackAffordance).allElementsBoundByIndex.first(where: { $0.exists && $0.isHittable }) {
            return explicit
        }
        guard let leading = app.navigationBars.buttons.allElementsBoundByIndex.first,
              leading.exists, leading.isHittable else { return nil }
        let frame = leading.frame
        let onLeadingSide = screenBounds.width <= 0 || frame.midX < screenBounds.width * 0.4
        let lowerLabel = leading.label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if onLeadingSide && !Self.nonBackNavActionLabels.contains(lowerLabel) && !lowerLabel.hasPrefix("add ") && !lowerLabel.hasPrefix("delete ") {
            return leading
        }
        return nil
    }

    private func tryGoBack() -> Bool {
        // Try navigation bar back button (never blindly tap firstMatch, which can be Add/Share/Delete)
        if let backBtn = safeNavBarBackButton() {
            backBtn.tap()
            Thread.sleep(forTimeInterval: 0.5)
            return true
        }
        // Try common dismiss buttons (expanded set)
        for label in ["Close", "Cancel", "Done", "Dismiss", "Back", "X", "close"] {
            let btn = app.buttons.byText(label)
            if btn.exists && btn.isHittable {
                btn.tap()
                Thread.sleep(forTimeInterval: 0.5)
                return true
            }
        }
        // Try swipe-down to dismiss sheets/modals
        let swipeStart = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
        let swipeEnd = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.9))
        swipeStart.press(forDuration: 0.1, thenDragTo: swipeEnd)
        Thread.sleep(forTimeInterval: 0.5)
        return false // can't know if swipe worked — caller should verify
    }

    private func performScroll(in app: XCUIApplication, upward: Bool) -> String {
        let startY: CGFloat = upward ? 0.78 : 0.28
        let endY: CGFloat = upward ? 0.30 : 0.78
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: startY))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: endY))
        start.press(forDuration: 0.05, thenDragTo: end)
        return upward ? "scroll_up" : "scroll_down"
    }

    private func performCoordinateTap(in app: XCUIApplication, at point: CGPoint, label: String) -> String {
        let coord = app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: point.x, dy: point.y))
        coord.tap()
        return "tap(\(label))"
    }

    /// Wait for UI element count to stabilize (animations settled, content loaded).
    /// Polls every 200ms; exits early when count is stable for 2 consecutive reads or timeout reached.
    @discardableResult
    private func waitForUIStability(timeout: TimeInterval = 2.0) -> Int {
        let deadline = Date().addingTimeInterval(timeout)
        var previousCount = -1
        var stableCount = 0
        while Date() < deadline {
            // If the app died (e.g. it crashed on the action we just performed), stop polling
            // immediately. Querying a non-running app throws an XCTest failure that would abort the
            // whole run — instead we return and let the main loop's crash detection report it.
            guard app.state == .runningForeground else { return previousCount }
            let count = app.descendants(matching: .any).count
            if count == previousCount {
                stableCount += 1
                if stableCount >= 2 { return count }
            } else {
                stableCount = 0
            }
            previousCount = count
            Thread.sleep(forTimeInterval: 0.2)
        }
        return previousCount
    }

    private func waitForAnimationsToSettle() {
        waitForUIStability(timeout: 1.2)
    }

    /// Wait for the result of a form/login submission: poll until the screen changes (success
    /// navigation or inline error) and no activity indicator/"loading" spinner remains, up to
    /// `timeout`. Avoids racing ahead while a network request is still in flight.
    private func waitForSubmitResult(previousHash: String, timeout: TimeInterval = 8.0) {
        let deadline = Date().addingTimeInterval(timeout)
        var settledAfterChange = false
        while Date() < deadline {
            Thread.sleep(forTimeInterval: 0.5)
            // Treat a visible spinner or progress indicator as "still working".
            let busy = app.activityIndicators.firstMatch.exists
                || app.progressIndicators.firstMatch.exists
            let elements = readUITree(app)
            if elements.isEmpty { continue }
            let newHash = computeHash(elements)
            if newHash != previousHash {
                // Screen changed — let it settle one more beat, then stop waiting.
                if !busy {
                    if settledAfterChange { return }
                    settledAfterChange = true
                }
            } else if busy {
                settledAfterChange = false
            }
        }
    }

    /// Frame of the on-screen keyboard, or .zero if none. Used to keep keyboard keys out of the
    /// tappable-candidate pool.
    private func keyboardFrame() -> CGRect {
        let kb = app.keyboards.firstMatch
        return kb.exists ? kb.frame : .zero
    }

    /// Activity indicators are inherently indeterminate. `ProgressIndicator`, however, is also the
    /// XCTest type for legitimate determinate progress bars (loyalty points, upload percentage,
    /// onboarding completion). Only value-less/loading-valued progress indicators are hang signals.
    private func hasIndeterminateLoadingIndicator() -> Bool {
        if app.activityIndicators.allElementsBoundByIndex.contains(where: { $0.exists && $0.frame.width > 0 && $0.frame.height > 0 }) {
            return true
        }
        return app.progressIndicators.allElementsBoundByIndex.contains { indicator in
            guard indicator.exists, indicator.frame.width > 0, indicator.frame.height > 0 else { return false }
            let value = (indicator.value as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return value.isEmpty || value == "in progress" || value == "loading"
        }
    }

    /// True when the screen is in a "settled" resting state — no on-screen keyboard and no open
    /// transient overlay (menu / dropdown / popover / sheet / picker wheel). A screenshot taken while
    /// one of these is up is inherently ambiguous to a visual reviewer (the keyboard "covers" the
    /// form, an open menu "overlaps" content) and is the dominant source of vision false positives, so
    /// the post-run vision pass prefers settled captures. Emitted as `settled` on OCQA_STATE.
    private func isScreenSettled() -> Bool {
        if app.keyboards.firstMatch.exists { return false }
        if app.sheets.firstMatch.exists { return false }
        if app.popovers.firstMatch.exists { return false }
        if app.menus.firstMatch.exists { return false }
        if app.pickerWheels.firstMatch.exists { return false }
        // A SwiftUI Menu (bridged UIMenu) presents as NEITHER app.menus nor app.popovers in
        // current runtimes, so the checks above miss it (verified live: a menu-open Dashboard
        // frame carried settled:true and became the vision pass's representative screenshot —
        // the exact mid-interaction FP class settled-selection exists to prevent). Its scrim
        // blocks hit-testing of everything beneath, so chrome that exists but isn't hittable
        // is a type-taxonomy-free "something is covering this screen" signal. A false negative
        // here only deprioritizes a frame (selection falls back when no settled capture exists).
        let tabBar = app.tabBars.firstMatch
        if tabBar.exists && !tabBar.isHittable { return false }
        let navBar = app.navigationBars.firstMatch
        if navBar.exists && !navBar.isHittable { return false }
        return true
    }

    /// True if the current screen is scrollable (ScrollView / List-Form table / collection), so
    /// below-the-fold content can be revealed by scrolling.
    private func isScrollableScreen() -> Bool {
        app.scrollViews.firstMatch.exists || app.tables.firstMatch.exists || app.collectionViews.firstMatch.exists
    }

    private func dismissKeyboardIfNeeded() {
        let keyboard = app.keyboards.firstMatch
        guard keyboard.exists && keyboard.frame.height > 0 else { return }
        // The return key's label varies by iOS version and submitLabel (Done/Return/Go/Next,
        // upper- or lowercase) — match case-insensitively via the label list.
        for key in ["Done", "Return", "Go", "Next", "done", "return", "go", "next"] {
            let keyButton = keyboard.buttons[key]
            if keyButton.exists && keyButton.isHittable {
                keyButton.tap()
                Thread.sleep(forTimeInterval: 0.25)
                if !app.keyboards.firstMatch.exists { return }
                break // key existed but the keyboard stayed (focus advanced) — fall through
            }
        }
        // Send a literal return to the focused field. Unlike tapping "just above the keyboard"
        // (which can land on ANOTHER text field and keep the keyboard up — observed on a real
        // signup sheet), this reaches the first responder; with submitLabel done/go it also ends
        // editing. MUST verify something actually has focus first: typeText without a first
        // responder throws an event-synthesis exception that ABORTS THE ENTIRE TEST even with
        // continueAfterFailure=true (observed: a system Markup sheet reported a keyboard with no
        // focused field, ending a real-app run at 17/70 actions).
        if app.keyboards.firstMatch.exists {
            let focused = app.descendants(matching: .any)
                .matching(NSPredicate(format: "hasKeyboardFocus == true")).firstMatch
            if focused.exists {
                focused.typeText("\n")
                Thread.sleep(forTimeInterval: 0.25)
            }
        }
    }

    private func escapeJSON(_ str: String) -> String {
        return str
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "'")
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\t", with: " ")
    }

    private func normalizeKey(_ value: String) -> String {
        value
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
    }

    private func inputFieldKey(for element: SimpleElement) -> String {
        let id = normalizeKey(element.identifier)
        if !id.isEmpty {
            return "id:\(id)"
        }

        let label = normalizeKey(element.label)
        if !label.isEmpty {
            return "label:\(label)"
        }

        return "coord:\(Int(element.frame.midX))x\(Int(element.frame.midY))"
    }

    private func resolveInputOverride(
        screenTitle: String,
        element: SimpleElement,
        overrides: [String: String]
    ) -> String? {
        let screen = normalizeKey(screenTitle)
        let fieldKey = inputFieldKey(for: element)

        let scopedKey = "screen:\(screen)|\(fieldKey)"
        if let value = overrides[scopedKey], !value.isEmpty {
            return value
        }
        if let value = overrides[fieldKey], !value.isEmpty {
            return value
        }
        return nil
    }

    /// The value the harness auto-types into a field when there's no user override. Extracted so
    /// the interactive prompt can display the same default the harness would actually use.
    private func defaultInputValue(label: String, identifier: String, secure: Bool, screenRole: String = "") -> String {
        let hint = (identifier + " " + label).lowercased()
        if hint.contains("email") || hint.contains("e-mail") {
            return resolve("OCQA_TEST_EMAIL", fallback: "test@example.com")
        } else if secure {
            // Any secure field gets the configured password — even when it exposes no
            // "password" hint (common: a bare SecureTextField with no identifier/placeholder).
            return resolve("OCQA_TEST_PASSWORD", fallback: "TestPass123!")
        } else if hint.contains("phone") || hint.contains("mobile") {
            return "5551234567"
        } else if hint.contains("name") || hint.contains("first") || hint.contains("last") {
            return "Test User"
        } else if hint.contains("zip") || hint.contains("postal") {
            return "90210"
        } else if hint.contains("weight") {
            return "170"
        } else if hint.contains("height") {
            return "68"
        } else if hint.contains("age") || hint.contains("years") {
            return "30"
        } else if hint.contains("(lbs") || hint.contains("(kg") || hint.contains("(cm") || hint.contains("(in)") {
            // Unit-suffixed numeric fields ("Current Weight (lbs)") reject text outright.
            return "50"
        } else if hint.contains("search") {
            return "test"
        } else if screenRole == "login" || screenRole == "signup" {
            // An un-hinted plain field on a credentials screen is almost always the email/username
            // — "test" fails server-side validation everywhere, an address passes both. (Real-app
            // run: a signup email field whose nearest static text was the screen TITLE got "test",
            // so the account could never be created.)
            return resolve("OCQA_TEST_EMAIL", fallback: "test@example.com")
        } else {
            return "test"
        }
    }

    /// True when neither a screen-scoped nor a global override exists for this field key.
    private func hasNoOverride(key: String, screen: String, in overrides: [String: String]) -> Bool {
        let scoped = "screen:\(normalizeKey(screen))|\(key)"
        return (overrides[scoped]?.isEmpty ?? true) && (overrides[key]?.isEmpty ?? true)
    }

    /// Pauses exploration and blocks until the host writes field values to `responsePath` (or the
    /// fallback timeout elapses). Submitted values are merged into `overrides` (screen-scoped) so
    /// the normal typing path picks them up via `resolveInputOverride`. Never hangs: on timeout it
    /// falls back to auto-defaults and disables further prompting for the rest of the run.
    /// Returns the resolved action ("submit" / "defaults" / "skip" / "dont_ask" / "timeout") so
    /// callers (e.g. the login preamble) can branch on it.
    @discardableResult
    private func awaitInteractiveInput(
        requestId: String,
        screenTitle: String,
        displayTitle: String? = nil,
        descriptors: [InputDescriptor],
        responsePath: String,
        waitTimeout: Double,
        overrides: inout [String: String],
        totalWaitSeconds: inout Double,
        dontAskAgain: inout Bool,
        interactiveEnabled: inout Bool
    ) -> String {
        // Clear any stale response left over from a previous request.
        try? FileManager.default.removeItem(atPath: responsePath)

        let fieldsJson = descriptors.map { d -> String in
            // Secure fields never carry a default over stdout (it would log the auto-password).
            let def = d.secure ? "" : defaultInputValue(label: d.label, identifier: d.key, secure: d.secure)
            return "{\"key\":\"\(escapeJSON(d.key))\",\"label\":\"\(escapeJSON(d.label))\",\"secure\":\(d.secure ? "true" : "false"),\"placeholder\":\"\(escapeJSON(d.placeholder))\",\"default\":\"\(escapeJSON(def))\"}"
        }.joined(separator: ",")
        // displayTitle is what the human sees; screenTitle keys the override merge below —
        // they must stay separate or submitted values would be scoped to the display name.
        print("OCQA_AWAIT_INPUT:{\"requestId\":\"\(requestId)\",\"screen\":\"\(escapeJSON(displayTitle ?? screenTitle))\",\"fields\":[\(fieldsJson)]}")

        let start = Date()
        var resolvedAction = "timeout"
        while Date().timeIntervalSince(start) < waitTimeout {
            Thread.sleep(forTimeInterval: 0.5)
            guard let data = try? Data(contentsOf: URL(fileURLWithPath: responsePath)),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                continue
            }
            // Only honor a response that targets the current request; drop stale ones.
            guard (obj["requestId"] as? String) == requestId else {
                try? FileManager.default.removeItem(atPath: responsePath)
                continue
            }
            let action = (obj["action"] as? String) ?? "defaults"
            if action == "submit", let values = obj["values"] as? [String: String] {
                let screen = normalizeKey(screenTitle)
                for (key, value) in values where !value.isEmpty {
                    overrides["screen:\(screen)|\(key)"] = value
                }
            } else if action == "dont_ask" {
                dontAskAgain = true
            }
            resolvedAction = action
            try? FileManager.default.removeItem(atPath: responsePath)
            break
        }
        if resolvedAction == "timeout" {
            // Host never answered — assume the UI is gone and stop prompting for the rest of the run.
            interactiveEnabled = false
        }
        totalWaitSeconds += Date().timeIntervalSince(start)
        print("OCQA_INPUT_RESOLVED:{\"requestId\":\"\(requestId)\",\"action\":\"\(resolvedAction)\"}")
        return resolvedAction
    }

    /// In-loop vision escalation. Screenshots the current screen, asks the host (via
    /// OCQA_VISION_QUERY) for the single best next action, and executes the reply. The model call
    /// happens HOST-side; the harness only requests and acts. Returns true if it performed an action
    /// (caller should `continue`), false on "none"/timeout (caller falls through to its bail path).
    private func visionEscalate(
        app: XCUIApplication,
        screenTitle: String,
        reason: String,
        actionCount: inout Int,
        usedCount: inout Int,
        responsePath: String,
        imageDir: String,
        waitTimeout: Double
    ) -> Bool {
        usedCount += 1
        let requestId = UUID().uuidString

        // Capture the screen to a host-readable PNG (the sim shares the host filesystem).
        let dir = imageDir.isEmpty ? NSTemporaryDirectory() : imageDir
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        let imagePath = (dir as NSString).appendingPathComponent("vision-\(requestId).png")
        let pngWritten = (try? app.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: imagePath))) != nil
        guard pngWritten else { return false }

        print("OCQA_VISION_QUERY:{\"requestId\":\"\(requestId)\",\"screen\":\"\(escapeJSON(screenTitle))\",\"image\":\"\(escapeJSON(imagePath))\",\"reason\":\"\(reason)\",\"step\":\(actionCount)}")

        let decision = awaitVisionDecision(requestId: requestId, responsePath: responsePath, waitTimeout: waitTimeout)
        let esc = escapeJSON(screenTitle)

        func logAction(_ type: String, _ narrative: String) {
            actionCount += 1
            print("OCQA_ACTION:{\"type\":\"\(type)\",\"reason\":\"vision_escalation\",\"step\":\(actionCount),\"screen\":\"\(esc)\",\"narrative\":\"\(escapeJSON(narrative))\"}")
        }

        switch decision.action {
        case "tap":
            let x = min(max(decision.x, 0.0), 1.0)
            let y = min(max(decision.y, 0.0), 1.0)
            app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y)).tap()
            logAction("tap", "AI vision suggested tapping here to get unstuck.")
            Thread.sleep(forTimeInterval: 0.7)
            return true
        case "swipe_up":
            app.swipeUp()
            logAction("swipe", "AI vision suggested swiping up to reveal more content.")
            Thread.sleep(forTimeInterval: 0.5)
            return true
        case "swipe_down":
            app.swipeDown()
            logAction("swipe", "AI vision suggested swiping down.")
            Thread.sleep(forTimeInterval: 0.5)
            return true
        case "back":
            _ = tryGoBack()
            logAction("navigate", "AI vision suggested leaving this dead-end screen.")
            return true
        default:
            return false // "none" / timeout — nothing actionable; caller falls through.
        }
    }

    private struct VisionDecision { let action: String; let x: CGFloat; let y: CGFloat }

    /// Polls `responsePath` for the host's vision decision (same file-channel shape as interactive
    /// input). On timeout returns a "none" decision so the caller falls back to its bail path.
    private func awaitVisionDecision(requestId: String, responsePath: String, waitTimeout: Double) -> VisionDecision {
        try? FileManager.default.removeItem(atPath: responsePath)
        let start = Date()
        while Date().timeIntervalSince(start) < waitTimeout {
            Thread.sleep(forTimeInterval: 0.4)
            guard let data = try? Data(contentsOf: URL(fileURLWithPath: responsePath)),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  (obj["requestId"] as? String) == requestId else { continue }
            let action = (obj["action"] as? String) ?? "none"
            let x = CGFloat((obj["x"] as? Double) ?? 0.5)
            let y = CGFloat((obj["y"] as? Double) ?? 0.5)
            try? FileManager.default.removeItem(atPath: responsePath)
            print("OCQA_VISION_RESOLVED:{\"requestId\":\"\(requestId)\",\"action\":\"\(action)\"}")
            return VisionDecision(action: action, x: x, y: y)
        }
        print("OCQA_VISION_RESOLVED:{\"requestId\":\"\(requestId)\",\"action\":\"timeout\"}")
        return VisionDecision(action: "none", x: 0.5, y: 0.5)
    }

    private func detectInputDescriptors(in elements: [SimpleElement]) -> [InputDescriptor] {
        var seenKeys = Set<String>()
        var descriptors: [InputDescriptor] = []
        // Credential-form context: a completely unlabeled text field next to a secure field is
        // the email/username (the login preamble uses the same inference to decide where to type).
        let hasSecureSibling = elements.contains { isTextField($0.type) && isSecureTextField($0.type) }

        for element in elements where isTextField(element.type) {
            let key = inputFieldKey(for: element)
            if seenKeys.contains(key) { continue }
            seenKeys.insert(key)

            let inferredLabel = inferFieldLabel(for: element, in: elements)
            let rawLabel = normalizeVisibleText(element.label)
            let rawId = element.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
            var placeholder = element.xcElement?.placeholderValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let secure = isSecureTextField(element.type) || rawId.lowercased().contains("password")
            // XCUITest quirk that mislabeled a real production login form: custom-styled fields often
            // return NO placeholderValue — but an EMPTY field's a11y VALUE is its placeholder
            // text ("Email address"). Recover it from value when it reads like a label (never
            // for secure fields, whose value is the ••• mask).
            if placeholder.isEmpty, !secure {
                let valueText = normalizeVisibleText(element.value)
                // Data-shaped values (an email address, a number) mean the field has been TYPED
                // into — that's content, not a placeholder (measured: the login preamble's typed
                // email became the field's "label" on a post-typing read).
                let looksLikeData = valueText.contains("@") || valueText.allSatisfy { $0.isNumber || $0.isPunctuation }
                if !valueText.isEmpty, !looksLikeData, isLikelyFieldLabel(valueText) { placeholder = valueText }
            }
            let fallback = secure ? "Password" : (hasSecureSibling ? "Email or username" : "Field \(descriptors.count + 1)")
            // A field's OWN accessibility label/placeholder is authoritative; only fall back to a
            // nearby static text (inferred) when the field exposes neither. Avoids mislabeling e.g.
            // a web search box as the link sitting above it.
            let ownLabel = !rawLabel.isEmpty ? rawLabel : placeholder
            let displayLabel = !ownLabel.isEmpty ? ownLabel : (inferredLabel ?? (!rawId.isEmpty ? rawId : fallback))

            descriptors.append(InputDescriptor(
                key: key,
                label: displayLabel,
                secure: secure,
                placeholder: placeholder
            ))
        }

        return descriptors
    }

    private func inferFieldLabel(for field: SimpleElement, in elements: [SimpleElement]) -> String? {
        let screenWidth = screenBounds.width > 0 ? screenBounds.width : 390
        let candidates = elements
            .filter { isStaticTextType($0.type) }
            .map { ($0, normalizeVisibleText($0.label)) }
            .filter { !$0.1.isEmpty && isLikelyFieldLabel($0.1) }

        var best: (label: String, score: CGFloat)?

        for (candidate, text) in candidates {
            let verticalGap = field.frame.minY - candidate.frame.maxY
            if verticalGap < -4 || verticalGap > 120 {
                continue
            }

            let overlap = max(0, min(field.frame.maxX, candidate.frame.maxX) - max(field.frame.minX, candidate.frame.minX))
            let minWidth = min(field.frame.width, candidate.frame.width)
            let overlapRatio = minWidth > 0 ? overlap / minWidth : 0
            let centerDelta = abs(field.frame.midX - candidate.frame.midX)

            if overlapRatio < 0.2 && centerDelta > field.frame.width * 0.8 {
                continue
            }

            var score = verticalGap + centerDelta * 0.08
            if candidate.frame.width > screenWidth * 0.55 {
                score += 40
            }

            if best == nil || score < best!.score {
                best = (text, score)
            }
        }

        return best?.label
    }

    private func isStaticTextType(_ type: String) -> Bool {
        type.contains("rawValue: 48") || type.contains("StaticText")
    }

    private func normalizeVisibleText(_ raw: String) -> String {
        raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "  ", with: " ")
    }

    private func isLikelyTitleText(_ text: String) -> Bool {
        let lower = text.lowercased()
        if text.count < 2 || text.count > 60 { return false }
        if lower.contains("powered by") { return false }
        if lower == "optional" { return false }
        if lower.contains("@") { return false }
        // React Native / Expo DEBUG overlays (RCTDevLoadingView, dev menu) are not app screens.
        if lower.contains("connect to metro") || lower.contains("metro to develop")
            || lower.contains("reload") && lower.contains("javascript") { return false }
        // Feed content leaking as a "title": timestamps/metadata start with punctuation or a
        // symbol ("⸱ 3h"), and machine ids are never titles (observed on a content-feed app).
        if let first = text.unicodeScalars.first, !CharacterSet.alphanumerics.contains(first) { return false }
        if isMangledTypeName(text) { return false }
        return true
    }

    private func isLikelyFieldLabel(_ text: String) -> Bool {
        let lower = text.lowercased()
        if text.count < 2 || text.count > 40 { return false }
        if lower.contains("welcome") || lower.contains("create account") || lower.contains("sign in") { return false }
        if lower.contains("powered by") { return false }
        // Sentence-like text is marketing/prose, not a field label ("Real results." was
        // inferred as an email field's label on a real login screen). Labels don't end in
        // sentence punctuation and rarely exceed four words.
        if text.hasSuffix(".") || text.hasSuffix("!") || text.hasSuffix("?") { return false }
        if text.split(separator: " ").count > 4 { return false }
        return true
    }

    // MARK: - Narration

    /// True for accessibility labels that are really SF Symbol identifiers (e.g. "hand.wave.fill")
    /// rather than human words — these leak when an icon control has no title, and read as noise.
    private func isSymbolLikeLabel(_ text: String) -> Bool {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return false }
        // Private-use-area glyphs (SF Symbols rendered as text, e.g. "􀮷􀮷􀮷") — an icon, not a
        // human label (observed flagged as a "dead control" on a content-feed app).
        let puaScalars = t.unicodeScalars.filter {
            (0xE000...0xF8FF).contains($0.value) || (0xF0000...0xFFFFD).contains($0.value) || (0x100000...0x10FFFD).contains($0.value)
        }.count
        if puaScalars * 2 >= t.unicodeScalars.count { return true }
        guard !t.contains(" "), t.contains(".") else { return false }
        return t.range(of: "^[a-z0-9]+(\\.[a-z0-9]+)+$", options: .regularExpression) != nil
    }

    /// Ordered, de-duplicated, human-meaningful on-screen text, top-to-bottom. This is the
    /// actual wording a user reads — the single richest deterministic signal about a screen.
    /// A fuller text inventory for the vision reviewer's accessibility context — the FULL a11y label
    /// of each static-text element (up to 120 chars, so long subtitles that VISUALLY truncate are
    /// still captured in full), sorted top-to-bottom, bounded. Distinct from collectVisibleTexts
    /// (capped at 60 for narration): the point here is to let the vision model confirm that text it
    /// sees cut off actually exists in full (i.e. is only scrolled off-screen, not clipped).
    private func visionTextInventory(_ elements: [SimpleElement], limit: Int = 30) -> [String] {
        var seen = Set<String>()
        var result: [(text: String, y: CGFloat)] = []
        for el in elements where isStaticTextType(el.type) {
            let text = normalizeVisibleText(el.label)
            guard text.count >= 2, text.count <= 120 else { continue }
            let lower = text.lowercased()
            if lower == "optional" { continue }
            if !text.contains(where: { $0.isLetter || $0.isNumber }) { continue }
            if seen.contains(lower) { continue }
            seen.insert(lower)
            result.append((text, el.frame.minY))
        }
        return Array(result.sorted { $0.y < $1.y }.map { $0.text }.prefix(limit))
    }

    private func collectVisibleTexts(_ elements: [SimpleElement], limit: Int = 10) -> [String] {
        var seen = Set<String>()
        var result: [(text: String, y: CGFloat)] = []
        for el in elements where isStaticTextType(el.type) {
            let text = normalizeVisibleText(el.label)
            guard text.count >= 2, text.count <= 60 else { continue }
            let lower = text.lowercased()
            if lower == "optional" { continue }
            // Skip pure punctuation / separators with no letters or digits.
            if !text.contains(where: { $0.isLetter || $0.isNumber }) { continue }
            if seen.contains(lower) { continue }
            seen.insert(lower)
            result.append((text, el.frame.minY))
        }
        return Array(result.sorted { $0.y < $1.y }.map { $0.text }.prefix(limit))
    }

    /// Returns the first visible error/failure message on screen, or nil. Curated, high-precision
    /// phrases only — empty states ("No posts yet") are deliberately NOT errors.
    private func detectErrorSurface(_ elements: [SimpleElement]) -> String? {
        let errorPhrases = [
            "something went wrong", "an error occurred", "an error has occurred", "an unexpected error",
            "failed to load", "couldn't load", "could not load", "unable to load", "unable to connect",
            "no internet", "no connection", "not connected", "you're offline", "you are offline",
            "connection lost", "connection error", "network error",
            "request failed", "request timed out", "server error", "internal server error",
            "please try again", "try again later",
            // Validation / auth failures surfaced to the user (found live: a raw Firebase
            // "credential is malformed or has expired" and a "Passwords do not match." both
            // slipped past the network-centric list above).
            "do not match", "does not match", "malformed",
            "invalid email", "invalid password", "incorrect password", "incorrect email",
            "already in use", "authentication failed", "auth failed"
        ]
        for el in elements where isStaticTextType(el.type) {
            let text = normalizeVisibleText(el.label)
            let lower = text.lowercased()
            guard lower.count >= 4, lower.count <= 140 else { continue }
            if errorPhrases.contains(where: { lower.contains($0) }) {
                return text
            }
        }
        return nil
    }

    /// Human description of an unlabeled control by kind + position, e.g. "an unlabeled row
    /// near the top" — so the chat still says something useful instead of "an element".
    private func describeAnonymous(_ element: SimpleElement) -> String {
        let kind: String
        if element.type.contains("Cell") || element.type.contains("rawValue: 75") { kind = "row" }
        else if element.type.contains("Switch") || element.type.contains("Toggle") || element.type.contains("rawValue: 40") { kind = "toggle" }
        else if element.type.contains("Link") || element.type.contains("rawValue: 39") { kind = "link" }
        else if element.type.contains("Button") || element.type.contains("rawValue: 9") { kind = "button" }
        else if element.type.contains("Image") { kind = "image" }
        else if isTextField(element.type) { kind = "field" }
        else { kind = "control" }

        let h = screenBounds.height > 0 ? screenBounds.height : 900
        let w = screenBounds.width > 0 ? screenBounds.width : 390
        let vy = element.frame.midY / h
        let vx = element.frame.midX / w
        let vBand = vy < 0.33 ? "top" : (vy < 0.66 ? "middle" : "bottom")
        let hBand = vx < 0.33 ? "-left" : (vx < 0.66 ? "" : "-right")
        return "an unlabeled \(kind) at the \(vBand)\(hBand) of the screen"
    }

    /// Human caption for the harness's recovery / navigation actions — the ones that aren't a
    /// direct tap/type on a labeled control. Without these the chat falls back to raw targets
    /// like "tab_bar_pos_0", which tell the user nothing.
    private func recoveryNarrative(_ kind: String, screen: String, to dest: String? = nil) -> String {
        let here = screen.isEmpty || screen == "Unknown" ? "this screen" : "the \(screen) screen"
        let there: String = {
            if let d = dest, !d.isEmpty, d != "Unknown" { return "the \(d) screen" }
            return "the previous screen"
        }()
        switch kind {
        case "tab_rotation", "tab_rotation_warmup":
            return "Switching to another tab to explore a different section of the app."
        case "keyboard_dismiss":
            return "Dismissing the keyboard to reach the button underneath it."
        case "dead_end_tab_escape", "blind_tab_escape":
            return "Nothing left to interact with on \(here) — tapping the tab bar to find new screens."
        case "back_dead_end", "back_exhausted":
            return "Finished with \(here) — going back to \(there)."
        case "back_same_title":
            return "Going back from \(here) to look for unexplored areas."
        case "back_failed":
            return "Tried to go back from \(here) but stayed put — looking for another way out."
        case "swipe_back":
            return "Swiping back from \(here) to \(there)."
        case "scroll_reveal":
            return "Scrolling to reveal more content on \(here)."
        case "scroll_back":
            return "Scrolling back up on \(here)."
        case "center_probe":
            return "Probing an unlabeled area of \(here) for hidden controls."
        case "carousel_probe":
            return "Swiping sideways on \(here) in case it's a carousel."
        case "drawer_probe":
            return "Edge-swiping on \(here) to check for a side menu."
        case "swipe_dismiss":
            return "Swiping down to dismiss a sheet on \(here)."
        default:
            return "Exploring \(here)."
        }
    }

    /// Emit a "navigation trap" finding when exploration genuinely can't leave a screen by any
    /// means — a real "user could get stuck here" problem. De-duped per screen.
    private func emitNavigationTrap(titleStr: String, escapedTitle: String, step: Int,
                                   reported: inout Set<String>,
                                   issues: inout [(type: String, severity: String, title: String, desc: String)]) {
        let key = "trap:\(titleStr)"
        guard !reported.contains(key) else { return }
        reported.insert(key)
        let title = "Stuck on '\(titleStr)' — no way forward or back"
        issues.append((type: "navigation_trap", severity: "medium", title: title,
                       desc: "Exploration could not navigate away from '\(titleStr)' by any means (no controls, can't go back, can't dismiss) — users may get trapped here."))
        print("OCQA_ISSUE:{\"type\":\"navigation_trap\",\"severity\":\"medium\",\"title\":\"\(escapeJSON(title))\",\"screen\":\"\(escapedTitle)\",\"step\":\(step)}")
    }

    private func classifyScreenRole(
        title: String,
        elements: [SimpleElement],
        inputs: [InputDescriptor],
        interactable: [SimpleElement]
    ) -> String {
        let titleLower = title.lowercased()
        let buttonLabels = interactable
            .filter { $0.type.contains("Button") || $0.type.contains("rawValue: 9") }
            .map { ($0.label + " " + $0.identifier).lowercased() }
        let allText = (buttonLabels + [titleLower]).joined(separator: " ")
        let hasSecure = inputs.contains(where: { $0.secure })
        let hasEmail = inputs.contains { $0.label.lowercased().contains("email") || $0.placeholder.lowercased().contains("email") || $0.key.contains("email") }

        if hasSecure && (hasEmail || allText.contains("sign in") || allText.contains("log in") || allText.contains("login")) {
            return "login"
        }
        if hasSecure && (allText.contains("sign up") || allText.contains("create account") || allText.contains("register")) {
            return "signup"
        }
        if titleLower.contains("settings") || allText.contains("preferences") {
            return "settings"
        }
        if titleLower.contains("profile") || allText.contains("edit profile") {
            return "profile"
        }
        if titleLower.contains("welcome") || allText.contains("get started") || allText.contains("continue") && inputs.isEmpty && interactable.count <= 4 {
            return "onboarding"
        }
        let cellCount = elements.filter { $0.type.contains("Cell") || $0.type.contains("rawValue: 75") }.count
        if cellCount >= 4 {
            return "list"
        }
        if !inputs.isEmpty {
            return "form"
        }
        if cellCount >= 1 {
            return "detail"
        }
        return "screen"
    }

    private func describeScreen(
        title: String,
        role: String,
        elements: [SimpleElement],
        inputs: [InputDescriptor],
        interactable: [SimpleElement]
    ) -> String {
        let safeTitle = title.isEmpty || title == "Unknown" ? "this screen" : "the \(title) screen"
        let buttons = interactable
            .filter { $0.type.contains("Button") || $0.type.contains("rawValue: 9") }
            .compactMap { btn -> String? in
                let raw = btn.label.isEmpty ? btn.identifier : btn.label
                let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty, trimmed.count <= 30, !isSymbolLikeLabel(trimmed) else { return nil }
                return trimmed
            }
        let dedupedButtons = Array(NSOrderedSet(array: buttons)) as? [String] ?? []
        let primaryButtons = Array(dedupedButtons.prefix(4))
        let cellCount = elements.filter { $0.type.contains("Cell") || $0.type.contains("rawValue: 75") }.count
        let fieldNames = inputs.prefix(4).map { $0.label }

        var pieces: [String] = []
        switch role {
        case "login":
            pieces.append("Looking at \(safeTitle), which asks for credentials.")
        case "signup":
            pieces.append("Looking at \(safeTitle), a sign-up form.")
        case "settings":
            pieces.append("Looking at \(safeTitle), exposing app preferences.")
        case "profile":
            pieces.append("Looking at \(safeTitle), showing the user's profile.")
        case "onboarding":
            pieces.append("Looking at \(safeTitle), an onboarding step.")
        case "list":
            pieces.append("Looking at \(safeTitle), a list of \(cellCount) items.")
        case "form":
            pieces.append("Looking at \(safeTitle), a form to fill out.")
        case "detail":
            pieces.append("Looking at \(safeTitle), a detail view.")
        default:
            pieces.append("Looking at \(safeTitle).")
        }

        // The actual words on screen — exclude text already echoed as the title, a field
        // label, or a button label so we don't repeat ourselves.
        var exclude = Set<String>([title.lowercased()])
        fieldNames.forEach { exclude.insert($0.lowercased()) }
        dedupedButtons.forEach { exclude.insert($0.lowercased()) }
        let content = collectVisibleTexts(elements).filter { !exclude.contains($0.lowercased()) }
        if !content.isEmpty {
            let shown = content.prefix(5).map { "“\($0)”" }.joined(separator: ", ")
            pieces.append("On screen: \(shown).")
        }

        if !fieldNames.isEmpty {
            pieces.append("Fields: \(fieldNames.joined(separator: ", ")).")
        }
        if !primaryButtons.isEmpty {
            pieces.append("Actions: \(primaryButtons.joined(separator: ", ")).")
        }

        // Switch / toggle states (on/off) — deterministic via the element's value, and
        // genuinely useful QA signal.
        let toggles = interactable
            .filter { $0.type.contains("Switch") || $0.type.contains("Toggle") || $0.type.contains("rawValue: 40") }
            .compactMap { sw -> String? in
                let name = (sw.label.isEmpty ? sw.identifier : sw.label).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !name.isEmpty, name.count <= 30 else { return nil }
                switch sw.value {
                case "1": return "\(name) (on)"
                case "0": return "\(name) (off)"
                default: return name
                }
            }
        if !toggles.isEmpty {
            pieces.append("Toggles: \(toggles.prefix(3).joined(separator: ", ")).")
        }

        if cellCount > 0 && role != "list" {
            pieces.append("\(cellCount) tappable rows.")
        }

        return pieces.joined(separator: " ")
    }

    private func narrate(
        action: String,
        target: SimpleElement,
        screenTitle: String,
        actionDesc: String
    ) -> String {
        // Treat SF Symbol identifiers as "no name" so we describe the control by kind/position
        // instead of saying e.g. "Tapping the hand.wave.fill button" or "the chevron.forward control".
        let rawLabel = target.label.trimmingCharacters(in: .whitespacesAndNewlines)
        let rawIdentifier = target.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = isSymbolLikeLabel(rawLabel) ? "" : rawLabel
        let identifier = isSymbolLikeLabel(rawIdentifier) ? "" : rawIdentifier
        let hasName = (!label.isEmpty && label.count <= 40) || (!identifier.isEmpty && identifier.count <= 40)
        let displayName = (!label.isEmpty && label.count <= 40) ? label : identifier
        let screen = screenTitle.isEmpty || screenTitle == "Unknown" ? "the current screen" : "the \(screenTitle) screen"

        let elementKind: String
        if target.type.contains("Switch") || target.type.contains("Toggle") || target.type.contains("rawValue: 40") {
            elementKind = "toggle"
        } else if target.type.contains("Button") || target.type.contains("rawValue: 9") {
            elementKind = "button"
        } else if target.type.contains("Link") || target.type.contains("rawValue: 39") {
            elementKind = "link"
        } else if target.type.contains("Cell") || target.type.contains("rawValue: 75") {
            elementKind = "row"
        } else if target.type.contains("Tab") || target.type.contains("rawValue: 54") {
            elementKind = "tab"
        } else if isTextField(target.type) {
            elementKind = "field"
        } else if target.type.contains("Image") || target.type.contains("rawValue: 43") {
            elementKind = "image"
        } else {
            elementKind = "control"
        }

        if action == "type" {
            // Extract typed value if present in actionDesc like type(name, "value")
            let typed: String = {
                if let range = actionDesc.range(of: "\""),
                   let endRange = actionDesc.range(of: "\"", options: .backwards),
                   range.lowerBound < endRange.lowerBound {
                    return String(actionDesc[actionDesc.index(after: range.lowerBound)..<endRange.lowerBound])
                }
                return ""
            }()
            let suffix = lastTypedWasOverride ? " (your saved value)" : ""
            let into = hasName ? "the \(displayName) field" : describeAnonymous(target)
            if typed.isEmpty {
                return "Typing into \(into) on \(screen)."
            }
            // Mask secure values so passwords never appear in the chat transcript
            let shown = lastTypedSecure ? String(repeating: "•", count: min(8, max(4, typed.count))) : typed
            return "Typing “\(shown)”\(suffix) into \(into) on \(screen)."
        }

        // For toggles, surface the state we're flipping from when we have it.
        if elementKind == "toggle", hasName {
            switch target.value {
            case "1": return "Turning off the \(displayName) toggle on \(screen)."
            case "0": return "Turning on the \(displayName) toggle on \(screen)."
            default: break
            }
        }

        if hasName {
            return "Tapping the \(displayName) \(elementKind) on \(screen)."
        }
        return "Tapping \(describeAnonymous(target)) on \(screen)."
    }

    /// Friendly role for the raw XCUIElementType so a client can tell a password box (secureField)
    /// from an email box (textField) without decoding rawValue numbers.
    private func elementRole(_ type: String) -> String {
        if type.contains("rawValue: 9)") { return "button" }
        if type.contains("rawValue: 49)") { return "textField" }
        if type.contains("rawValue: 45)") { return "searchField" }
        if type.contains("rawValue: 50)") { return "secureField" }
        if type.contains("rawValue: 52)") { return "textView" }
        if type.contains("rawValue: 48)") { return "text" }
        if type.contains("rawValue: 75)") { return "cell" }
        if type.contains("rawValue: 12)") { return "image" }
        if type.contains("rawValue: 10)") { return "link" }
        if type.contains("rawValue: 41)") { return "switch" }
        return "other"
    }

    private func emitUITree(_ state: (title: String?, elements: [SimpleElement])) {
        var json = "{\"screenTitle\":\"\(escapeJSON(state.title ?? "Unknown"))\",\"elements\":["
        let arr = state.elements.prefix(100).map { el -> String in
            // Every string field must be escaped — apps with multi-line labels ("Active\nClients")
            // otherwise inject raw newlines/quotes and make the whole tree invalid JSON → 0 elements.
            let role = elementRole(el.type)
            // Values + placeholders let the client SEE what a field contains (a mis-typed value is
            // visible immediately) and name placeholder-only fields. Secure values stay masked.
            let ph = String((el.xcElement?.placeholderValue ?? "").prefix(40))
            // Secure values: length-preserving dots (content-free, capped) — a double-typed
            // password is then VISIBLE as 16 dots where 8 were expected.
            let val = role == "secureField"
                ? (el.value.isEmpty ? "" : String(repeating: "•", count: min(el.value.count, 24)))
                : String(el.value.prefix(60))
            return "{\"type\":\"\(el.type)\",\"role\":\"\(role)\",\"id\":\"\(escapeJSON(el.identifier))\",\"label\":\"\(escapeJSON(el.label))\",\"value\":\"\(escapeJSON(val))\",\"placeholder\":\"\(escapeJSON(ph))\",\"enabled\":\(el.isEnabled),\"hittable\":\(el.isHittable),\"x\":\(Int(el.frame.midX)),\"y\":\(Int(el.frame.midY)),\"w\":\(Int(el.frame.width)),\"h\":\(Int(el.frame.height))}"
        }
        json += arr.joined(separator: ",")
        json += "]}"
        print("OCQA_UITREE_START")
        print(json)
        print("OCQA_UITREE_END")
    }

    private func buildAppState(elements: [SimpleElement]) -> (title: String?, elements: [SimpleElement]) {
        return (detectTitle(elements), elements)
    }

    private func emitProgress(action: Int, maxActions: Int, states: Int) {
        print("OCQA_PROGRESS:{\"action\":\(action),\"max\":\(maxActions),\"states\":\(states)}")
    }

    /// Why the last replaceText could not type — surfaced as the step's detail so a flow says
    /// "the field never took keyboard focus" instead of dying on an XCTest assertion.
    private var lastTypeFailure = ""

    /// Give a field keyboard focus and PROVE it before typing. `element.tap()` returning is not
    /// proof: SwiftUI fields inside a ScrollView regularly report an accessibility frame that
    /// lags the visible layout (content above them resolved and shifted), so the first tap lands
    /// on empty space, `typeText` then fails XCTest's "Neither element nor any descendant has
    /// keyboard focus" assertion and the whole run dies. Strategy: tap, poll for focus, and on a
    /// miss re-resolve the element (fresh snapshot) and try a coordinate tap at its centre, then
    /// a tap nudged to the top of the frame. Three attempts, ~4 s worst case.
    private func focusForTyping(_ element: XCUIElement) -> Bool {
        func focused() -> Bool { (element.value(forKey: "hasKeyboardFocus") as? Bool) ?? false }
        if focused() { return true }
        func settleUntilFocused() -> Bool {
            let deadline = Date().addingTimeInterval(1.2)
            repeat {
                if focused() { return true }
                Thread.sleep(forTimeInterval: 0.15)
            } while Date() < deadline
            return focused()
        }
        // A field further down a form is usually UNDER the keyboard that the previous
        // field opened, so every tap below lands on a key instead and three attempts
        // report "never took keyboard focus" for a field that was simply unreachable.
        // sessionTapById already dismisses and scrolls for taps; typing needs the same
        // or no form taller than the keyboard can be filled at all.
        func keyboardCovers(_ el: XCUIElement) -> Bool {
            let keyboard = app.keyboards.firstMatch
            guard keyboard.exists else { return false }
            let f = el.frame, k = keyboard.frame
            return f.intersects(k) || f.minY >= k.minY
        }

        for attempt in 0..<5 {
            switch attempt {
            case 0:
                if element.isHittable { element.tap() } else { element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap() }
            case 1:
                element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            case 2:
                // Frame may be stale by a few rows: tap just inside its top edge, which stays
                // within the visible control when content shifted up.
                element.coordinate(withNormalizedOffset: CGVector(dx: 0.35, dy: 0.2)).tap()
            case 3:
                // Get the keyboard out of the way and try where the field now sits.
                dismissKeyboardIfPresent()
                waitForAnimationsToSettle()
                if element.isHittable { element.tap() } else { element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap() }
            default:
                // Still out of reach: bring it up the screen, then tap.
                dismissKeyboardIfPresent()
                app.swipeUp()
                Thread.sleep(forTimeInterval: 0.25)
                if element.isHittable { element.tap() } else { element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap() }
            }
            if settleUntilFocused() {
                if attempt > 0 { print("OCQA_STATE:type_focus_recovered attempt=\(attempt + 1)") }
                return true
            }
            let f = element.frame
            print("OCQA_STATE:type_focus_miss attempt=\(attempt + 1) frame=\(Int(f.minX)),\(Int(f.minY)),\(Int(f.width))x\(Int(f.height)) keyboard=\(app.keyboards.count) covered=\(keyboardCovers(element)) focusedElsewhere=\(focusedField().map { fieldDesc($0) } ?? "none")")
        }
        return false
    }

    /// What is sitting in front of a field, in the words a person would use.
    ///
    /// "It never took keyboard focus" is true and useless: it sends whoever reads it hunting
    /// through screenshots for the reason. Nine times out of ten the reason is something drawn
    /// over the field — a sheet, a drawer, an alert, a popover — and naming it turns the fix
    /// into one step (TM-496). Alerts first because they also block everything else, then the
    /// frontmost container whose frame covers the field's centre.
    private func whatCovers(_ element: XCUIElement) -> String? {
        let target = element.frame
        guard target.width > 0, target.height > 0 else { return nil }
        let centre = CGPoint(x: target.midX, y: target.midY)

        // Everything below reads through `try? snapshot()`. This runs at the moment a step has
        // already failed, over every sheet, popover and container on screen — exactly when the
        // tree is most likely to be mid-change — and a live property read on a row that has
        // moved fails the whole run instead of this one lookup (TM-496).
        func firstWords(_ snapshot: XCUIElementSnapshot) -> String {
            let own = snapshot.label.trimmingCharacters(in: .whitespacesAndNewlines)
            if !own.isEmpty { return own }
            let texts = snapshot.children
                .filter { $0.elementType == .staticText }
                .prefix(3)
                .map { $0.label.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
            // Enough to recognise it on the screen, not the whole panel read aloud.
            let joined = texts.joined(separator: " · ")
            return joined.count > 60 ? String(joined.prefix(57)) + "…" : joined
        }

        for alert in app.alerts.allElementsBoundByIndex {
            guard let snapshot = try? alert.snapshot() else { continue }
            let what = firstWords(snapshot)
            return what.isEmpty ? "an alert" : "the alert ‘\(what)’"
        }
        // Sheets, popovers and dialogs are unambiguous: if one covers the field, it is the
        // thing in the way. A plain container is not — every ancestor of the field also
        // "covers" it — so among those, only consider ones the app gave an accessibility
        // identifier, which is what authors do to drawers and overlays and not to layout
        // boxes. When nothing qualifies we say nothing rather than guess at an ancestor.
        let screen = app.frame.width * app.frame.height
        var best: (area: CGFloat, text: String)? = nil
        func holdsAField(_ snapshot: XCUIElementSnapshot) -> Bool {
            if snapshot.elementType == .textField || snapshot.elementType == .secureTextField || snapshot.elementType == .textView { return true }
            return snapshot.children.contains(where: holdsAField)
        }
        func consider(_ candidate: XCUIElement, _ noun: String, mustNotHoldTheField: Bool) {
            guard let snapshot = try? candidate.snapshot() else { return }
            let frame = snapshot.frame
            guard frame.contains(centre), frame.width > 0, frame.height > 0 else { return }
            guard screen == 0 || frame.width * frame.height < screen * 0.98 else { return }
            // Every ancestor of the field also "covers" it. Measured discriminator: an ancestor
            // contains the text fields of the screen, an overlay drawn on top contains none.
            if mustNotHoldTheField && holdsAField(snapshot) { return }
            let what = firstWords(snapshot)
            guard !what.isEmpty else { return }
            let area = frame.width * frame.height
            // The smallest covering thing is the one actually in front, not its container.
            if best == nil || area < best!.area { best = (area, "the \(noun) ‘\(what)’") }
        }
        for candidate in app.sheets.allElementsBoundByIndex { consider(candidate, "sheet", mustNotHoldTheField: false) }
        for candidate in app.popovers.allElementsBoundByIndex { consider(candidate, "popover", mustNotHoldTheField: false) }
        for candidate in app.otherElements.allElementsBoundByIndex { consider(candidate, "panel", mustNotHoldTheField: true) }
        if let best { return best.text }
        if app.keyboards.firstMatch.exists, app.keyboards.firstMatch.frame.intersects(target) { return "the keyboard" }
        // Measured on a SwiftUI drawer (a VStack with a .regularMaterial background over the
        // form): NOTHING in the accessibility tree corresponds to it. An identifier put on such
        // a container is pushed down onto its child texts, which sit elsewhere on the screen,
        // and the material itself is not an element at all — every candidate covering the field
        // was an unnamed full-screen ancestor. So the overlay cannot be named, and claiming
        // otherwise would be a guess.
        //
        // What is still true and still saves the search: the field is on screen and not
        // hittable, which only happens when something is drawn over it.
        if !element.isHittable {
            return "something with no accessibility identity (a drawer or a material overlay shows this way)"
        }
        return nil
    }

    // Replace existing field contents to avoid repeatedly appending test text. Returns false
    // (and records `lastTypeFailure`) instead of letting XCTest abort the run when the field
    // cannot be focused.
    @discardableResult
    private func replaceText(on element: XCUIElement, with text: String) -> Bool {
        lastTypeFailure = ""
        guard focusForTyping(element) else {
            let f = element.frame
            // Say what is in the way before saying what did not happen: the covering element is
            // the actionable half of this message (TM-496).
            let covering = whatCovers(element)
            lastTypeFailure = "‘\(fieldDesc(element))’ was found (frame \(Int(f.minX)),\(Int(f.minY)) \(Int(f.width))×\(Int(f.height))) but never took keyboard focus, including after dismissing the keyboard and scrolling it into view"
                + (covering.map { " — \($0) is in front of it" } ?? "")
                + (app.keyboards.count == 0 ? " — no keyboard appeared" : "")
                + (focusedField().map { " — focus is on ‘\(fieldDesc($0))’" } ?? "")
            print("OCQA_STATE:type_focus_failed detail=\(escapeJSON(lastTypeFailure))")
            return false
        }

        func hasContent() -> Bool {
            guard let value = element.value as? String else { return false }
            return !value.isEmpty && value != element.placeholderValue
        }
        if hasContent() {
            // A tap may put the cursor in the middle. Select the complete field instead of
            // deleting only the prefix, then prove it is empty before inserting new text.
            element.typeKey("a", modifierFlags: .command)
            element.typeText(XCUIKeyboardKey.delete.rawValue)
            // Command-A and forward delete are hardware-keyboard keys, and the simulator's
            // hardware keyboard is disconnected by default — which is how CI runs. XCUITest
            // cannot press a key the software keyboard does not have: the selection never
            // happens, and forwardDelete's raw value (U+F728, a private-use character) is
            // INSERTED as literal text. Clearing a 54-character field therefore left it holding
            // 54 unrenderable glyphs and reported "could not be cleared". Backspace IS on the
            // software keyboard, so clear with backspace alone, re-anchoring the caret past the
            // end of the visible text each pass to reach a suffix that was scrolled out of view.
            var passes = 0
            while hasContent(), passes < 4 {
                passes += 1
                guard let remaining = element.value as? String else { break }
                element.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
                element.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue,
                                        count: remaining.utf16.count + 2))
                // An empty field reports its placeholder, so this compares unequal once cleared.
                if (element.value as? String) == remaining { break }
            }
            let deadline = Date().addingTimeInterval(1.0)
            while hasContent() && Date() < deadline { Thread.sleep(forTimeInterval: 0.1) }
            guard !hasContent() else {
                lastTypeFailure = "Field contents could not be cleared; replacement was not entered"
                return false
            }
        }

        element.typeText(text)
        return true
    }
}
