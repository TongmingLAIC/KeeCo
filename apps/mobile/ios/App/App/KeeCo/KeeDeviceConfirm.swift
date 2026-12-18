import UIKit

@MainActor enum KeeDecisionButtons {
  static func row(cancel: UIButton, accept: UIButton) -> UIStackView {
    cancel.configuration?.baseForegroundColor = .label
    cancel.configuration?.baseBackgroundColor = .secondarySystemFill
    accept.configuration?.baseForegroundColor = .white
    accept.configuration?.baseBackgroundColor = UIColor(red: 0.21, green: 0.34, blue: 0.93, alpha: 1)
    for button in [cancel, accept] {
      button.configuration?.cornerStyle = .large
      button.configuration?.titleLineBreakMode = .byWordWrapping
      button.heightAnchor.constraint(greaterThanOrEqualToConstant: 48).isActive = true
    }
    let row = UIStackView(arrangedSubviews: [cancel, accept])
    row.spacing = 12
    row.semanticContentAttribute = .forceLeftToRight
    accept.setContentHuggingPriority(.defaultLow, for: .horizontal)
    let preferred = cancel.widthAnchor.constraint(equalTo: row.widthAnchor, multiplier: 0.33)
    preferred.priority = UILayoutPriority(749)
    preferred.isActive = true
    return row
  }
}

struct KeeDeviceReview {
  let summary: String
  let symbol: String
  let action: String
  let fields: [(label: String, value: String)]
  let hint: String?

  init(_ summary: String, symbol: String, action: String,
    fields: [(String, String?)] = [], hint: String? = nil) {
    self.summary = summary
    self.symbol = symbol
    self.action = action
    self.fields = fields.compactMap { name, value in
      guard let value, !value.isEmpty else { return nil }
      return (name, value)
    }
    self.hint = hint
  }

  static func query(_ summary: String, symbol: String, fields: [(String, String?)]) -> Self {
    Self(summary, symbol: symbol, action: "允许本次查询", fields: fields,
      hint: "仅限本次任务，可在以上范围内继续读取。")
  }

  var message: String {
    ([summary] + fields.map { $0.label + "  " + $0.value } + [hint].compactMap { $0 }).joined(separator: "\n")
  }
}

final class KeeDeviceConfirm: UIViewController {
  private let review: KeeDeviceReview
  var message: String { review.message }
  let cancel = UIButton(configuration: .gray())
  let accept = UIButton(configuration: .filled())
  private var decision: ((Bool) -> Void)?
  private let preview: UIImage?
  private let clock: KeeDeviceSystem.ClockReview?

  init(_ title: String, _ review: KeeDeviceReview, preview: UIImage? = nil,
    clock: KeeDeviceSystem.ClockReview? = nil, decision: @escaping (Bool) -> Void) {
    self.review = review
    self.decision = decision
    self.preview = preview
    self.clock = clock
    super.init(nibName: nil, bundle: nil)
    self.title = title
    modalPresentationStyle = .overFullScreen
    modalTransitionStyle = .crossDissolve
    cancel.configuration?.title = "取消"
    accept.configuration?.title = review.action
    cancel.addAction(UIAction { [weak self] _ in self?.settle(false) }, for: .touchUpInside)
    accept.addAction(UIAction { [weak self] _ in self?.settle(true) }, for: .touchUpInside)
  }
  required init?(coder: NSCoder) { nil }

  private func label(_ text: String, _ style: UIFont.TextStyle, color: UIColor = .label) -> UILabel {
    let label = UILabel()
    label.text = text
    label.font = .preferredFont(forTextStyle: style)
    label.textColor = color
    label.adjustsFontForContentSizeCategory = true
    label.numberOfLines = 0
    return label
  }

  private func row(_ symbol: String, _ label: UILabel) -> UIStackView {
    let image = UIImageView(image: UIImage(systemName: symbol))
    image.preferredSymbolConfiguration = UIImage.SymbolConfiguration(font: label.font)
    image.tintColor = .systemBlue
    image.isAccessibilityElement = false
    image.setContentHuggingPriority(.required, for: .horizontal)
    let row = UIStackView(arrangedSubviews: [image, label])
    row.alignment = .center
    row.spacing = 8
    return row
  }

  private func panel(_ items: [UIView], spacing: CGFloat = 12) -> UIStackView {
    let panel = UIStackView(arrangedSubviews: items)
    panel.axis = .vertical
    panel.spacing = spacing
    panel.isLayoutMarginsRelativeArrangement = true
    panel.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 12, leading: 16, bottom: 16, trailing: 16)
    panel.layer.cornerRadius = 16
    panel.layer.cornerCurve = .continuous
    panel.backgroundColor = .secondarySystemBackground
    return panel
  }

  private func detail(_ name: String, _ text: String) -> UIStackView {
    let key = label(name, .subheadline, color: .secondaryLabel)
    key.setContentHuggingPriority(.required, for: .horizontal)
    key.setContentCompressionResistancePriority(.required, for: .horizontal)
    let detail = UIStackView(arrangedSubviews: [key, label(text, .body)])
    if traitCollection.preferredContentSizeCategory.isAccessibilityCategory {
      detail.axis = .vertical
      detail.spacing = 4
    } else {
      detail.alignment = .firstBaseline
      detail.spacing = 12
    }
    return detail
  }

  private func clockSummary(_ review: KeeDeviceSystem.ClockReview) -> UIView {
    let digits = label(review.value, .largeTitle)
    digits.font = UIFontMetrics(forTextStyle: .largeTitle).scaledFont(
      for: .monospacedDigitSystemFont(ofSize: 50, weight: .semibold), maximumPointSize: 68)
    digits.numberOfLines = 1
    digits.adjustsFontSizeToFitWidth = true
    digits.minimumScaleFactor = 0.5
    digits.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    let detail = label(review.detail, .subheadline, color: .secondaryLabel)
    if review.isTimer {
      digits.accessibilityLabel = "倒计时 " + review.detail
      detail.isAccessibilityElement = false
    }
    let summary = panel([digits, detail, self.detail("标签", review.label)], spacing: 4)
    summary.setCustomSpacing(14, after: detail)
    return summary
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = UIColor.black.withAlphaComponent(0.36)
    view.accessibilityViewIsModal = true
    let heading = label(title ?? "", .title2)
    heading.font = UIFontMetrics(forTextStyle: .title2).scaledFont(for: .systemFont(ofSize: 20, weight: .semibold))
    heading.accessibilityTraits = .header
    let content = UIStackView()
    content.axis = .vertical
    content.spacing = 12
    content.addArrangedSubview(row(review.symbol, heading))
    if let clock {
      content.addArrangedSubview(clockSummary(clock))
      let shortcut = row("arrow.up.right.square", label(clock.shortcutName, .headline))
      content.addArrangedSubview(shortcut)
      content.setCustomSpacing(6, after: shortcut)
      content.addArrangedSubview(label(clock.instructions, .subheadline, color: .secondaryLabel))
    } else {
      // Keep user-supplied content separate from trusted labels and consent terms.
      let fields = review.fields.map { detail($0.label, $0.value) }
      let main = label(review.summary, fields.isEmpty ? .body : .headline)
      content.addArrangedSubview(panel([main] + fields))
      if let hint = review.hint {
        content.addArrangedSubview(label(hint, .subheadline, color: .secondaryLabel))
      }
    }
    if let preview {
      let image = UIImageView(image: preview)
      image.contentMode = .scaleAspectFit
      image.heightAnchor.constraint(equalToConstant: 180).isActive = true
      content.addArrangedSubview(image)
    }
    let scroll = UIScrollView()
    scroll.addSubview(content)
    content.translatesAutoresizingMaskIntoConstraints = false
    let buttons = KeeDecisionButtons.row(cancel: cancel, accept: accept)
    let card = UIStackView(arrangedSubviews: [scroll, buttons])
    card.axis = .vertical
    card.spacing = 20
    card.isLayoutMarginsRelativeArrangement = true
    card.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 22, leading: 20, bottom: 20, trailing: 20)
    card.backgroundColor = .systemBackground
    card.layer.cornerRadius = 24
    card.layer.cornerCurve = .continuous
    card.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(card)
    let safe = view.safeAreaLayoutGuide, guide = scroll.contentLayoutGuide
    let fit = scroll.heightAnchor.constraint(equalTo: content.heightAnchor)
    fit.priority = UILayoutPriority(749)
    let width = card.widthAnchor.constraint(equalToConstant: 400)
    width.priority = .defaultHigh
    NSLayoutConstraint.activate([
      card.centerXAnchor.constraint(equalTo: safe.centerXAnchor), card.centerYAnchor.constraint(equalTo: safe.centerYAnchor),
      card.widthAnchor.constraint(lessThanOrEqualTo: safe.widthAnchor, constant: -36),
      card.heightAnchor.constraint(lessThanOrEqualTo: safe.heightAnchor, constant: -24), width, fit,
      content.topAnchor.constraint(equalTo: guide.topAnchor), content.bottomAnchor.constraint(equalTo: guide.bottomAnchor),
      content.leadingAnchor.constraint(equalTo: guide.leadingAnchor), content.trailingAnchor.constraint(equalTo: guide.trailingAnchor),
      content.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor)
    ])
  }

  override func accessibilityPerformEscape() -> Bool { settle(false); return true }

  private func settle(_ allowed: Bool) {
    guard let decision else { return }
    self.decision = nil
    dismiss(animated: true) { decision(allowed) }
  }
}
