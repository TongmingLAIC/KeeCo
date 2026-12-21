import SwiftUI
import UniformTypeIdentifiers
import UserNotifications

extension CarrierRecord {
  struct Thread: Hashable {
    let line: Data
    let channel: CarrierChannel
    let peer: String
    let group: String?
    let isolated: UUID?
  }
  var thread: Thread {
    Thread(line: address.line, channel: address.channel, peer: address.peer, group: group,
      isolated: address.peer.isEmpty || address.peer == "未知发件人" ? id : nil)
  }
  var summary: String { text.isEmpty ? (parts.isEmpty ? "多媒体信息" : "附件") : text }
  var resultTitle: String {
    switch state {
    case .received: return ""
    case .pending: return "状态未知，请勿重复发送"
    case .submitted: return "已提交，送达未知"
    case .failed: return "提交未成功"
    case .delivered: return "已送达"
    case .displayed: return "已读"
    case .undelivered: return "未送达"
    }
  }
}

@available(iOS 26.1, *)
@MainActor final class CarrierInboxState: ObservableObject {
  enum Page: Equatable { case inbox, compose, conversation(CarrierRecord.Thread) }
  struct Route: Equatable {
    let line: CarrierLine
    let channel: CarrierChannel
    var title: String { line.label + "  ·  " + channel.rawValue }
  }
  struct Preview: Identifiable {
    let id = UUID()
    let image: UIImage?
    let text: String?
  }

  @Published var page: Page = .inbox
  @Published var messages = [CarrierRecord]()
  @Published var configured = false
  @Published var lines = [CarrierLine]()
  @Published var selected: Route?
  @Published var recipient = ""
  @Published var body = ""
  @Published var busy = false
  @Published var error: String?
  @Published var notice: UNAuthorizationStatus = .notDetermined
  @Published var preview: Preview?
  let access: KeeCarrierAccess
  weak var controller: UIViewController?
  private var receiver: KeeCarrierReceiver { access.receiver }
  private var current: Bool { access.isCurrent(controller) }

  init(access: KeeCarrierAccess) { self.access = access }

  var routes: [Route] {
    lines.flatMap { line in
      CarrierChannel.allCases.compactMap { line.services.contains($0) ? Route(line: line, channel: $0) : nil }
    }
  }
  var draft: CarrierDraft? {
    guard let selected, routes.contains(selected), !busy else { return nil }
    let number = recipient.replacingOccurrences(of: " ", with: "")
    let draft = CarrierDraft(line: selected.line, channel: selected.channel, number: number, text: body)
    return draft.valid ? draft : nil
  }

  func reload() async {
    configured = receiver.link.configured()
    lines = configured ? (try? receiver.link.lines()) ?? [] : []
    if let selected, !routes.contains(selected) { self.selected = nil }
    do {
      let snapshot = try await receiver.mailbox.snapshot()
      guard current else { return }
      messages = snapshot.messages
      if snapshot.unreadable { error = "部分信息暂时无法读取，原始文件已保留。" }
      if case .conversation(let thread) = page { try await markSeen(thread) }
    } catch { self.error = "读取本机信息失败，请检查存储空间后重试。" }
    notice = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
  }

  func allowNotices() async {
    guard current else { return }
    if notice == .notDetermined {
      _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
      notice = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    } else if let url = URL(string: UIApplication.openNotificationSettingsURLString) {
      await UIApplication.shared.open(url)
    }
  }

  func show(_ target: Page) {
    guard !busy else { return }
    body = ""
    recipient = ""
    selected = nil
    page = target
    switch target {
    case .inbox: break
    case .compose:
      if routes.count == 1 { selected = routes.first }
    case .conversation(let thread):
      guard thread.group == nil, KeeDeviceDialer.validNumber(thread.peer, minimum: 7) else { return }
      recipient = thread.peer
      selected = routes.first { $0.line.key == thread.line && $0.channel == thread.channel }
    }
  }

  func markSeen(_ thread: CarrierRecord.Thread) async throws {
    guard current, page == .conversation(thread) else { return }
    let viewed = messages.filter { $0.thread == thread && $0.received && $0.read != true }
    guard !viewed.isEmpty else { return }
    try await receiver.mailbox.markRead(viewed)
    for index in messages.indices where messages[index].thread == thread { messages[index].read = true }
  }

  func review() {
    guard let controller, let draft else { return }
    controller.view.endEditing(true)
    access.review(draft, controller: controller) { [weak self] in
      guard let self, self.draft == draft else { return }
      self.busy = true
      Task { await self.send(draft) }
    }
  }

  private func send(_ draft: CarrierDraft) async {
    defer { busy = false }
    do {
      try await receiver.mailbox.submit(draft, via: receiver.link) { [weak self] in
        self?.current == true
      }
      guard current else { return }
      body = ""
      recipient = draft.number
      page = .conversation(.init(line: draft.line.key, channel: draft.channel, peer: draft.number, group: nil, isolated: nil))
    } catch KeeCarrierMailbox.Failure.changedLine {
      error = "默认应用、线路或服务已改变。请核对线路，信息没有重发。"
    } catch {
      self.error = "未能确认发送结果，请查看本机记录后再决定是否重发。"
    }
    await reload()
  }

  func view(_ part: CarrierRecord.Attachment, in message: CarrierRecord) async {
    guard current, !busy else { return }
    busy = true
    defer { busy = false }
    do {
      let bytes = try await receiver.mailbox.content(for: message)
      guard current else { return }
      let data: Data
      if part.expires != nil {
        data = try await receiver.mailbox.download(part, message: message) {
          try await KeeCarrierService.attachment(part, message: message, archive: bytes)
        }
      } else {
        data = try await KeeCarrierService.attachment(part, message: message, archive: bytes)
      }
      guard current else { return }
      if let type = part.type.flatMap({ UTType($0) }), type.conforms(to: .plainText),
        let text = String(data: data, encoding: .utf8) {
        preview = Preview(image: nil, text: text)
      } else if let source = CGImageSourceCreateWithData(data as CFData, nil),
        let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
          kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
          kCGImageSourceThumbnailMaxPixelSize: 2048
        ] as CFDictionary) {
        preview = Preview(image: UIImage(cgImage: image), text: nil)
      } else { error = "暂不支持预览这种附件。" }
    } catch KeeCarrierMailbox.Failure.expired { error = "运营商提供的下载已过期。" }
    catch { self.error = "附件不可用，请核对原线路、网络和文件大小。" }
  }
}

@available(iOS 26.1, *)
struct KeeCarrierInbox: View {
  typealias Model = CarrierInboxState
  @ObservedObject var state: Model
  @Environment(\.colorScheme) private var scheme
  @State private var remotePart: (CarrierRecord.Attachment, CarrierRecord)?
  private var canvas: Color { scheme == .dark ? Color(.systemBackground) : Color(red: 0.965, green: 0.976, blue: 0.996) }
  private var card: Color { scheme == .dark ? Color(.secondarySystemBackground) : .white }
  private var secondary: Color { scheme == .dark ? Color(.lightGray) : Color(red: 0.337, green: 0.412, blue: 0.537) }
  private let blue = Color(red: 0.082, green: 0.286, blue: 0.929)
  private var tint: Color { scheme == .dark ? Color(.systemBlue) : blue }

  @MainActor static func controller(_ access: KeeCarrierAccess) -> UIViewController {
    controller(Model(access: access))
  }

  @MainActor static func controller(_ model: Model) -> UIViewController {
    let access = model.access
    let host = UIHostingController(rootView: Self(state: model))
    host.registerForTraitChanges([UITraitSceneCaptureState.self]) { (view: UIViewController, _: UITraitCollection) in
      if view.traitCollection.sceneCaptureState == .active { access.close() }
    }
    model.controller = host
    return host
  }

  private var heading: String {
    switch state.page {
    case .inbox: return "运营商信息"
    case .compose: return "新建信息"
    case .conversation(let key): return key.group == nil ? key.peer : "群组信息"
    }
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 2) {
        Button {
          if state.page == .inbox { state.access.close() } else { state.show(.inbox) }
        } label: { Image("CarrierBack").frame(width: 44, height: 44) }
          .accessibilityLabel("返回")
        Text(verbatim: heading).font(.title3.bold()).lineLimit(2).accessibilityAddTraits(.isHeader)
        Spacer()
        if state.page == .inbox && state.configured {
          Button { state.show(.compose) } label: { Image("CarrierCompose").frame(width: 44, height: 44) }
            .foregroundStyle(tint).accessibilityLabel("新建信息")
        }
      }.foregroundStyle(.primary).padding(.horizontal, 10).padding(.vertical, 9)
      switch state.page {
      case .inbox: inbox
      case .compose: compose
      case .conversation(let thread): conversation(thread)
      }
    }
    .background(canvas.ignoresSafeArea())
    .tint(tint)
    .privacySensitive()
    .task { await state.reload() }
    .onReceive(NotificationCenter.default.publisher(for: KeeCarrierMailbox.changed)) { _ in Task { await state.reload() } }
    .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in Task { await state.reload() } }
    .alert("运营商信息", isPresented: Binding(get: { state.error != nil }, set: { if !$0 { state.error = nil } })) {
      Button("好") { state.error = nil }
    } message: { Text(verbatim: state.error ?? "") }
    .confirmationDialog("已保存的附件会直接打开。首次下载使用原运营商线路，可能产生流量费用。", isPresented:
      Binding(get: { remotePart != nil }, set: { if !$0 { remotePart = nil } }), titleVisibility: .visible) {
        if let (part, message) = remotePart {
          Button("查看附件") { Task { await state.view(part, in: message) } }
        }
        Button("取消", role: .cancel) {}
      }
    .sheet(item: $state.preview) { preview in
      NavigationStack {
        Group {
          if let image = preview.image { Image(uiImage: image).resizable().scaledToFit() }
          if let text = preview.text { ScrollView { Text(verbatim: text).padding() } }
        }.toolbar { Button("完成") { state.preview = nil } }
      }
    }
  }

  private var threads: [CarrierRecord] {
    var seen = Set<CarrierRecord.Thread>()
    return state.messages.filter { seen.insert($0.thread).inserted }
  }

  private var inbox: some View {
    VStack {
      ScrollView {
        LazyVStack(spacing: 0) {
          ForEach(threads) { latest in
            Button { state.show(.conversation(latest.thread)) } label: { row(latest) }
              .buttonStyle(.plain)
          }
        }.background(card, in: RoundedRectangle(cornerRadius: 22))
        if state.messages.isEmpty { Text("暂无本机信息").padding(.top, 60).foregroundStyle(secondary) }
        Text("仅保留这台 iPhone 收到和发送的信息").font(.subheadline).foregroundStyle(secondary).padding(.top, 16)
        if !state.configured {
          Text("目前仅可查看本机历史。请在系统设置中选择默认运营商信息应用。")
            .font(.subheadline).foregroundStyle(secondary).padding()
        } else if state.notice == .notDetermined || state.notice == .denied {
          Button("启用新信息通知") { Task { await state.allowNotices() } }.padding()
        }
      }.padding(.top, 24).refreshable { await state.reload() }
      if state.configured {
        action("新建信息", disabled: false) { state.show(.compose) }
      }
    }.padding(.horizontal, 16)
  }

  private func row(_ latest: CarrierRecord) -> some View {
    let unread = state.messages.contains { $0.thread == latest.thread && $0.received && $0.read != true }
    return HStack(spacing: 16) {
      Image(unread ? "CarrierUnread" : "CarrierRead")
        .frame(width: 44, height: 44).foregroundStyle(unread ? tint : secondary)
        .background(unread ? tint.opacity(0.1) : canvas, in: Circle())
      VStack(alignment: .leading, spacing: 7) {
        HStack(alignment: .firstTextBaseline) {
          Text(verbatim: latest.group == nil ? latest.address.peer : "群组信息")
            .font(.body.weight(unread ? .bold : .medium)).lineLimit(1)
          Spacer()
          Text(shortDate(latest.time)).font(.caption).foregroundStyle(unread ? tint : secondary)
        }
        HStack {
          Text(verbatim: latest.summary).font(.subheadline).lineLimit(1).foregroundStyle(unread ? Color.primary : secondary)
          Spacer()
          if unread { Circle().fill(tint).frame(width: 9, height: 9).accessibilityLabel("未读") }
        }
      }.padding(.vertical, 15).frame(minHeight: 78)
        .overlay(alignment: .bottom) { if latest.id != threads.last?.id { Divider() } }
    }.padding(.horizontal, 16).contentShape(Rectangle())
  }

  private func shortDate(_ date: Date) -> String {
    if Calendar.current.isDateInToday(date) { return date.formatted(date: .omitted, time: .shortened) }
    if Calendar.current.isDateInYesterday(date) { return "昨天" }
    return date.formatted(date: .numeric, time: .omitted)
  }

  private func action(_ title: String, disabled: Bool, perform: @escaping () -> Void) -> some View {
    Button(action: perform) {
      Text(title).font(.headline).foregroundStyle(.white).frame(maxWidth: .infinity, minHeight: 50)
        .background(blue, in: RoundedRectangle(cornerRadius: 14))
    }.disabled(disabled).opacity(disabled ? 0.6 : 1).padding(.horizontal, 6).padding(.bottom, 18)
  }

  private var routePicker: some View {
    Menu {
      ForEach(Array(state.routes.enumerated()), id: \.offset) { _, route in
        Button(route.title) { state.selected = route }
      }
    } label: {
      Text(verbatim: state.selected?.title ?? "选择线路和服务").font(.body.weight(.medium)).multilineTextAlignment(.trailing)
    }
  }

  private var compose: some View {
    VStack {
      ScrollView {
        VStack(spacing: 0) {
          HStack {
            Text("收件人").foregroundStyle(secondary)
            TextField("电话号码", text: $state.recipient).multilineTextAlignment(.trailing)
              .keyboardType(.phonePad).textContentType(.telephoneNumber)
          }.frame(minHeight: 55)
          Divider()
          HStack { Text("发送线路").foregroundStyle(secondary); Spacer(); routePicker }.frame(minHeight: 55)
          Divider()
          TextField("输入信息", text: $state.body, axis: .vertical).lineLimit(7...)
            .autocorrectionDisabled().padding(.vertical, 18)
        }.padding(.horizontal, 18).background(card, in: RoundedRectangle(cornerRadius: 22))
          .disabled(state.busy)
        Text(state.routes.isEmpty ? "没有可用的运营商线路。请检查默认应用设置和 SIM 卡。"
          : state.body.utf16.count > 4000 ? "信息不能超过 4000 个字符。"
          : !state.recipient.isEmpty && !KeeDeviceDialer.validNumber(state.recipient.replacingOccurrences(of: " ", with: ""), minimum: 7)
          ? "请输入 7 到 15 位普通电话号码，可带前导加号。" : "发送可能产生运营商费用。")
          .font(.subheadline).foregroundStyle(secondary)
          .frame(maxWidth: .infinity, alignment: .leading).padding(.top, 16).padding(.horizontal, 6)
      }.padding(.top, 24).scrollDismissesKeyboard(.interactively)
      action("核对并发送", disabled: state.draft == nil) { state.review() }
    }.padding(.horizontal, 16)
  }

  private func conversation(_ thread: CarrierRecord.Thread) -> some View {
    let messages = state.messages.filter { $0.thread == thread }.reversed()
    return VStack(spacing: 10) {
      ScrollViewReader { proxy in
        ScrollView {
          LazyVStack(spacing: 24) {
            if let first = messages.first {
              let time = first.time.formatted(date: .omitted, time: .shortened)
              let date = Calendar.current.isDateInToday(first.time) ? "今天" : first.time.formatted(date: .numeric, time: .omitted)
              Text(verbatim: date + " " + time).font(.subheadline).foregroundStyle(secondary)
            }
            ForEach(messages) { item in bubble(item).id(item.id) }
          }.padding(.vertical, 24)
        }.onAppear { if let last = messages.last { proxy.scrollTo(last.id, anchor: .bottom) } }
          .onChange(of: messages.last?.id) { if let last = messages.last { proxy.scrollTo(last.id, anchor: .bottom) } }
          .scrollDismissesKeyboard(.interactively)
      }
      if let route = state.selected {
        Text(verbatim: route.title).font(.subheadline).foregroundStyle(secondary)
        HStack {
          TextField("输入信息", text: $state.body, axis: .vertical).lineLimit(1...5).autocorrectionDisabled()
          Button { state.review() } label: {
            Image("CarrierSend").foregroundStyle(.white).frame(width: 44, height: 44).background(blue, in: Circle())
          }.accessibilityLabel("核对并发送").disabled(state.draft == nil)
        }.padding(.leading, 20).padding(.trailing, 6).padding(.vertical, 6).background(card, in: RoundedRectangle(cornerRadius: 28))
          .disabled(state.busy)
      } else {
        Text("当前会话无法使用原线路直接回复。").font(.subheadline).foregroundStyle(secondary)
      }
    }.padding(.horizontal, 20).padding(.bottom, 14)
      .task { try? await state.markSeen(thread) }
  }

  private func bubble(_ item: CarrierRecord) -> some View {
    VStack(alignment: item.received ? .leading : .trailing, spacing: 6) {
      if item.group != nil { Text(verbatim: item.address.peer).font(.caption).foregroundStyle(secondary) }
      VStack(alignment: .leading) {
        if !item.text.isEmpty { Text(verbatim: item.text).fixedSize(horizontal: false, vertical: true) }
        ForEach(item.parts, id: \.index) { part in
          Button {
            if part.expires == nil { Task { await state.view(part, in: item) } }
            else { remotePart = (part, item) }
          } label: {
            Label(part.name.isEmpty ? "附件" : part.name, systemImage: "paperclip")
          }
        }
      }.padding(.vertical, 14).padding(.horizontal, 16)
        .foregroundStyle(item.received ? Color.primary : .white)
        .background(item.received ? card : blue, in: RoundedRectangle(cornerRadius: 20))
      HStack {
        Text(item.time, style: .time)
        if !item.received { Text(verbatim: "· " + item.resultTitle) }
      }.font(.caption).foregroundStyle(secondary)
    }.padding(item.received ? .trailing : .leading, 32)
      .frame(maxWidth: .infinity, alignment: item.received ? .leading : .trailing)
  }
}
