import ActivityKit

@available(iOS 18, *)
struct KeeExportAttributes: ActivityAttributes {
  struct ContentState: Codable, Hashable {
    let exported: Int
  }
  let total: Int
}

#if canImport(AlarmKit)
import AlarmKit

/// The system pairs a scheduled alarm with the countdown shown for it by this type's name, so the
/// app and the countdown extension compile this one declaration.
@available(iOS 26.0, *)
struct KeeAlarmNote: AlarmMetadata {}
#endif
