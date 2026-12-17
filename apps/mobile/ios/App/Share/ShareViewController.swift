import UIKit
import UniformTypeIdentifiers

/// Hands one shared text, link, file or image to KeeCo. Nothing is sent anywhere from here: the item
/// waits on this device until the person opens KeeCo and takes it.
final class ShareViewController: UIViewController {
  private let label = UILabel()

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
    let providers = (extensionContext?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
    func first(_ type: UTType) -> NSItemProvider? { providers.first { $0.hasItemConformingToTypeIdentifier(type.identifier) } }
    if let provider = first(.fileURL) ?? first(.image) { file(provider) }
    else if let provider = first(.url) {
      _ = provider.loadObject(ofClass: URL.self) { url, _ in self.finish((url?.absoluteString).map { (try? KeeShareInbox.put(text: $0)) != nil } ?? false) }
    } else if let provider = first(.plainText) {
      _ = provider.loadObject(ofClass: String.self) { text, _ in self.finish(text.map { !$0.isEmpty && (try? KeeShareInbox.put(text: $0)) != nil } ?? false) }
    } else if let provider = first(.data) { file(provider) }
    else { finish(false) }
  }

  private func file(_ provider: NSItemProvider) {
    // A file URL is itself a type the provider lists; the content is the type beside it.
    guard let type = provider.registeredTypeIdentifiers.compactMap({ UTType($0) }).first(where: { $0.conforms(to: .data) && !$0.conforms(to: .url) }) else { finish(false); return }
    provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
      // The representation is removed when this returns, so it is copied here.
      self.finish(url.map { (try? KeeShareInbox.put(file: $0, mediaType: type.preferredMIMEType ?? "application/octet-stream", name: $0.lastPathComponent)) != nil } ?? false)
    }
  }

  private func finish(_ handed: Bool) {
    DispatchQueue.main.async {
      self.label.text = handed ? "已交给 KeeCo，打开 KeeCo 继续" : "这项内容无法交给 KeeCo"
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
        if handed { self.extensionContext?.completeRequest(returningItems: nil) }
        else { self.extensionContext?.cancelRequest(withError: CocoaError(.fileReadUnknown)) }
      }
    }
  }
}
