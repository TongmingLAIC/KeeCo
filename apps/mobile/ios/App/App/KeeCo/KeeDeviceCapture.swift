import AVFoundation
import ReplayKit
import Speech
import UIKit
import UniformTypeIdentifiers

/// One foreground operation. All recordings live only in the temporary directory until the
/// trusted job takes its bytes or the person cancels. No Photos library grant is needed.
final class KeeDeviceCapture: NSObject, KeeDeviceExtension {
  static let actions = ["camera.capture", "audio.record", "screen.record", "speech.recognize", "speech.speak"]

  @MainActor static func availableActions() -> [String] {
    var result = ["speech.speak"]
    if UIImagePickerController.isSourceTypeAvailable(.camera),
      UIImagePickerController.availableMediaTypes(for: .camera)?.contains(UTType.image.identifier) == true { result.append("camera.capture") }
    if AVCaptureDevice.default(for: .audio) != nil { result += ["audio.record", "speech.recognize"] }
    #if !targetEnvironment(simulator)
    if RPScreenRecorder.shared().isAvailable { result.append("screen.record") }
    #endif
    return result
  }

  enum Command {
    case camera(video: Bool)
    case audio(Int)
    case screen(Int)
    case recognize(String?)
    case speak(String, String?)

    init?(_ action: String, _ input: [String: Any]) {
      switch action {
      case "camera.capture":
        guard Set(input.keys).isSubset(of: ["kind"]), let kind = (input["kind"] ?? "photo") as? String,
          ["photo", "video"].contains(kind) else { return nil }
        self = .camera(video: kind == "video")
      case "audio.record", "screen.record":
        guard Set(input.keys) == ["seconds"], let seconds = input["seconds"] as? Int, (1...60).contains(seconds),
          let value = input["seconds"] as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID() else { return nil }
        self = action == "audio.record" ? .audio(seconds) : .screen(seconds)
      case "speech.speak", "speech.recognize":
        var language: String?
        if let raw = input["language"] {
          guard let code = raw as? String, code.utf8.count <= 35,
            code.range(of: #"\A[a-zA-Z]{2,8}(-[a-zA-Z0-9]{1,8})*\z"#, options: .regularExpression) != nil else { return nil }
          language = code
        }
        if action == "speech.recognize" {
          guard Set(input.keys).isSubset(of: ["language"]) else { return nil }
          self = .recognize(language)
        } else {
          guard Set(input.keys).isSubset(of: ["language", "text"]), let text = input["text"] as? String,
            !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.utf16.count <= 4000 else { return nil }
          self = .speak(text, language)
        }
      default: return nil
      }
    }
  }

  /// Only a speech query may stop at a pause. Leading silence, a tap on the microphone
  /// and a delayed meter update are not evidence of a completed utterance.
  struct SpeechPause {
    private var last: TimeInterval?
    private var voiced = 0
    private var quietSince: TimeInterval?

    mutating func detected(at time: TimeInterval, power: Float) -> Bool {
      guard time.isFinite, time >= 0, power.isFinite, (-160...0).contains(power) else {
        self = Self()
        return false
      }
      if let last, time <= last || time - last > 0.5 { self = Self() }
      last = time
      if voiced < 3 {
        voiced = power >= -40 ? voiced + 1 : 0
        return false
      }
      guard power < -48 else { quietSince = nil; return false }
      guard let quietSince else { self.quietSince = time; return false }
      return time - quietSince >= 2.5
    }
  }

  private let request: KeeDeviceRequest
  private weak var controller: UIViewController?
  private var stopped = false
  private var active: Bool { !stopped && request.alive }
  private var recordingScreen = false
  private var timeout: DispatchWorkItem?
  private var meter: Timer?
  private var pause = SpeechPause()
  private var tempFile: URL?
  private var recorder: AVAudioRecorder?
  private var audioConfig: (AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)?
  private var recognizer: SFSpeechRecognizer?
  private var recognition: SFSpeechRecognitionTask?
  private var synthesizer: AVSpeechSynthesizer?
  private var afterPrompt: NSObjectProtocol?

  init(_ request: KeeDeviceRequest) { self.request = request }

  func start() {
    guard active else { return }
    guard let command = Command(request.action, request.input) else { request.finish("failed", "invalid_request"); return }
    NotificationCenter.default.addObserver(self, selector: #selector(background), name: UIApplication.didEnterBackgroundNotification, object: nil)
    NotificationCenter.default.addObserver(self, selector: #selector(background), name: UIScene.didEnterBackgroundNotification, object: nil)
    switch command {
    case .camera(let video):
      let review = KeeDeviceReview(video ? "拍摄一段最长 60 秒的有声视频。" : "拍摄一张照片。", symbol: video ? "video" : "camera",
        action: "打开相机", hint: "仅将你在相机中确认使用的内容作为本次请求的附件，最大 16 MB。")
      request.confirm(video ? "录制视频" : "拍摄照片", review) { [weak self] in
        self?.authorize(video ? [.video, .audio] : [.video]) { $0.camera(video) }
      }
    case .audio(let seconds):
      request.confirm("录制声音", .init("录制最多 \(seconds) 秒，可提前结束。", symbol: "mic", action: "开始录音",
        hint: "录音将作为本次请求的附件。切到后台将取消录音。")) { [weak self] in
        self?.authorize([.audio]) { $0.record(seconds) }
      }
    case .screen(let seconds):
      request.confirm("录制 KeeCo 屏幕", .init("录制 \(seconds) 秒的应用画面和应用声音。", symbol: "record.circle", action: "开始录屏",
        hint: "不会启用麦克风或相机。请避免打开敏感内容。切到后台将取消录制，录制结束后由你决定是否使用。")) { [weak self] in
        self?.recordScreen(seconds)
      }
    case .recognize(let language):
      request.confirm("语音转文字", .init("说话后安静约 3 秒可自动结束，最长 60 秒。也可提前结束。", symbol: "waveform", action: "开始录音",
        fields: [("识别语言", language ?? "系统默认")], hint: "只在本机识别，仅返回识别文字，最多 4,000 个字符。")) { [weak self] in
        self?.prepareRecognition(language)
      }
    case .speak(let text, let language):
      request.confirm("朗读文本", .init("手机会按当前音量朗读以下文字。", symbol: "speaker.wave.2", action: "开始朗读",
        fields: [("语言", language ?? "系统默认"), ("朗读内容", text)])) { [weak self] in self?.speak(text, language) }
    }
  }

  @objc private func background() { finish("cancelled") }

  func cancel() {
    guard !stopped else { return }
    stopped = true
    NotificationCenter.default.removeObserver(self)
    if let afterPrompt { NotificationCenter.default.removeObserver(afterPrompt); self.afterPrompt = nil }
    timeout?.cancel()
    meter?.invalidate()
    meter = nil
    controller?.dismiss(animated: true)
    recorder?.delegate = nil
    recorder?.stop()
    restoreAudio()
    recognition?.cancel()
    synthesizer?.stopSpeaking(at: .immediate)
    if recordingScreen { stopScreen(discard: true) }
    if let tempFile { try? FileManager.default.removeItem(at: tempFile) }
  }

  private func finish(_ status: String, _ code: String? = nil) {
    guard active else { return }
    cancel()
    request.finish(status, code)
  }

  private func after(_ seconds: TimeInterval, _ run: @escaping (KeeDeviceCapture) -> Void) {
    timeout?.cancel()
    let work = DispatchWorkItem { [weak self] in
      guard let self, self.active else { return }
      run(self)
    }
    timeout = work
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: work)
  }

  /// During a system permission sheet iOS temporarily marks the application inactive.
  /// Continue only after it becomes active again, never after a background transition.
  private func resume(_ block: @escaping (KeeDeviceCapture) -> Void) {
    guard active else { return }
    switch UIApplication.shared.applicationState {
    case .active: block(self)
    case .inactive:
      afterPrompt = NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification,
        object: nil, queue: .main) { [weak self] _ in
          guard let self, self.active else { return }
          if let observer = self.afterPrompt { NotificationCenter.default.removeObserver(observer); self.afterPrompt = nil }
          block(self)
        }
    default: finish("cancelled")
    }
  }

  private func authorize(_ types: [AVMediaType], _ allowed: @escaping (KeeDeviceCapture) -> Void) {
    guard active else { return }
    guard let type = types.first else { allowed(self); return }
    let rest = Array(types.dropFirst())
    switch AVCaptureDevice.authorizationStatus(for: type) {
    case .authorized: authorize(rest, allowed)
    case .notDetermined:
      AVCaptureDevice.requestAccess(for: type) { [weak self] granted in
        DispatchQueue.main.async {
          if granted { self?.resume { $0.authorize(rest, allowed) } }
          else { self?.finish("failed", "permission_denied") }
        }
      }
    default: finish("failed", "permission_denied")
    }
  }

  private func present(_ view: UIViewController) {
    guard active else { return }
    controller = view
    request.present(view)
    if !request.alive { cancel() }
  }

  private func file(_ data: Data, _ mime: String, _ name: String) {
    guard active else { return }
    guard UIApplication.shared.applicationState == .active else { finish("cancelled"); return }
    cancel()
    request.file(data, mime, name)
  }

  static func bytes(_ file: URL) throws -> Data {
    guard file.isFileURL, try file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else {
      throw KeeDeviceData.Failure.invalid
    }
    let handle = try FileHandle(forReadingFrom: file)
    defer { try? handle.close() }
    // URL resource values can cache the pre-recording size. Check the actual open file instead.
    let size = try handle.seekToEnd()
    guard size > 0, size <= 16 * 1024 * 1024 else { throw KeeDeviceData.Failure.invalid }
    try handle.seek(toOffset: 0)
    guard let bytes = try handle.read(upToCount: Int(size) + 1), bytes.count == size else { throw KeeDeviceData.Failure.invalid }
    return bytes
  }

  static func recorded(_ url: URL, track: AVMediaType, seconds: Int) async throws -> Data {
    // A recorder can leave a nonempty container with no playable track. Allow only
    // the small encoder / final-frame margin beyond the requested duration.
    let bytes = try self.bytes(url)
    let asset = AVURLAsset(url: url)
    let duration = try await asset.load(.duration).seconds
    guard duration.isFinite, duration > 0, duration <= Double(seconds) + 0.5,
      try await asset.load(.isPlayable), !(try await asset.loadTracks(withMediaType: track)).isEmpty else {
      throw KeeDeviceData.Failure.invalid
    }
    return bytes
  }

  private func temporary(_ suffix: String) -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).appendingPathExtension(suffix)
    tempFile = url
    return url
  }
}

extension KeeDeviceCapture: UIImagePickerControllerDelegate, UINavigationControllerDelegate {
  private func camera(_ video: Bool) {
    let type = video ? UTType.movie.identifier : UTType.image.identifier
    guard UIImagePickerController.isSourceTypeAvailable(.camera),
      UIImagePickerController.availableMediaTypes(for: .camera)?.contains(type) == true else {
      finish("failed", "device_unavailable"); return
    }
    let picker = UIImagePickerController()
    picker.delegate = self
    picker.sourceType = .camera
    picker.mediaTypes = [type]
    picker.cameraCaptureMode = video ? .video : .photo
    picker.modalPresentationStyle = .fullScreen
    if video { picker.videoMaximumDuration = 60; picker.videoQuality = .typeMedium }
    present(picker)
  }

  func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { finish("cancelled") }

  func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
    guard picker === controller, active else { return }
    if request.input["kind"] as? String == "video", let url = info[.mediaURL] as? URL, let data = try? Self.bytes(url) {
      if url.pathExtension.lowercased() == "mp4" { file(data, "video/mp4", "video.mp4") }
      else { file(data, "video/quicktime", "video.mov") }
    } else if request.input["kind"] as? String != "video", let image = info[.originalImage] as? UIImage,
      let jpeg = image.jpegData(compressionQuality: 0.86) {
      file(jpeg, "image/jpeg", "photo.jpg")
    } else { finish("failed", "media_unavailable_or_too_large") }
  }
}

extension KeeDeviceCapture: AVAudioRecorderDelegate {
  private func prepareRecognition(_ language: String?) {
    let microphone = AVCaptureDevice.authorizationStatus(for: .audio)
    guard microphone == .authorized || microphone == .notDetermined else { finish("failed", "permission_denied"); return }
    guard let recognizer = SFSpeechRecognizer(locale: language.map(Locale.init(identifier:)) ?? Locale.current),
      recognizer.supportsOnDeviceRecognition else { finish("failed", "device_unavailable"); return }
    self.recognizer = recognizer
    switch SFSpeechRecognizer.authorizationStatus() {
    case .authorized: authorize([.audio]) { $0.record(60) }
    case .notDetermined:
      SFSpeechRecognizer.requestAuthorization { [weak self] status in
        DispatchQueue.main.async {
          guard status == .authorized else { self?.finish("failed", "permission_denied"); return }
          self?.resume { owner in owner.authorize([.audio]) { $0.record(60) } }
        }
      }
    default: finish("failed", "permission_denied")
    }
  }

  private func restoreAudio() {
    guard let previous = audioConfig else { return }
    let audio = AVAudioSession.sharedInstance()
    try? audio.setActive(false, options: .notifyOthersOnDeactivation)
    try? audio.setCategory(previous.0, mode: previous.1, options: previous.2)
    audioConfig = nil
  }

  private func record(_ seconds: Int) {
    guard active else { return }
    guard UIApplication.shared.applicationState == .active else { finish("cancelled"); return }
    guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized,
      recognizer == nil || SFSpeechRecognizer.authorizationStatus() == .authorized else {
      finish("failed", "permission_denied"); return
    }
    let audio = AVAudioSession.sharedInstance()
    do {
      audioConfig = (audio.category, audio.mode, audio.categoryOptions)
      try audio.setCategory(.record, mode: .default)
      try audio.setActive(true)
      let recording = try AVAudioRecorder(url: temporary("m4a"), settings: [
        AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 44100, AVNumberOfChannelsKey: 1,
        AVEncoderBitRateKey: 96000
      ])
      self.recorder = recording
      recording.delegate = self
      recording.isMeteringEnabled = recognizer != nil
      NotificationCenter.default.addObserver(self, selector: #selector(audioInterrupted(_:)),
        name: AVAudioSession.interruptionNotification, object: audio)
      guard recording.record(forDuration: TimeInterval(seconds)) else { finish("failed", "device_unavailable"); return }
      // record(forDuration:) is the hardware deadline. A missing delegate callback
      // (for example after a route change) must not leave a capture pending.
      after(TimeInterval(seconds) + 3) { $0.finish("failed", "device_unavailable") }
      if recognizer != nil {
        let timer = Timer(timeInterval: 0.2, repeats: true) { [weak self] _ in
          guard let self, self.active, let recorder = self.recorder, recorder.isRecording else { return }
          recorder.updateMeters()
          if self.pause.detected(at: recorder.currentTime, power: recorder.averagePower(forChannel: 0)) { self.stopAudio() }
        }
        meter = timer
        RunLoop.main.add(timer, forMode: .common)
      }
      let message = recognizer == nil ? "\(seconds) 秒后自动结束。" : "说话后安静约 3 秒可自动结束，最长 60 秒。"
      let alert = UIAlertController(title: "正在录音", message: message, preferredStyle: .alert)
      alert.addAction(UIAlertAction(title: "取消", style: .cancel) { [weak self] _ in self?.finish("cancelled") })
      alert.addAction(UIAlertAction(title: recognizer == nil ? "结束录音" : "结束并识别", style: .default) { [weak self] _ in
        self?.stopAudio()
      })
      present(alert)
    } catch { finish("failed", "device_unavailable") }
  }

  @objc private func audioInterrupted(_ note: Notification) {
    guard recorder != nil, let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
      type == AVAudioSession.InterruptionType.began.rawValue else { return }
    finish("cancelled")
  }

  private func stopAudio() {
    guard active, let recorder, recorder.isRecording else { return }
    meter?.invalidate()
    meter = nil
    after(3) { $0.finish("failed", "device_unavailable") }
    recorder.stop()
  }

  func audioRecorderEncodeErrorDidOccur(_ recorder: AVAudioRecorder, error: Error?) {
    finish("failed", "device_unavailable")
  }

  func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
    guard active, recorder === self.recorder else { return }
    self.recorder = nil
    meter?.invalidate()
    meter = nil
    restoreAudio()
    guard flag, let url = tempFile, UIApplication.shared.applicationState == .active else { finish("cancelled"); return }
    let seconds = request.input["seconds"] as? Int ?? 60
    after(10) { $0.finish("failed", "media_unavailable_or_too_large") }
    Task { @MainActor [weak self] in
      let data = try? await Self.recorded(url, track: .audio, seconds: seconds)
      guard let self, self.active else { return }
      guard let data else { self.finish("failed", "media_unavailable_or_too_large"); return }
      guard UIApplication.shared.applicationState == .active else { self.finish("cancelled"); return }
      guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
        self.finish("failed", "permission_denied"); return
      }
      if let recognizer = self.recognizer { self.transcribe(url, recognizer) }
      else { self.file(data, "audio/mp4", "recording.m4a") }
    }
  }

  private func transcribe(_ url: URL, _ recognizer: SFSpeechRecognizer) {
    guard SFSpeechRecognizer.authorizationStatus() == .authorized else { finish("failed", "permission_denied"); return }
    guard recognizer.supportsOnDeviceRecognition else { finish("failed", "device_unavailable"); return }
    controller?.dismiss(animated: true)
    let query = SFSpeechURLRecognitionRequest(url: url)
    query.requiresOnDeviceRecognition = true
    query.shouldReportPartialResults = false
    after(60) { $0.finish("failed", "data_unavailable") }
    recognition = recognizer.recognitionTask(with: query) { [weak self] result, error in
      DispatchQueue.main.async {
        guard let self, self.active else { return }
        guard UIApplication.shared.applicationState == .active else { self.finish("cancelled"); return }
        guard SFSpeechRecognizer.authorizationStatus() == .authorized,
          AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
          self.finish("failed", "permission_denied"); return
        }
        if let result, result.isFinal, !result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          let text = KeeDeviceData.clip(result.bestTranscription.formattedString, 4000)
          self.cancel()
          self.request.complete(["text": text])
        } else if error != nil || result?.isFinal == true { self.finish("failed", "data_unavailable") }
      }
    }
  }
}

extension KeeDeviceCapture: AVSpeechSynthesizerDelegate {
  private func speak(_ text: String, _ language: String?) {
    let utterance = AVSpeechUtterance(string: text)
    if let language {
      guard let voice = AVSpeechSynthesisVoice(language: language) else { finish("failed", "device_unavailable"); return }
      utterance.voice = voice
    }
    let speaker = AVSpeechSynthesizer()
    synthesizer = speaker
    speaker.delegate = self
    speaker.speak(utterance)
    playbackControls(paused: false)
  }

  private func playbackControls(paused: Bool) {
    guard active else { return }
    let alert = UIAlertController(title: paused ? "朗读已暂停" : "正在朗读", message: nil, preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "停止朗读", style: .cancel) { [weak self] _ in self?.finish("cancelled") })
    alert.addAction(UIAlertAction(title: paused ? "继续" : "暂停", style: .default) { [weak self, weak alert] _ in
      guard let self, self.active, let speaker = self.synthesizer else { return }
      if paused { _ = speaker.continueSpeaking() } else { _ = speaker.pauseSpeaking(at: .immediate) }
      let update = { [weak self] in self?.playbackControls(paused: speaker.isPaused) }
      if let transition = alert?.transitionCoordinator {
        transition.animate(alongsideTransition: nil) { _ in update() }
      } else if alert?.presentingViewController != nil {
        alert?.dismiss(animated: true) { update() }
      } else { update() }
    })
    present(alert)
  }

  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) { finish("completed") }
  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) { finish("cancelled") }
}

extension KeeDeviceCapture: RPScreenRecorderDelegate {
  private func recordScreen(_ seconds: Int) {
    guard active, UIApplication.shared.applicationState == .active else { finish("cancelled"); return }
    let screen = RPScreenRecorder.shared()
    guard screen.isAvailable, !screen.isRecording else { finish("failed", "device_unavailable"); return }
    screen.isMicrophoneEnabled = false
    screen.isCameraEnabled = false
    screen.delegate = self
    // The OS may finish the consent sheet after the job was released. Keep the owner until
    // the completion arrives so a newly started recording can still be discarded.
    screen.startRecording { error in
      DispatchQueue.main.async {
        if let error {
          if screen.delegate === self { screen.delegate = nil }
          if (error as NSError).code == RPRecordingErrorCode.userDeclined.rawValue { self.finish("cancelled") }
          else { self.finish("failed", "device_unavailable") }
          return
        }
        self.recordingScreen = true
        guard self.active, UIApplication.shared.applicationState != .background else { self.stopScreen(discard: true); return }
        self.after(TimeInterval(seconds)) { $0.stopScreen(discard: false) }
      }
    }
  }

  private func stopScreen(discard: Bool) {
    guard recordingScreen else { return }
    recordingScreen = false
    let screen = RPScreenRecorder.shared()
    screen.delegate = nil
    let url = temporary("mp4")
    if !discard { after(20) { $0.finish("failed", "device_unavailable") } }
    screen.stopRecording(withOutput: url) { [weak self] error in
      Task { @MainActor [weak self] in
        defer { try? FileManager.default.removeItem(at: url) }
        guard !discard, let self, self.active, let seconds = self.request.input["seconds"] as? Int else { return }
        let data = error == nil ? try? await Self.recorded(url, track: .video, seconds: seconds) : nil
        guard self.active else { return }
        guard let data else { self.finish("failed", "media_unavailable_or_too_large"); return }
        self.timeout?.cancel()
        self.resume { owner in
          owner.request.confirm("使用这段录屏", .init("录屏包含刚才在 KeeCo 中显示的画面和应用声音。",
            symbol: "record.circle", action: "使用此录像", hint: "录像将作为本次请求的附件。取消后将丢弃录屏。")) { [weak owner] in
            owner?.file(data, "video/mp4", "screen.mp4")
          }
        }
      }
    }
  }

  func screenRecorder(_ screenRecorder: RPScreenRecorder, didStopRecordingWith previewViewController: RPPreviewViewController?, error: Error?) {
    DispatchQueue.main.async { [weak self] in
      guard let self, self.recordingScreen else { return }
      self.recordingScreen = false
      if screenRecorder.delegate === self { screenRecorder.delegate = nil }
      if error != nil { self.finish("failed", "device_unavailable") }
      else { self.finish("cancelled") }
    }
  }
}
