import UIKit

final class ShareViewController: UIViewController {
  private let label = UILabel()
  private var transfer: Task<Void, Never>?

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    label.numberOfLines = 0; label.textAlignment = .center
    label.font = .preferredFont(forTextStyle: .headline); label.adjustsFontForContentSizeCategory = true
    label.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(label)
    NSLayoutConstraint.activate([
      label.centerYAnchor.constraint(equalTo: view.centerYAnchor),
      label.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
      label.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor)
    ])
    guard let inbox = KeeShareInbox.shared, let items = extensionContext?.inputItems as? [NSExtensionItem] else {
      finish("此版本无法接收系统分享")
      return
    }
    label.text = "正在接收…"
    transfer = Task { [weak self] in
      do {
        try await Self.receive(items, inbox: inbox)
        self?.finish("已交给 KeeCo，请在 10 分钟内打开", success: true)
      } catch is KeeShareInbox.Stopped {
        self?.finish("请先在 KeeCo 中启用系统分享插件")
      } catch KeeIncomingFiles.Failure.occupied {
        self?.finish("请先打开 KeeCo 接收上一份分享，再重试")
      } catch KeeIncomingFiles.Failure.limit {
        self?.finish("最多 8 个文件，合计不超过 16 MiB，附言最多 8000 字")
      } catch KeeIncomingFiles.Failure.expired {
        self?.finish("账号已变更，请重新分享")
      } catch {
        self?.finish("未能读取完整内容，请重新分享")
      }
    }
  }

  private nonisolated static func receive(_ items: [NSExtensionItem], inbox: KeeShareInbox) async throws {
    let generation = try inbox.begin()
    let batch = try await KeeIncomingReader.share(items)
    try Task.checkCancellation()
    try inbox.put(batch, generation: generation)
  }

  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    transfer?.cancel()
    transfer = nil
  }

  private func finish(_ message: String, success: Bool = false) {
    guard !Task.isCancelled else { return }
    label.text = message
    DispatchQueue.main.asyncAfter(deadline: .now() + (success ? 1.5 : 3)) { [weak self] in
      if success { self?.extensionContext?.completeRequest(returningItems: nil) }
      else { self?.extensionContext?.cancelRequest(withError: CocoaError(.fileReadUnknown)) }
    }
  }
}
