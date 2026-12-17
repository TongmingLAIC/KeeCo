import AppKit
import ApplicationServices
import ScreenCaptureKit
import CoreImage

private typealias Object = [String: Any]
private struct Refusal: Error {
    let code: String
    init(_ code: String) { self.code = code }
}

private func attribute<T>(_ element: AXUIElement, _ key: String) -> T? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value as? T
}

private func frame(_ element: AXUIElement) -> CGRect? {
    var position = CGPoint.zero
    var size = CGSize.zero
    guard let point: AXValue = attribute(element, kAXPositionAttribute),
          let extent: AXValue = attribute(element, kAXSizeAttribute),
          AXValueGetValue(point, .cgPoint, &position),
          AXValueGetValue(extent, .cgSize, &size) else { return nil }
    return CGRect(origin: position, size: size)
}

private func box(_ rect: CGRect) -> Object {
    ["x": rect.minX, "y": rect.minY, "width": rect.width, "height": rect.height]
}

private func sessionAvailable() -> Bool {
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
    return session[kCGSessionOnConsoleKey as String] as? Bool == true &&
        session["CGSSessionScreenIsLocked"] as? Bool != true
}

private func permitted() -> Bool {
    sessionAvailable() && AXIsProcessTrusted() && CGPreflightScreenCaptureAccess()
}

private struct Application {
    let name: String
    let id: String
    let url: URL
}

private func applications() -> [Application] {
    let files = FileManager.default
    let roots = ["/System/Applications", "/System/Applications/Utilities", "/Applications",
                 "/Applications/Utilities", NSHomeDirectory() + "/Applications"]
    var seen = Set<String>()
    var result: [Application] = []
    for root in roots {
        let urls = try? files.contentsOfDirectory(at: URL(fileURLWithPath: root),
            includingPropertiesForKeys: [.isSymbolicLinkKey], options: [.skipsHiddenFiles])
        for url in urls ?? [] where url.pathExtension == "app" {
            guard (try? url.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == false,
                  let bundle = Bundle(url: url), let id = bundle.bundleIdentifier,
                  id.range(of: #"^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$"#, options: .regularExpression) != nil,
                  !id.hasPrefix("com.keeco."), !id.hasPrefix("ac.cn.tlaic.keeco"),
                  bundle.object(forInfoDictionaryKey: "LSBackgroundOnly") as? Bool != true,
                  bundle.object(forInfoDictionaryKey: "LSUIElement") as? Bool != true,
                  seen.insert(id).inserted else { continue }
            let name = bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
                ?? url.deletingPathExtension().lastPathComponent
            result.append(Application(name: name, id: id, url: url))
        }
    }
    return result.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
}

private struct Capture {
    let token: String
    let bounds: CGRect
    let width: Int
    let height: Int

    func point(_ args: Object, prefix: String = "") throws -> CGPoint {
        guard let x = args[prefix + "x"] as? Int, let y = args[prefix + "y"] as? Int,
              (0..<width).contains(x), (0..<height).contains(y) else { throw Refusal("px_frame_mismatch") }
        return CGPoint(x: bounds.minX + CGFloat(x) * bounds.width / CGFloat(width),
                       y: bounds.minY + CGFloat(y) * bounds.height / CGFloat(height))
    }
}

@available(macOS 14, *)
private func configuration(_ bounds: CGRect, _ args: Object) -> SCStreamConfiguration {
    let config = SCStreamConfiguration()
    config.showsCursor = false
    config.ignoreShadowsSingleWindow = true
    let edge = min(1600, max(64, args["max_image_dimension"] as? Int ?? 1280))
    let ratio = min(CGFloat(edge) / max(bounds.width, bounds.height), 2)
    config.width = max(1, Int((bounds.width * ratio).rounded()))
    config.height = max(1, Int((bounds.height * ratio).rounded()))
    return config
}

@available(macOS 14, *)
@MainActor private func render(_ filter: SCContentFilter, _ bounds: CGRect, _ args: Object) async throws -> (String, Int, Int) {
    let config = configuration(bounds, args)
    // ScreenCaptureKit can omit the completion for a disappearing window. Keep the input pipe responsive.
    let images = AsyncStream<CGImage> { continuation in
        SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { image, _ in
            if let image { continuation.yield(image) }
            continuation.finish()
        }
        let timeout = Task {
            do { try await Task.sleep(nanoseconds: 2_000_000_000) } catch { return }
            continuation.finish()
        }
        continuation.onTermination = { _ in timeout.cancel() }
    }
    var iterator = images.makeAsyncIterator()
    guard let image = await iterator.next() else { throw Refusal("image_unavailable") }
    return try encoded(image, jpeg: false)
}

private func encoded(_ image: CGImage, jpeg: Bool) throws -> (String, Int, Int) {
    func encode(_ image: CGImage) -> Data? {
        NSBitmapImageRep(cgImage: image).representation(using: jpeg ? .jpeg : .png,
            properties: jpeg ? [.compressionFactor: 0.72] : [:])
    }
    var bitmap = image
    var data = encode(bitmap)
    while let bytes = data, bytes.count > 768 * 1024 {
        let width = max(1, bitmap.width * 3 / 4)
        let height = max(1, bitmap.height * 3 / 4)
        guard max(width, height) >= 64,
              let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            else { throw Refusal("image_too_large") }
        context.interpolationQuality = .high
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        guard let smaller = context.makeImage() else { throw Refusal("image_unavailable") }
        bitmap = smaller
        data = encode(bitmap)
    }
    guard let data else { throw Refusal("image_unavailable") }
    return (data.base64EncodedString(), bitmap.width, bitmap.height)
}

private struct Hit: Equatable {
    let pid: pid_t
    let id: CGWindowID
    let frame: CGRect
}

// The viewer consumes only the newest complete buffer. No model observation or AX token is issued here.
@available(macOS 14, *)
@MainActor private final class Preview: NSObject, @preconcurrency SCStreamOutput {
    private let context = CIContext(options: [.cacheIntermediates: false])
    private var stream: SCStream?
    private var frame: (CVPixelBuffer, [Hit])?
    private var layout: (() -> [Hit]?)?
    private var generation = 0
    private var lastSample = 0.0
    private var bounds = CGRect.zero
    private var idle: Task<Void, Never>?

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard stream === self.stream, type == .screen, sample.isValid,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]],
              attachments.first?[.status] as? Int == SCFrameStatus.complete.rawValue else { return }
        guard let pixels = sample.imageBuffer, let hits = layout?() else { return }
        lastSample = ProcessInfo.processInfo.systemUptime
        frame = (pixels, hits)
    }

    func stop() {
        idle?.cancel()
        idle = nil
        generation += 1
        layout = nil
        let previous = stream
        stream = nil
        frame = nil
        previous?.stopCapture(completionHandler: nil)
    }

    private func start(_ source: SCStream) {
        let current = generation
        source.startCapture { [weak self] error in
            if error != nil {
                Task { @MainActor in
                    if self?.generation == current { self?.stop() }
                }
            }
        }
    }

    func latest(_ filter: SCContentFilter, _ rect: CGRect, _ args: Object,
                layout: @escaping () -> [Hit]?) async throws -> (String, Int, Int, [Hit])? {
        if bounds != rect || ProcessInfo.processInfo.systemUptime - lastSample > 10 { stop() }
        self.layout = layout
        if stream == nil {
            bounds = rect
            let config = configuration(rect, args)
            config.minimumFrameInterval = CMTime(value: 1, timescale: 8)
            config.queueDepth = 3
            config.pixelFormat = kCVPixelFormatType_32BGRA
            let source = SCStream(filter: filter, configuration: config, delegate: nil)
            try source.addStreamOutput(self, type: .screen, sampleHandlerQueue: .main)
            stream = source
            start(source)
            for _ in 0..<80 where frame == nil && stream != nil { try await Task.sleep(nanoseconds: 15_000_000) }
            if frame == nil {
                stop()
                throw Refusal("image_unavailable")
            }
        }
        idle?.cancel()
        idle = Task { [weak self] in
            do { try await Task.sleep(nanoseconds: 450_000_000) } catch { return }
            self?.stop()
        }
        guard let frame else { return nil }
        self.frame = nil
        let image = CIImage(cvPixelBuffer: frame.0)
        guard let bitmap = context.createCGImage(image, from: image.extent) else { throw Refusal("image_unavailable") }
        let (data, width, height) = try encoded(bitmap, jpeg: true)
        return (data, width, height, frame.1)
    }
}

private func mouse(_ app: NSRunningApplication, _ id: CGWindowID, _ type: CGEventType, _ point: CGPoint, _ count: Int64 = 1) throws {
    guard permitted(), !app.isTerminated, let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point,
                              mouseButton: .left) else { throw Refusal("pointer_unavailable") }
    event.setIntegerValueField(.mouseEventClickState, value: count)
    event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(id))
    event.postToPid(app.processIdentifier)
}

private func scroll(_ app: NSRunningApplication, _ id: CGWindowID, _ point: CGPoint, _ args: Object) throws {
    guard permitted(), !app.isTerminated, let direction = args["direction"] as? String,
          let amount = args["amount"] as? Int, (1...50).contains(amount) else { throw Refusal("scroll_target_unavailable") }
    let delta = Int32(amount)
    guard let event = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2,
        wheel1: direction == "up" ? delta : (direction == "down" ? -delta : 0),
        wheel2: direction == "left" ? delta : (direction == "right" ? -delta : 0), wheel3: 0)
        else { throw Refusal("scroll_unavailable") }
    event.location = point
    event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(id))
    event.postToPid(app.processIdentifier)
}

@available(macOS 14, *)
@MainActor private final class Window {
    let app: NSRunningApplication
    let id: CGWindowID
    let axApp: AXUIElement
    private var references: [String: AXUIElement] = [:]
    private var revision = 0
    private var capture: Capture?

    init?(_ app: NSRunningApplication, _ window: SCWindow) {
        self.app = app
        self.id = window.windowID
        axApp = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(axApp, 1)
        guard (try? axWindow(window.frame)) != nil else { return nil }
    }

    static func windows(of app: NSRunningApplication) async throws -> [SCWindow] {
        guard !app.isTerminated else { throw Refusal("application_closed") }
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        return content.windows.filter {
            $0.owningApplication?.processID == app.processIdentifier && $0.windowLayer == 0 &&
            $0.frame.width > 20 && $0.frame.height > 20
        }
    }

    private func surface() async throws -> SCWindow {
        guard let window = try await Self.windows(of: app).first(where: { $0.windowID == id }),
              !app.isTerminated else { throw Refusal("window_closed") }
        return window
    }

    // AX does not expose a public window number. Reject ambiguous geometry instead of guessing.
    private func axWindow(_ rect: CGRect) throws -> AXUIElement {
        let all: [AXUIElement] = attribute(axApp, kAXWindowsAttribute) ?? []
        let matching = all.filter {
            guard let f = frame($0) else { return false }
            return abs(f.minX - rect.minX) < 2 && abs(f.minY - rect.minY) < 2 &&
                   abs(f.width - rect.width) < 2 && abs(f.height - rect.height) < 2
        }
        guard matching.count == 1 else { throw Refusal("ambiguous_accessibility_window") }
        return matching[0]
    }

    private func inspect(_ root: AXUIElement, limit: Int) -> Object {
        var nodes: [Object] = []
        var truncated = false
        let until = ProcessInfo.processInfo.systemUptime + 3
        func visit(_ node: AXUIElement, parent: Int?, depth: Int) {
            if truncated { return }
            if depth > 24 || nodes.count >= limit || ProcessInfo.processInfo.systemUptime > until {
                truncated = true
                return
            }
            let role: String = attribute(node, kAXRoleAttribute) ?? "AXUnknown"
            let subrole: String? = attribute(node, kAXSubroleAttribute)
            let secure = subrole == kAXSecureTextFieldSubrole
            let index = nodes.count
            let token = "ax-\(revision)-\(index)"
            var row: Object = ["element_token":token, "element_index":index, "role":role]
            if let parent { row["parent_index"] = parent }
            if let rect = frame(node) { row["frame"] = box(rect) }
            let label: String? = attribute(node, kAXTitleAttribute) ?? attribute(node, kAXDescriptionAttribute)
            if let label { row["label"] = String(label.prefix(256)) }
            if !secure {
                if let value: String = attribute(node, kAXValueAttribute) { row["value"] = String(value.prefix(200)) }
                else if let value: NSNumber = attribute(node, kAXValueAttribute) { row["value"] = value.stringValue }
                references[token] = node
                var actions: CFArray?
                if AXUIElementCopyActionNames(node, &actions) == .success {
                    row["actions"] = actions as? [String] ?? []
                }
            }
            nodes.append(row)
            guard !secure else { return }
            let children: [AXUIElement] = attribute(node, kAXChildrenAttribute) ?? []
            for child in children {
                visit(child, parent: index, depth: depth+1)
                if truncated { break }
            }
        }
        visit(root, parent: nil, depth: 0)
        return ["elements":nodes, "truncated":truncated]
    }

    private func snapshot(_ args: Object, _ window: SCWindow) async throws -> Object {
        let preview = args["display_only"] as? Bool == true
        if !preview {
            revision += 1
            references.removeAll()
            capture = nil
        }
        var result: Object = [:]
        if args["include_accessibility_tree"] as? Bool != false {
            let root = try axWindow(window.frame)
            result = inspect(root, limit: min(512, args["max_elements"] as? Int ?? 256))
        }
        result["window_bounds"] = box(window.frame)
        if args["include_screenshot"] as? Bool != false {
            let filter = SCContentFilter(desktopIndependentWindow: window)
            let (png, width, height) = try await render(filter, window.frame, args)
            result["png"] = png
            if !preview {
                let token = "frame-\(revision)"
                capture = Capture(token: token, bounds: window.frame, width: width, height: height)
                result["capture_id"] = token
            }
        }
        guard permitted(), !app.isTerminated else { throw Refusal("permission_required") }
        return result
    }

    func reveal(_ surface: SCWindow, authorize: () throws -> Void) throws {
        let root = try axWindow(surface.frame)
        guard permitted(), !app.isTerminated else { throw Refusal("window_closed") }
        if attribute(root, kAXMinimizedAttribute) as Bool? == true {
            try authorize()
            guard AXUIElementSetAttributeValue(root, kAXMinimizedAttribute as CFString, kCFBooleanFalse) == .success
                else { throw Refusal("window_restore_refused") }
        }
        try authorize()
        if app.isHidden { app.unhide() }
        try authorize()
        app.activate(options: [.activateIgnoringOtherApps])
        try authorize()
        guard AXUIElementPerformAction(root, kAXRaiseAction as CFString) == .success
            else { throw Refusal("window_focus_changed") }
    }

    private func focused(_ root: AXUIElement) throws {
        guard permitted(), let current: AXUIElement = attribute(axApp, kAXFocusedWindowAttribute),
              CFEqual(current, root), !app.isTerminated else { throw Refusal("window_focus_changed") }
    }

    private func key(_ keys: [String]) throws {
        let codes: [String: CGKeyCode] = [
            "a":0,"s":1,"d":2,"f":3,"h":4,"g":5,"z":6,"x":7,"c":8,"v":9,"b":11,
            "q":12,"w":13,"e":14,"r":15,"y":16,"t":17,"1":18,"2":19,"3":20,"4":21,
            "6":22,"5":23,"=":24,"9":25,"7":26,"-":27,"8":28,"0":29,"]":30,"o":31,
            "u":32,"[":33,"i":34,"p":35,"return":36,"enter":36,"l":37,"j":38,"'":39,
            "k":40,";":41,"\\":42,",":43,"/":44,"n":45,"m":46,".":47,"tab":48,
            "space":49," ":49,"`":50,"delete":51,"escape":53,"esc":53,"home":115,"end":119,
            "pageup":116,"pagedown":121,"left":123,"right":124,"down":125,"up":126
        ]
        guard let main = keys.last, let code = codes[main] else { throw Refusal("unsupported_key") }
        var flags: CGEventFlags = []
        for modifier in keys.dropLast() {
            switch modifier {
            case "cmd": flags.insert(.maskCommand)
            case "ctrl": flags.insert(.maskControl)
            case "option": flags.insert(.maskAlternate)
            case "shift": flags.insert(.maskShift)
            case "fn": flags.insert(.maskSecondaryFn)
            default: throw Refusal("unsupported_modifier")
            }
        }
        for down in [true, false] {
            guard permitted(), !app.isTerminated, let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
                else { throw Refusal("key_unavailable") }
            event.flags = flags
            event.postToPid(app.processIdentifier)
        }
    }

    func perform(_ tool: String, _ args: Object, authorize: () throws -> Void = {}) async throws -> Object {
        let window = try await surface()
        if tool == "get_window_state" { return try await snapshot(args, window) }
        let root = try axWindow(window.frame)
        guard permitted() else { throw Refusal("permission_required") }
        if tool == "bring_to_front" {
            try authorize()
            app.activate(options: [.activateIgnoringOtherApps])
            _ = AXUIElementPerformAction(root, kAXRaiseAction as CFString)
            return [:]
        }
        var element: AXUIElement?
        if let token = args["element_token"] as? String {
            guard let entry = references[token], CFEqual(entry, root) || belongs(entry, to: root)
                else { throw Refusal("stale_element") }
            element = entry
        }
        var point: CGPoint?
        if args["x"] != nil || tool == "drag" {
            guard let capture, args["capture_id"] as? String == capture.token,
                  capture.bounds == window.frame else { throw Refusal("px_frame_mismatch") }
            point = try capture.point(args, prefix: tool == "drag" ? "from_" : "")
        }
        defer { references.removeAll(); capture = nil }
        switch tool {
        case "click" where element != nil:
            try authorize()
            guard AXUIElementPerformAction(element!, kAXPressAction as CFString) == .success
                else { throw Refusal("element_press_refused") }
        case "set_value", "type_text":
            if element == nil {
                try focused(root)
                element = attribute(axApp, kAXFocusedUIElementAttribute)
            }
            guard let target = element, belongs(target, to: root),
                  attribute(target, kAXSubroleAttribute) as String? != kAXSecureTextFieldSubrole,
                  let text = (args["value"] ?? args["text"]) as? String else { throw Refusal("text_target_unavailable") }
            let attr = tool == "set_value" ? kAXValueAttribute : kAXSelectedTextAttribute
            try authorize()
            guard AXUIElementSetAttributeValue(target, attr as CFString, text as CFString) == .success
                else { throw Refusal("text_input_refused") }
            if tool == "set_value", let actual: String = attribute(target, kAXValueAttribute), actual == text {
                return ["effect":"confirmed"]
            }
        case "press_key", "hotkey":
            try focused(root)
            try authorize()
            try key(args["keys"] as? [String] ?? [args["key"] as? String ?? ""])
        case "click":
            try focused(root)
            guard let point else { throw Refusal("frame_required") }
            for count in 1...(args["count"] as? Int == 2 ? 2 : 1) {
                try mouse(app, id, .leftMouseDown, point, Int64(count))
                try mouse(app, id, .leftMouseUp, point, Int64(count))
            }
        case "drag":
            try focused(root)
            guard let point, let capture else { throw Refusal("frame_required") }
            let end = try capture.point(args, prefix: "to_")
            try mouse(app, id, .leftMouseDown, point)
            try mouse(app, id, .leftMouseDragged, end)
            try mouse(app, id, .leftMouseUp, end)
        case "scroll":
            try focused(root)
            if let element, let rect = frame(element) { point = CGPoint(x:rect.midX, y:rect.midY) }
            guard let point, window.frame.contains(point) else { throw Refusal("scroll_target_unavailable") }
            try authorize()
            try scroll(app, id, point, args)
        default: throw Refusal("unsupported_action")
        }
        return ["effect":"possible"]
    }

    private func belongs(_ node: AXUIElement, to root: AXUIElement) -> Bool {
        guard let window: AXUIElement = attribute(node, kAXWindowAttribute) else { return false }
        return CFEqual(window, root)
    }
}

@available(macOS 14, *)
@MainActor private final class Desktop: NSObject {
    let id: String
    private let controller: pid_t
    private enum View {
        case display(CGDirectDisplayID)
        case window(NSRunningApplication, CGWindowID)

        var token: String {
            switch self {
            case .display(let id): return "view-display-\(id)"
            case .window(let app, let id): return "view-window-\(app.processIdentifier)-\(id)"
            }
        }
    }
    private struct Frame {
        let capture: Capture
        let view: String
        let hits: [Hit]
    }
    private var selected = View.display(CGMainDisplayID())
    private var choices: [String: View] = [:]
    let live = Preview()
    private var previews: [Frame] = []
    private var observation: Frame?
    private var sequence = 0
    private var keyboard: View?
    private var lastClick: (Hit, CGPoint, TimeInterval)?
    private var inspected: Window?
    private static let handoff = "handoff-desktop"
    private static let pointerEvents: [CGEventType] = [
        .mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseUp, .rightMouseUp,
        .otherMouseUp, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel, .tabletPointer
    ]
    private struct Grant {
        enum Phase { case armed, ready, active, interrupted }
        let fence: Int
        var input: [UInt32]
        var phase = Phase.armed
    }
    private var grant: Grant?
    private var lockCheck: Task<Void, Never>?

    init(_ id: String, _ controller: pid_t) {
        self.id = id
        self.controller = controller
        super.init()
        let center = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.didDeactivateApplicationNotification, NSWorkspace.didActivateApplicationNotification,
                     NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.willSleepNotification] {
            center.addObserver(self, selector: #selector(workspaceChanged(_:)), name: name, object: nil)
        }
    }

    // Latch focus loss even when KeeCo regains focus before the next request.
    @objc private func workspaceChanged(_ notification: Notification) {
        switch notification.name {
        case NSWorkspace.didDeactivateApplicationNotification, NSWorkspace.didActivateApplicationNotification:
            guard grant?.phase == .ready else { return }
            let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            if notification.name == NSWorkspace.didDeactivateApplicationNotification {
                if let app, app.processIdentifier != controller { return }
            } else if app?.processIdentifier == controller { return }
        default: break
        }
        grant?.phase = .interrupted
    }

    // HID excludes our events sent to an app. The key-up completing a keyboard handoff is not new input.
    private func inputCounts() -> [UInt32] {
        (Self.pointerEvents + [.keyDown, .flagsChanged]).map {
            CGEventSource.counterForEventType(.hidSystemState, eventType: $0)
        }
    }

    private func arm(_ args: Object) throws {
        guard args["human"] as? Bool == true, let fence = args["fence"] as? Int,
              (0..<Int.max).contains(fence) else { throw Refusal("foreground_required") }
        lockCheck?.cancel()
        grant = Grant(fence: fence + 1, input: inputCounts())
        lockCheck = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                guard let mode = self?.state(fence + 1), mode == "realtime" || mode == "ready" else { return }
            }
        }
    }

    private func state(_ fence: Int?) -> String {
        guard let current = grant, current.fence == fence else { return "background" }
        let waiting = current.phase == .ready
        guard current.phase != .interrupted, permitted(),
              waiting ? NSWorkspace.shared.frontmostApplication?.processIdentifier == controller :
                  inputCounts() == current.input else {
            grant?.phase = .interrupted
            return "interrupted"
        }
        return waiting ? "ready" : "realtime"
    }

    private func awaitTask(_ args: Object) throws -> Object {
        let fence = args["fence"] as? Int
        guard args["desktop_mode"] == nil, args["human"] as? Bool != true,
              grant?.phase == .armed, state(fence) == "realtime" else { throw Refusal("foreground_revoked") }
        grant?.phase = .ready
        guard state(fence) == "ready" else { throw Refusal("foreground_revoked") }
        return ["state": "ready"]
    }

    private func authorize(_ args: Object, app: NSRunningApplication? = nil, foreground: Bool = false) throws {
        if args["desktop_mode"] != nil {
            let fence = args["fence"] as? Int
            guard args["desktop_mode"] as? String == "realtime",
                  args["human"] as? Bool != true, args["display_only"] as? Bool != true,
                  args["catalog_only"] as? Bool != true else { throw Refusal("foreground_revoked") }
            if grant?.phase == .ready {
                // Sample before the focus check so input racing the first task request still interrupts it.
                let baseline = inputCounts()
                guard state(fence) == "ready" else { throw Refusal("foreground_revoked") }
                grant?.input = baseline
                grant?.phase = .active
            }
            guard state(fence) == "realtime" else { throw Refusal("foreground_revoked") }
            grant?.phase = .active
            return
        }
        guard permitted() else { throw Refusal(sessionAvailable() ? "permission_required" : "session_locked") }
        if args["human"] as? Bool == true { return }
        if foreground { throw Refusal("foreground_required") }
        guard let app else { return }
        if app.isActive || NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier {
            throw Refusal("user_active")
        }
        if Self.pointerEvents.contains(where: {
            CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) < 1.5
        }), let point = CGEvent(source: nil)?.location {
            var hovered: AXUIElement?
            var pid: pid_t = 0
            if AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hovered) == .success,
               let hovered, AXUIElementGetPid(hovered, &pid) == .success, pid == app.processIdentifier {
                throw Refusal("user_active")
            }
        }
    }

    private func excluded(_ app: SCRunningApplication) -> Bool {
        app.processID == controller || app.processID == getpid() ||
            app.bundleIdentifier.hasPrefix("com.keeco.") || app.bundleIdentifier.hasPrefix("ac.cn.tlaic.keeco")
    }

    private func select(_ view: View) {
        live.stop()
        selected = view
        lastClick = nil
        previews.removeAll()
        choices.removeAll()
        observation = nil
        inspected = nil
        if case .window = view { keyboard = view } else { keyboard = nil }
    }

    private func window(_ view: View, _ content: SCShareableContent) -> SCWindow? {
        guard case .window(let app, let id) = view, !app.isTerminated else { return nil }
        return content.windows.first { $0.windowID == id && $0.owningApplication?.processID == app.processIdentifier }
    }

    private func resolve(_ view: View, _ content: SCShareableContent, restoring: Bool = false) throws -> (SCContentFilter, CGRect) {
        switch view {
        case .display(let id):
            guard let display = content.displays.first(where: { $0.displayID == id })
                else { throw Refusal("display_closed") }
            let filter = SCContentFilter(display: display, excludingApplications: content.applications.filter(excluded),
                                         exceptingWindows: [])
            if #available(macOS 14.2, *) { filter.includeMenuBar = true }
            return (filter, display.frame)
        case .window:
            guard let surface = window(view, content), restoring || surface.isOnScreen else { throw Refusal("window_closed") }
            return (SCContentFilter(desktopIndependentWindow: surface), surface.frame)
        }
    }

    private func catalog(_ content: SCShareableContent, human: Bool) -> [Object] {
        choices.removeAll()
        var rows: [Object] = []
        if human {
            choices[Self.handoff] = selected
            rows.append(["element_token": Self.handoff, "role": "AXButton", "label": "实时接管",
                         "actions": ["AXPress"]])
        }
        func add(_ view: View, _ label: String, _ role: String) {
            choices[view.token] = view
            let title = (view.token == selected.token ? "✓ " : "") + label
            rows.append(["element_token": view.token, "role": role, "label": String(title.prefix(240)),
                         "actions": ["AXPress"]])
        }
        if case .window = selected, window(selected, content)?.isOnScreen == true {
            let token = "front-" + selected.token
            choices[token] = selected
            rows.append(["element_token": token, "role": "AXButton", "label": "切到前台（会切换焦点）",
                         "actions": ["AXPress"]])
        }
        for (index, display) in content.displays.enumerated() {
            add(.display(display.displayID), "显示器 \(index + 1) · \(display.width) × \(display.height)", "AXDisplay")
        }
        for surface in content.windows where surface.windowLayer == 0 && surface.frame.width > 20 && surface.frame.height > 20 {
            guard let owner = surface.owningApplication, !excluded(owner),
                  let app = NSRunningApplication(processIdentifier: owner.processID), !app.isTerminated else { continue }
            let title = surface.title ?? ""
            let label = title.isEmpty || title == owner.applicationName ? owner.applicationName : "\(owner.applicationName) · \(title)"
            let view = View.window(app, surface.windowID)
            if surface.isOnScreen {
                add(view, label, "AXWindow")
            } else if app.activationPolicy == .regular && !title.isEmpty {
                let token = "restore-" + view.token
                choices[token] = view
                rows.append(["element_token": token, "role": "AXWindow",
                             "label": "恢复并切到前台 · " + String(label.prefix(220)), "actions": ["AXPress"]])
            }
            if rows.count >= 256 { break }
        }
        return rows
    }

    // Preserve the compositor's front-to-back ordering, with exactly the exclusions used for the image.
    private func layout(_ content: SCShareableContent, _ bounds: CGRect) throws -> [Hit] {
        if case .window(let app, let id) = selected {
            return [Hit(pid: app.processIdentifier, id: id, frame: bounds)]
        }
        guard let list = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [Object] else {
            throw Refusal("desktop_layout_unavailable")
        }
        let blocked = Set(content.applications.filter(excluded).map(\.processID))
        return list.compactMap { item in
            guard let pid = item[kCGWindowOwnerPID as String] as? pid_t, pid > 0, pid != controller,
                  !blocked.contains(pid), let id = item[kCGWindowNumber as String] as? CGWindowID,
                  let raw = item[kCGWindowBounds as String] as? Object,
                  let rect = CGRect(dictionaryRepresentation: raw as CFDictionary), rect.intersects(bounds),
                  (item[kCGWindowAlpha as String] as? Double ?? 1) > 0 else { return nil }
            return Hit(pid: pid, id: id, frame: rect)
        }
    }

    private func snapshot(_ args: Object, _ content: SCShareableContent) async throws -> Object {
        let preview = args["display_only"] as? Bool == true
        let catalogOnly = args["catalog_only"] as? Bool == true
        if !preview {
            inspected = nil
            observation = nil
            choices.removeAll()
        }
        if let expected = args["expected_surface_id"] as? String, expected != selected.token {
            throw Refusal("px_frame_mismatch")
        }
        // A disappearing window must not turn a request for its pixels into a full desktop capture.
        guard let (filter, bounds) = try? resolve(selected, content) else {
            live.stop()
            keyboard = nil
            previews.removeAll()
            if preview { throw Refusal("window_closed") }
            return ["surface_closed": true, "elements": catalog(content, human: catalogOnly)]
        }
        var result: Object = ["surface_id": selected.token, "window_bounds": box(bounds)]
        if !preview {
            if args["include_accessibility_tree"] as? Bool != false {
                var rows = catalog(content, human: catalogOnly)
                if !catalogOnly, case .window(let app, _) = selected,
                   let surface = window(selected, content), let current = Window(app, surface) {
                    var tree = args
                    tree["include_screenshot"] = false
                    let body = try await current.perform("get_window_state", tree)
                    inspected = current
                    rows += body["elements"] as? [Object] ?? []
                    result["truncated"] = body["truncated"]
                }
                result["elements"] = rows
            }
        }
        if !catalogOnly && args["include_screenshot"] as? Bool != false {
            let image: String, width: Int, height: Int, hits: [Hit]
            if preview {
                let next = try await live.latest(filter, bounds, args) { [weak self] in
                    guard let self else { return nil }
                    return try? self.layout(content, bounds)
                }
                guard let next else { return ["unchanged": true] }
                (image, width, height, hits) = next
            } else {
                hits = try layout(content, bounds)
                (image, width, height) = try await render(filter, bounds, args)
            }
            sequence += 1
            let capture = Capture(token: "desk-\(sequence)", bounds: bounds, width: width, height: height)
            let frame = Frame(capture: capture, view: selected.token, hits: hits)
            if preview {
                previews.append(frame)
                if previews.count > 16 { previews.removeFirst() }
            } else {
                observation = frame
            }
            result[preview ? "jpeg" : "png"] = image
            result["capture_id"] = capture.token
        }
        guard permitted() else { throw Refusal("permission_required") }
        return result
    }

    private func press(_ app: NSRunningApplication, _ hit: Hit, _ point: CGPoint, _ args: Object) throws -> Bool {
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.5)
        var node: AXUIElement?
        guard AXUIElementCopyElementAtPosition(root, Float(point.x), Float(point.y), &node) == .success,
              let node, let role: String = attribute(node, kAXRoleAttribute),
              [kAXButtonRole, kAXMenuItemRole, kAXCheckBoxRole, kAXRadioButtonRole, kAXPopUpButtonRole].contains(role),
              let owner: AXUIElement = attribute(node, kAXWindowAttribute), frame(owner) == hit.frame else { return false }
        try authorize(args, app: app)
        guard permitted(), !app.isTerminated, AXUIElementPerformAction(node, kAXPressAction as CFString) == .success
            else { throw Refusal("element_press_refused") }
        return true
    }

    private func pointer(_ tool: String, _ args: Object, _ content: SCShareableContent) throws -> Object {
        let token = args["capture_id"] as? String
        let frame = args["human"] as? Bool == true ? previews.first { $0.capture.token == token } : observation
        guard let frame, frame.capture.token == token, frame.view == selected.token,
              try resolve(selected, content).1 == frame.capture.bounds else { throw Refusal("px_frame_mismatch") }
        let point = try frame.capture.point(args, prefix: tool == "drag" ? "from_" : "")
        let current = try layout(content, frame.capture.bounds)
        guard let hit = frame.hits.first(where: { $0.frame.contains(point) }),
              current.first(where: { $0.frame.contains(point) }) == hit,
              let app = NSRunningApplication(processIdentifier: hit.pid), !app.isTerminated else {
            throw Refusal("px_frame_mismatch")
        }
        try authorize(args, app: app)
        switch tool {
        case "click":
            let count = args["count"] as? Int == 2 ? 2 : 1
            if try count != 1 || !press(app, hit, point, args) {
                let now = ProcessInfo.processInfo.systemUptime
                let humanClick = args["human"] as? Bool == true && count == 1
                let repeated = humanClick && lastClick.map {
                    $0.0 == hit && now - $0.2 < NSEvent.doubleClickInterval &&
                        hypot(point.x - $0.1.x, point.y - $0.1.y) <= 4
                } == true
                for click in 1...count {
                    let state = repeated ? 2 : Int64(click)
                    try authorize(args, foreground: true)
                    try mouse(app, hit.id, .leftMouseDown, point, state)
                    try mouse(app, hit.id, .leftMouseUp, point, state)
                }
                lastClick = humanClick && !repeated ? (hit, point, now) : nil
            }
            keyboard = .window(app, hit.id)
        case "scroll":
            try authorize(args, foreground: true)
            try scroll(app, hit.id, point, args)
        case "drag":
            let end = try frame.capture.point(args, prefix: "to_")
            guard current.first(where: { $0.frame.contains(end) }) == frame.hits.first(where: { $0.frame.contains(end) })
                else { throw Refusal("px_frame_mismatch") }
            try authorize(args, foreground: true)
            try mouse(app, hit.id, .leftMouseDown, point)
            try mouse(app, hit.id, .leftMouseDragged, end)
            try mouse(app, hit.id, .leftMouseUp, end)
        default: throw Refusal("unsupported_action")
        }
        return ["effect": "possible"]
    }

    func perform(_ tool: String, _ args: Object) async throws -> Object {
        if tool == "cancel_desktop_control" {
            if grant?.fence == args["fence"] as? Int {
                grant?.phase = .interrupted
                lockCheck?.cancel()
            }
            return [:]
        }
        if tool == "get_control_state" { return ["state": state(args["fence"] as? Int)] }
        if tool == "await_desktop_task" { return try awaitTask(args) }
        try authorize(args)
        let token = args["element_token"] as? String
        if tool != "get_desktop_state", args["human"] as? Bool == true { grant?.phase = .interrupted }
        if tool == "click", token == Self.handoff {
            guard choices[Self.handoff] != nil else { throw Refusal("foreground_required") }
            try arm(args)
            choices.removeAll()
            inspected = nil
            observation = nil
            return ["effect": "confirmed"]
        }
        let listAll = (tool == "get_desktop_state" && args["include_accessibility_tree"] as? Bool != false)
            || token?.hasPrefix("restore-") == true
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: !listAll)
        try authorize(args)
        if tool == "get_desktop_state" {
            let result = try await snapshot(args, content)
            try authorize(args)
            return result
        }
        defer { inspected = nil; observation = nil; choices.removeAll() }
        if let token {
            if tool == "click", let view = choices[token] {
                _ = try resolve(view, content, restoring: token.hasPrefix("restore-"))
                if token.hasPrefix("front-") || token.hasPrefix("restore-") {
                    try authorize(args, foreground: true)
                    guard case .window(let app, _) = view, let surface = window(view, content),
                          let target = Window(app, surface) else { throw Refusal("window_focus_changed") }
                    try target.reveal(surface) { try self.authorize(args, foreground: true) }
                    select(view)
                    return ["effect": "possible"]
                }
                guard token == view.token else { throw Refusal("window_focus_changed") }
                select(view)
                return ["effect": "confirmed"]
            }
            guard ["click", "set_value", "type_text", "scroll"].contains(tool), let inspected
                else { throw Refusal("stale_element") }
            return try await inspected.perform(tool, args) { try self.authorize(args, app: inspected.app) }
        }
        if tool == "click" || tool == "drag" || tool == "scroll" { return try pointer(tool, args, content) }
        try authorize(args, foreground: true)
        guard ["type_text", "hotkey", "press_key"].contains(tool),
              let keyboard, case .window(let app, _) = keyboard, let surface = window(keyboard, content),
              let target = Window(app, surface) else { throw Refusal("window_focus_changed") }
        return try await target.perform(tool, args) { try self.authorize(args, foreground: true) }
    }
}

@available(macOS 14, *)
@MainActor private final class Computer {
    private var owned: [pid_t: Window] = [:]
    private var desktop: Desktop?

    func close() {
        desktop?.live.stop()
        desktop = nil
        for entry in owned.values where !entry.app.isTerminated { entry.app.terminate() }
        owned.removeAll()
    }

    func run(_ tool: String, _ args: Object) async throws -> Object {
        if tool == "request_permissions" && sessionAvailable() {
            if !AXIsProcessTrusted() {
                _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
            } else if !CGPreflightScreenCaptureAccess() {
                _ = CGRequestScreenCaptureAccess()
            }
        }
        if tool == "check_permissions" || tool == "request_permissions" {
            return ["accessibility": AXIsProcessTrusted(), "screen_recording": CGPreflightScreenCaptureAccess(),
                    "session_available": sessionAvailable()]
        }
        if tool == "detach_desktop" {
            guard let desktop, args["desktop_id"] as? String == desktop.id else { throw Refusal("unknown_desktop") }
            desktop.live.stop()
            self.desktop = nil
            return [:]
        }
        if tool == "kill_app" {
            guard let pid = args["pid"] as? Int32, let window = owned[pid] else { throw Refusal("unknown_application") }
            let app = window.app
            if !app.isTerminated {
                guard app.terminate() else { throw Refusal("application_close_refused") }
                for _ in 0..<20 where !app.isTerminated { try await Task.sleep(nanoseconds: 50_000_000) }
            }
            guard app.isTerminated else { throw Refusal("application_still_open") }
            owned.removeValue(forKey:pid)
            return [:]
        }
        if tool != "attach_desktop", let id = args["desktop_id"] as? String {
            guard let desktop, id == desktop.id else { throw Refusal("unknown_desktop") }
            return try await desktop.perform(tool, args)
        }
        guard sessionAvailable() else { throw Refusal("session_locked") }
        guard permitted() else { throw Refusal("permission_required") }
        if tool == "list_apps" {
            return ["apps":applications().map { ["bundle_id":$0.id,"name":$0.name] }]
        }
        if tool == "attach_desktop" {
            guard let id = args["desktop_id"] as? String, !id.isEmpty,
                  let controller = CommandLine.arguments.dropFirst().first.flatMap(Int32.init), controller > 0,
                  NSRunningApplication(processIdentifier: controller) != nil else { throw Refusal("unknown_controller") }
            guard desktop == nil, owned.isEmpty else { throw Refusal("computer_busy") }
            desktop = Desktop(id, controller)
            return [:]
        }
        if tool == "launch_app" {
            owned = owned.filter { !$0.value.app.isTerminated }
            guard desktop == nil, owned.isEmpty else { throw Refusal("computer_busy") }
            guard let target = applications().first(where: {
                $0.id == args["bundle_id"] as? String || $0.name == args["name"] as? String
            }) else { throw Refusal("application_not_found") }
            let existing = Set(NSWorkspace.shared.runningApplications.map(\.processIdentifier))
            let config = NSWorkspace.OpenConfiguration()
            config.createsNewApplicationInstance = true
            config.activates = false
            config.promptsUserIfNeeded = false
            let app = try await NSWorkspace.shared.openApplication(at: target.url, configuration: config)
            guard !existing.contains(app.processIdentifier), app.bundleIdentifier == target.id,
                  app.bundleURL?.resolvingSymlinksInPath().path == target.url.resolvingSymlinksInPath().path
                else { throw Refusal("isolated_launch_required") }
            do {
                let deadline = ProcessInfo.processInfo.systemUptime + 8
                while ProcessInfo.processInfo.systemUptime < deadline {
                    guard permitted() else { throw Refusal("permission_required") }
                    let surfaces = try await Window.windows(of: app)
                    if app.isFinishedLaunching, surfaces.count == 1, let surface = surfaces.first,
                       let window = Window(app, surface) {
                        owned[app.processIdentifier] = window
                        return ["pid":app.processIdentifier, "windows":[["window_id":window.id]]]
                    }
                    try await Task.sleep(nanoseconds: 100_000_000)
                }
                throw Refusal("isolated_application_window_unavailable")
            } catch {
                app.terminate()
                throw error
            }
        }
        let target = args["target"] as? Object ?? args
        guard let pid = target["pid"] as? Int32, let id = target["window_id"] as? UInt32,
              let window = owned[pid], id == window.id else { throw Refusal("unowned_window") }
        return try await window.perform(tool, args)
    }
}

private func reply(_ object: Object) {
    guard var data = try? JSONSerialization.data(withJSONObject: object) else { exit(1) }
    data.append(10)
    FileHandle.standardOutput.write(data)
}

if #available(macOS 14, *) {
    let application = NSApplication.shared
    application.setActivationPolicy(.prohibited)
    Task { @MainActor in
        let computer = Computer()
        while let line = await Task.detached(operation: { readLine() }).value {
            do {
                guard line.utf8.count <= 256_000,
                      let input = try JSONSerialization.jsonObject(with: Data(line.utf8)) as? Object,
                      let tool = input["tool"] as? String, let args = input["args"] as? Object
                    else { throw Refusal("invalid_request") }
                reply(try await computer.run(tool, args))
            } catch let error as Refusal { reply(["error":error.code]) }
            catch { reply(["error":"native_operation_failed"]) }
        }
        computer.close()
        exit(0)
    }
    application.run()
} else {
    reply(["error":"macos_14_required"])
}
