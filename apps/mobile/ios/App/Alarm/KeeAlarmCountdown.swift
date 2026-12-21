import ActivityKit
import AlarmKit
import AppIntents
import SwiftUI
import WidgetKit

@main
struct KeeAlarmWidgets: WidgetBundle {
  var body: some Widget {
    KeeCoLauncher()
    KeeCoControl()
    KeePhotoControl()
    KeePhotosControl()
    KeeFileControl()
    KeeFileExportActivity()
    if #available(iOSApplicationExtension 26.0, *) { KeeAlarmCountdown() }
  }
}

private struct KeeFileExportActivity: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: KeeExportAttributes.self) { context in
      HStack(spacing: 14) {
        Image(systemName: "folder.badge.plus").font(.title).foregroundStyle(.blue)
        VStack(alignment: .leading, spacing: 4) {
          Text("正在导出文件").font(.headline)
          Text("已导出 \(context.state.exported) 份，共 \(context.attributes.total) 份").font(.subheadline)
        }
        Spacer()
      }.padding()
    } dynamicIsland: { context in
      DynamicIsland {
        DynamicIslandExpandedRegion(.leading) { Image(systemName: "folder.badge.plus").foregroundStyle(.blue) }
        DynamicIslandExpandedRegion(.center) { Text("正在导出文件") }
        DynamicIslandExpandedRegion(.bottom) {
          Text("已导出 \(context.state.exported) 份，共 \(context.attributes.total) 份")
        }
      } compactLeading: { Image(systemName: "folder.badge.plus") }
        compactTrailing: { Text("\(context.state.exported)/\(context.attributes.total)").monospacedDigit() }
        minimal: { Image(systemName: "folder.badge.plus") }
    }
  }
}

// A control may be restored without its original parameter values. Each button
// shares a fixed, parameterless foreground intent with the app and widget.
private func launcher(_ kind: String, _ intent: some AppIntent, _ title: LocalizedStringResource,
  _ icon: String) -> some ControlWidgetConfiguration {
  StaticControlConfiguration(kind: kind) {
    ControlWidgetButton(action: intent) {
      Label { Text(title) } icon: { Image(systemName: icon) }
    }
  }
  .displayName(title)
  .description(intent is OpenKeeCoIntent ? "解锁后打开 KeeCo。" : "解锁后添加到 KeeCo 新会话草稿，不会发送。")
}

struct KeeCoControl: ControlWidget {
  var body: some ControlWidgetConfiguration {
    launcher("KeeCo.Open", OpenKeeCoIntent(), "打开 KeeCo", "bubble.left.and.bubble.right")
  }
}

struct KeePhotoControl: ControlWidget {
  var body: some ControlWidgetConfiguration {
    launcher("KeeCo.DraftPhoto", KeeDraftPhotoIntent(), "拍照", "camera")
  }
}

struct KeePhotosControl: ControlWidget {
  var body: some ControlWidgetConfiguration {
    launcher("KeeCo.DraftPhotos", KeeDraftPhotosIntent(), "选照片或视频", "photo.on.rectangle")
  }
}

struct KeeFileControl: ControlWidget {
  var body: some ControlWidgetConfiguration {
    launcher("KeeCo.DraftFile", KeeDraftFileIntent(), "选文件", "folder")
  }
}

struct KeeLauncherView: View {
  @Environment(\.widgetFamily) private var family

  var body: some View {
    if family == .accessoryRectangular {
      Label("打开 KeeCo", systemImage: "bubble.left.and.bubble.right").font(.headline)
    } else {
      VStack(spacing: 8) {
        HStack(spacing: 8) {
          item("KeeCo", icon: "bubble.left.and.bubble.right", intent: OpenKeeCoIntent())
          item("拍照", icon: "camera", intent: KeeDraftPhotoIntent())
        }
        HStack(spacing: 8) {
          item(family == .systemSmall ? "选照片" : "选照片或视频", icon: "photo.on.rectangle", intent: KeeDraftPhotosIntent())
            .accessibilityLabel("选照片或视频")
          item("选文件", icon: "folder", intent: KeeDraftFileIntent())
        }
      }
      .buttonStyle(.plain)
      .foregroundStyle(.blue)
    }
  }

  private func item(_ title: LocalizedStringResource, icon: String, intent: some AppIntent) -> some View {
    Button(intent: intent) {
      VStack(spacing: 4) {
        Image(systemName: icon).font(.title3.weight(.medium)).widgetAccentable()
        Text(title).font(.caption.weight(.semibold)).lineLimit(1).minimumScaleFactor(0.75)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .background(.blue.opacity(0.09), in: RoundedRectangle(cornerRadius: 14))
      .contentShape(Rectangle())
    }
  }
}

struct KeeCoLauncher: Widget {
  struct Entry: TimelineEntry { let date: Date }
  struct Provider: TimelineProvider {
    func placeholder(in context: Context) -> Entry { Entry(date: .now) }
    func getSnapshot(in context: Context, completion: @escaping (Entry) -> Void) { completion(Entry(date: .now)) }
    func getTimeline(in context: Context, completion: @escaping (Timeline<Entry>) -> Void) {
      completion(Timeline(entries: [Entry(date: .now)], policy: .never))
    }
  }
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "KeeCo.Launcher", provider: Provider()) { _ in
      KeeLauncherView().containerBackground(.background, for: .widget)
    }
    .configurationDisplayName("打开 KeeCo")
    .description("打开 KeeCo，或拍照、选照片和视频、选文件加入新会话草稿。不会自动发送。")
    .supportedFamilies([.systemSmall, .systemMedium, .accessoryRectangular])
  }
}

/// The countdown the system shows on the Lock Screen and in the Dynamic Island while a timer KeeCo
/// started is running. The system expects an app that starts countdowns to supply it; without it a
/// timer can be dismissed before it rings.
@available(iOSApplicationExtension 26.0, *)
struct KeeAlarmCountdown: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: AlarmAttributes<KeeAlarmNote>.self) { context in
      HStack {
        Text(context.attributes.presentation.countdown?.title ?? context.attributes.presentation.alert.title).font(.headline).lineLimit(2).privacySensitive()
        Spacer()
        remaining(context.state).font(.title.monospacedDigit())
      }.padding()
    } dynamicIsland: { context in
      DynamicIsland {
        DynamicIslandExpandedRegion(.leading) { Image(systemName: "timer").foregroundStyle(context.attributes.tintColor) }
        DynamicIslandExpandedRegion(.center) { Text(context.attributes.presentation.countdown?.title ?? context.attributes.presentation.alert.title).lineLimit(1).privacySensitive() }
        DynamicIslandExpandedRegion(.trailing) { remaining(context.state).monospacedDigit() }
      } compactLeading: {
        Image(systemName: "timer").foregroundStyle(context.attributes.tintColor)
      } compactTrailing: {
        remaining(context.state).monospacedDigit().frame(maxWidth: 56)
      } minimal: {
        Image(systemName: "timer").foregroundStyle(context.attributes.tintColor)
      }
    }
  }

  private func remaining(_ state: AlarmPresentationState) -> Text {
    switch state.mode {
    case .countdown(let countdown): return Text(timerInterval: Date.now...max(Date.now, countdown.fireDate), countsDown: true)
    case .paused(let paused): return Text(Duration.seconds(paused.totalCountdownDuration - paused.previouslyElapsedDuration), format: .time(pattern: .hourMinuteSecond))
    default: return Text(Image(systemName: "bell.fill"))
    }
  }
}
