import MediaPlayer
import UIKit

/// MediaPlayer confines the system player to the main thread. Library searches
/// can be slow and must finish before the final foreground and target checks.
final class KeeMusicPlayback {
  typealias Failure = KeeDeviceData.Failure

  /// The job lock serializes handoff with release. An interrupted readback
  /// cannot undo playback or certify the command's result.
  struct Handoff {
    private var sent = false

    mutating func submit(_ send: () -> Void) throws {
      guard !sent else { throw Failure.invalid }
      sent = true
      send()
    }

    func release(_ status: String) -> String {
      sent && status == "pending" ? "opened" : status
    }
  }

  enum Command: String {
    case play, pause, next, previous, queue

    func review(song: String, selected: Bool) -> KeeDeviceReview {
      let action: String, hint: String
      switch self {
      case .play:
        action = selected ? "播放所选歌曲" : "继续播放"
        hint = selected ? "将替换“音乐”当前播放队列。播放后会核对曲目和状态。" : "播放后会核对当前曲目和状态。"
      case .pause:
        action = "暂停播放"
        hint = "暂停后会核对当前曲目和状态。"
      case .next, .previous:
        action = self == .next ? "下一首" : "上一首"
        hint = "切换后会核对当前曲目。无法确认变化时，只记录已提交。"
      case .queue:
        action = "加入队列"
        hint = "添加到“音乐”播放队列末尾。系统无法核实入队结果，只记录已提交。"
      }
      return .init("", symbol: "music.note", action: action,
        fields: [(selected ? "所选曲目" : "当前曲目", song), ("操作", action)], hint: hint, source: KeeDeviceReview.thisDevice)
    }
  }
  enum State: String {
    case playing, paused, stopped, other, unknown

    init(_ value: MPMusicPlaybackState) {
      switch value {
      case .playing: self = .playing
      case .paused: self = .paused
      case .stopped: self = .stopped
      case .interrupted, .seekingForward, .seekingBackward: self = .other
      @unknown default: self = .unknown
      }
    }
  }

  struct Song: Equatable {
    let id: MPMediaEntityPersistentID
    let name: String

    static func review(_ item: MPMediaItem) -> Song? {
      guard item.persistentID != 0 else { return nil }
      let id = String(item.persistentID)
      let title = KeeDeviceData.reviewName(item.title, id: id)
      var details = [title, KeeDeviceData.reviewName(item.artist, id: id), KeeDeviceData.reviewName(item.albumTitle, id: id)].compactMap { $0 }
      guard !details.isEmpty else { return nil }
      if title == nil {
        let seconds = item.playbackDuration
        guard seconds.isFinite, seconds >= 1, seconds <= 864000 else { return nil }
        details.append(String(format: "%d:%02d", Int(seconds) / 60, Int(seconds) % 60))
      }
      return Song(id: item.persistentID, name: details.joined(separator: " · "))
    }
  }

  struct Sample: Equatable {
    let state: State
    let id: MPMediaEntityPersistentID?

    @MainActor static func read(_ player: MPMusicPlayerController) -> Sample {
      // State and current item are separate getters. A track transition between
      // reads cannot prove which item was playing or paused.
      let before = player.nowPlayingItem?.persistentID
      let state = State(player.playbackState)
      let after = player.nowPlayingItem?.persistentID
      return Sample(state: state, id: before == after ? after : nil)
    }
  }

  let command: Command?
  private let id: MPMediaEntityPersistentID?
  private(set) var reviewed: Song?

  init(_ action: String, _ input: [String: Any]) throws {
    if action == "music.status" {
      guard input.isEmpty else { throw Failure.invalid }
      command = nil
      id = nil
      return
    }
    guard action == "music.control", let key = input["command"] as? String, let command = Command(rawValue: key),
      Set(input.keys).isSubset(of: ["command", "ref"]) else { throw Failure.invalid }
    self.command = command
    if let raw = input["ref"] {
      guard command == .play || command == .queue, let ref = raw as? String,
        let value = UInt64(ref), value > 0, String(value) == ref else { throw Failure.invalid }
      id = value
    } else {
      guard command != .queue else { throw Failure.invalid }
      id = nil
    }
  }

  @MainActor private func item() async -> MPMediaItem? {
    guard let id else { return MPMusicPlayerController.systemMusicPlayer.nowPlayingItem }
    return await withCheckedContinuation { continuation in
      DispatchQueue.global(qos: .userInitiated).async {
        let query = MPMediaQuery.songs()
        query.addFilterPredicate(MPMediaPropertyPredicate(value: NSNumber(value: id), forProperty: MPMediaItemPropertyPersistentID))
        let items = query.items
        continuation.resume(returning: items?.count == 1 && items?.first?.persistentID == id ? items?.first : nil)
      }
    }
  }

  @MainActor private static var refusal: String? {
    if Task.isCancelled || UIApplication.shared.applicationState != .active ||
      !UIApplication.shared.connectedScenes.contains(where: { $0.activationState == .foregroundActive }) { return "foreground_required" }
    return MPMediaLibrary.authorizationStatus() == .authorized ? nil : "permission_denied"
  }

  @MainActor func prepare() async -> String? {
    guard command != nil else { return nil }
    if let reason = Self.refusal { return reason }
    let selection = await item()
    if let reason = Self.refusal { return reason }
    reviewed = selection.flatMap(Song.review)
    return reviewed == nil ? "data_unavailable" : nil
  }

  @MainActor func perform(submit: (() -> Void) throws -> Void) async throws -> [String: Any] {
    if let reason = Self.refusal { throw Failure.refused(reason) }
    let player = MPMusicPlayerController.systemMusicPlayer
    guard let command else { return ["state": State(player.playbackState).rawValue] }
    let item = await item()
    if let reason = Self.refusal { throw Failure.refused(reason) }
    guard let item, let reviewed, reviewed == Song.review(item) else { throw Failure.refused("target_changed") }
    player.beginGeneratingPlaybackNotifications()
    defer { player.endGeneratingPlaybackNotifications() }
    let before = Sample.read(player)
    return try await Self.execute(command, target: reviewed.id, before: before, replaceQueue: id != nil && command == .play,
      refusal: { Self.refusal }, send: {
      if self.id == nil, player.nowPlayingItem?.persistentID != reviewed.id { throw Failure.refused("target_changed") }
      try submit {
        switch command {
        case .queue: player.append(MPMusicPlayerMediaItemQueueDescriptor(itemCollection: MPMediaItemCollection(items: [item])))
        case .next: player.skipToNextItem()
        case .previous: player.skipToPreviousItem()
        case .pause: player.pause()
        case .play:
          if self.id != nil { player.setQueue(with: MPMediaItemCollection(items: [item])) }
          player.play()
        }
      }
    }, observe: { Sample.read(player) })
  }

  /// The command is issued once. Only observations are repeated. Once the
  /// command has left the app, loss of evidence must not invite a retry.
  @MainActor static func execute(_ command: Command, target: MPMediaEntityPersistentID,
    before: Sample? = nil, replaceQueue: Bool = false,
    refusal: () -> String?, send: () throws -> Void, observe: () -> Sample,
    interval: UInt64 = 150_000_000, timeout: TimeInterval = 2) async throws -> [String: Any] {
    guard target != 0 else { throw Failure.invalid }
    if let reason = refusal() { throw Failure.refused(reason) }
    if command != .queue, !replaceQueue, let before, before.id != target { throw Failure.refused("target_changed") }
    try send()
    let deadline = ProcessInfo.processInfo.systemUptime + timeout
    var last: Sample?
    let skip = command == .next || command == .previous
    var changed: MPMediaEntityPersistentID?
    var selected = before?.id == target
    while !Task.isCancelled, refusal() == nil, ProcessInfo.processInfo.systemUptime < deadline {
      let sample = observe()
      guard !Task.isCancelled, refusal() == nil, ProcessInfo.processInfo.systemUptime < deadline else { break }
      let consistent = last == sample
      last = sample
      // append has no acknowledgement and the system queue isn't inspectable.
      if command == .queue { break }
      if let id = sample.id, id != 0 {
        // When replacing the queue, the old song may remain visible briefly.
        // A third track, or a return after a transition, makes attribution ambiguous.
        if skip, changed != nil, id == target { break }
        if !skip, id != target, selected || !replaceQueue || id != before?.id { break }
        if id == target { selected = true }
        if skip, id != target {
          if let changed, changed != id { break }
          changed = id
          if consistent { return ["outcome": "confirmed", "state": sample.state.rawValue, "trackChanged": true] }
        } else if consistent, id == target,
          (command == .play && sample.state == .playing) || (command == .pause && sample.state == .paused) {
          return ["outcome": "confirmed", "state": sample.state.rawValue]
        }
      }
      do { try await Task.sleep(nanoseconds: interval) } catch { break }
    }
    return ["outcome": "submitted", "state": last?.state.rawValue ?? "unknown"]
  }
}
