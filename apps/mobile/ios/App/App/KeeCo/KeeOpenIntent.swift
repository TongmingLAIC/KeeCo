import AppIntents

enum KeeLauncherTarget: String {
  case draftPhoto, draftPhotos, draftFile

  @MainActor func open() throws {
    // WidgetKit instantiates the intent in both targets. Only its foreground app
    // execution can reach the signed local page. Never relay a URL via the extension.
    #if KEECO_WIDGET_EXTENSION
    throw CocoaError(.featureUnsupported)
    #else
    KeeSystemNavigation.shared.openDraft(self)
    #endif
  }
}

@available(iOS 16.0, *)
struct OpenKeeCoIntent: AppIntent {
  static var title: LocalizedStringResource = "打开 KeeCo"
  static var openAppWhenRun: Bool { true }
  @available(iOS 26.0, *) static var supportedModes: IntentModes { .foreground(.immediate) }
  static var authenticationPolicy: IntentAuthenticationPolicy { .requiresAuthentication }
  func perform() async throws -> some IntentResult { .result() }
}

@available(iOS 16.0, *)
struct KeeDraftPhotoIntent: AppIntent {
  static var title: LocalizedStringResource = "拍照添加到 KeeCo 草稿"
  static var description = IntentDescription("打开相机，拍摄后加入新会话草稿，不会发送。")
  static var openAppWhenRun: Bool { true }
  @available(iOS 26.0, *) static var supportedModes: IntentModes { .foreground(.immediate) }
  static var authenticationPolicy: IntentAuthenticationPolicy { .requiresLocalDeviceAuthentication }
  @MainActor func perform() async throws -> some IntentResult {
    try KeeLauncherTarget.draftPhoto.open()
    return .result()
  }
}

@available(iOS 16.0, *)
struct KeeDraftPhotosIntent: AppIntent {
  static var title: LocalizedStringResource = "选照片或视频添加到 KeeCo 草稿"
  static var description = IntentDescription("选择照片或视频并加入新会话草稿，不会发送。")
  static var openAppWhenRun: Bool { true }
  @available(iOS 26.0, *) static var supportedModes: IntentModes { .foreground(.immediate) }
  static var authenticationPolicy: IntentAuthenticationPolicy { .requiresLocalDeviceAuthentication }
  @MainActor func perform() async throws -> some IntentResult {
    try KeeLauncherTarget.draftPhotos.open()
    return .result()
  }
}

@available(iOS 16.0, *)
struct KeeDraftFileIntent: AppIntent {
  static var title: LocalizedStringResource = "选文件添加到 KeeCo 草稿"
  static var description = IntentDescription("选择文件并加入新会话草稿，不会发送。")
  static var openAppWhenRun: Bool { true }
  @available(iOS 26.0, *) static var supportedModes: IntentModes { .foreground(.immediate) }
  static var authenticationPolicy: IntentAuthenticationPolicy { .requiresLocalDeviceAuthentication }
  @MainActor func perform() async throws -> some IntentResult {
    try KeeLauncherTarget.draftFile.open()
    return .result()
  }
}
