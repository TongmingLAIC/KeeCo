import ActivityKit
import AlarmKit
import SwiftUI
import WidgetKit

/// The countdown the system shows on the Lock Screen and in the Dynamic Island while a timer KeeCo
/// started is running. The system expects an app that starts countdowns to supply it; without it a
/// timer can be dismissed before it rings.
@main
struct KeeAlarmWidgets: WidgetBundle {
  var body: some Widget { KeeAlarmCountdown() }
}

struct KeeAlarmCountdown: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: AlarmAttributes<KeeAlarmNote>.self) { context in
      HStack {
        Text(context.attributes.presentation.countdown?.title ?? context.attributes.presentation.alert.title).font(.headline).lineLimit(2)
        Spacer()
        remaining(context.state).font(.title.monospacedDigit())
      }.padding()
    } dynamicIsland: { context in
      DynamicIsland {
        DynamicIslandExpandedRegion(.leading) { Image(systemName: "timer").foregroundStyle(context.attributes.tintColor) }
        DynamicIslandExpandedRegion(.center) { Text(context.attributes.presentation.countdown?.title ?? context.attributes.presentation.alert.title).lineLimit(1) }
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
