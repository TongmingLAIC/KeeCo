import UIKit
import EventKitUI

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
    let preferred = cancel.widthAnchor.constraint(equalTo: row.widthAnchor, multiplier: 0.29)
    preferred.priority = UILayoutPriority(999)
    preferred.isActive = true
    return row
  }
}

struct KeeDeviceReview {
  static var thisDevice: String { UIDevice.current.userInterfaceIdiom == .pad ? "这台 iPad" : "这台 iPhone" }
  let summary: String
  let symbol: String
  let action: String
  let fields: [(label: String, value: String)]
  let hint: String?
  let source: String?
  let changedFields: Set<String>

  init(_ summary: String, symbol: String, action: String,
    fields: [(String, String?)] = [], hint: String? = nil,
    source: String? = nil, changedFields: Set<String> = []) {
    self.summary = summary
    self.symbol = symbol
    self.action = action
    self.fields = fields.compactMap { name, value in
      guard let value, !value.isEmpty else { return nil }
      return (name, value)
    }
    self.hint = hint
    self.source = source
    self.changedFields = changedFields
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
  final class PrimaryButton: UIButton {
    let gradient = CAGradientLayer()
    override func layoutSubviews() {
      super.layoutSubviews()
      // A stack view can change the button frame after its controller's layout pass.
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      gradient.frame = bounds
      CATransaction.commit()
    }
  }
  static let secondaryText = UIColor { traits in
    if traits.accessibilityContrast == .high { return .label.resolvedColor(with: traits) }
    return traits.userInterfaceStyle == .dark
      ? UIColor(red: 197 / 255, green: 202 / 255, blue: 214 / 255, alpha: 1)
      : UIColor(red: 90 / 255, green: 97 / 255, blue: 110 / 255, alpha: 1)
  }
  private let review: KeeDeviceReview
  private weak var operation: KeeDeviceOperation?
  var plan: KeeCalendarPlan? { operation?.calendarPlan }
  var wifi: KeeWiFiEditor?
  let destination = UIButton(configuration: .plain())
  let repetition = UIButton(configuration: .plain())
  private var repeatRow: UIStackView?
  private var calendarHint: UILabel?
  var message: String {
    guard let plan else { return review.message }
    return review.message + "\n" + plan.label + "  " + plan.destination
      + (plan.allowsRepeat ? "\n重复  " + plan.frequency.rawValue : "") + "\n" + plan.hint
  }
  let cancel = UIButton(configuration: .filled())
  let accept = PrimaryButton(configuration: .filled())
  private var decision: ((Bool) -> Void)?
  private let preview: UIImage?
  private let content = UIStackView()
  private let scroll = UIScrollView()
  private lazy var buttons = KeeDecisionButtons.row(cancel: cancel, accept: accept)
  private var rows: [UIStackView] = []
  private var sheetHeight: CGFloat = 300

  init(_ title: String, _ review: KeeDeviceReview, preview: UIImage? = nil, operation: KeeDeviceOperation? = nil,
    decision: @escaping (Bool) -> Void) {
    self.review = review
    self.operation = operation
    self.decision = decision
    self.preview = preview
    super.init(nibName: nil, bundle: nil)
    self.title = title
    modalPresentationStyle = .pageSheet
    if let sheet = sheetPresentationController {
      sheet.prefersGrabberVisible = true
      sheet.preferredCornerRadius = 30
      sheet.prefersEdgeAttachedInCompactHeight = true
      sheet.prefersScrollingExpandsWhenScrolledToEdge = false
      if #available(iOS 16.0, *) {
        let fit = UISheetPresentationController.Detent.custom { [weak self] context in
          if self?.traitCollection.preferredContentSizeCategory.isAccessibilityCategory == true {
            return context.maximumDetentValue
          }
          return min(self?.sheetHeight ?? 300, context.maximumDetentValue)
        }
        if #available(iOS 26.1, *) { fit.backgroundEffect = UIBlurEffect(style: .systemThickMaterial) }
        sheet.detents = [fit]
      } else {
        sheet.detents = [.medium(), .large()]
      }
    }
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
    label.setContentCompressionResistancePriority(.required, for: .vertical)
    return label
  }

  private func heading() -> UIStackView {
    let image = UIImageView(image: UIImage(systemName: review.symbol))
    image.preferredSymbolConfiguration = .init(textStyle: .title2)
    image.tintColor = UIColor { $0.userInterfaceStyle == .dark
      ? UIColor(red: 0.50, green: 0.82, blue: 0.57, alpha: 1)
      : UIColor(red: 0.29, green: 0.55, blue: 0.35, alpha: 1)
    }
    image.isAccessibilityElement = false
    image.setContentHuggingPriority(.required, for: .horizontal)
    image.setContentCompressionResistancePriority(.required, for: .horizontal)
    let heading = label(title ?? "", .headline)
    heading.font = UIFontMetrics(forTextStyle: .headline).scaledFont(for: .systemFont(ofSize: 19, weight: .semibold))
    heading.accessibilityTraits = .header
    let title = UIStackView(arrangedSubviews: review.source == nil ? [image, heading] : [heading])
    title.alignment = .center
    title.spacing = 12
    let device = label(review.source ?? KeeDeviceReview.thisDevice,
      .subheadline, color: Self.secondaryText)
    device.setContentCompressionResistancePriority(.required, for: .horizontal)
    device.setContentHuggingPriority(.required, for: .horizontal)
    return row(title, device)
  }

  private func row(_ name: UIView, _ value: UIView) -> UIStackView {
    let row = UIStackView(arrangedSubviews: [name, value])
    rows.append(row)
    return row
  }

  private func adaptRows() {
    let large = traitCollection.preferredContentSizeCategory.isAccessibilityCategory
    buttons.axis = large ? .vertical : .horizontal
    for row in rows {
      row.axis = large ? .vertical : .horizontal
      row.alignment = large ? .fill : (plan == nil ? .firstBaseline : .center)
      row.spacing = large ? 4 : 12
      if review.source != nil, let value = row.arrangedSubviews.last as? UILabel {
        value.textAlignment = large ? .natural : .right
      }
    }
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    view.accessibilityViewIsModal = true
    content.axis = .vertical
    content.spacing = 12
    let header = heading()
    content.addArrangedSubview(header)
    content.setCustomSpacing(24, after: header)
    let main = label(review.summary, review.summary.count <= 30 ? .title2 : .headline)
    if review.summary.count <= 30 {
      main.font = UIFontMetrics(forTextStyle: .title2).scaledFont(for: .systemFont(ofSize: review.source == nil ? 28 : 24, weight: .bold))
    }
    if !review.summary.isEmpty { content.addArrangedSubview(main) }
    if let wifi {
      content.addArrangedSubview(wifi.form)
      wifi.attach(accept: accept)
      scroll.keyboardDismissMode = .interactive
    }
    if review.source != nil { content.spacing = 20 }
    if plan != nil {
      content.spacing = 0
      content.setCustomSpacing(12, after: main)
    }
    for field in review.fields {
      let name = label(field.label, .subheadline, color: Self.secondaryText)
      name.setContentHuggingPriority(.required, for: .horizontal)
      name.setContentCompressionResistancePriority(.required, for: .horizontal)
      let value = label(field.value, review.changedFields.contains(field.label) ? .headline : .body)
      let entry = row(name, value)
      if plan != nil {
        entry.layoutMargins = .init(top: 10, left: 0, bottom: 10, right: 0)
        entry.isLayoutMarginsRelativeArrangement = true
      }
      content.addArrangedSubview(entry)
    }
    if let plan {
      plan.load()
      destination.addAction(UIAction { [weak self] _ in self?.selectDestination() }, for: .touchUpInside)
      content.addArrangedSubview(choice(plan.label, destination))
      let options = choice("重复", repetition)
      content.addArrangedSubview(options)
      repeatRow = options
      refreshChoices()
    }
    adaptRows()
    if let preview {
      let image = UIImageView(image: preview)
      image.contentMode = .scaleAspectFit
      image.heightAnchor.constraint(equalToConstant: 180).isActive = true
      content.addArrangedSubview(image)
    }
    // A trusted divider separates user-provided fields from the scope of this decision.
    let separator = UIView()
    separator.backgroundColor = .separator
    separator.heightAnchor.constraint(equalToConstant: 1 / traitCollection.displayScale).isActive = true
    content.setCustomSpacing(20, after: content.arrangedSubviews.last ?? main)
    content.addArrangedSubview(separator)
    if let plan {
      let hint = label(plan.hint, .subheadline, color: Self.secondaryText)
      calendarHint = hint
      content.setCustomSpacing(18, after: separator)
      content.addArrangedSubview(hint)
    }
    if let hint = review.hint {
      content.setCustomSpacing(18, after: separator)
      content.addArrangedSubview(label(hint, .subheadline, color: wifi == nil ? .label : Self.secondaryText))
    }

    scroll.addSubview(content)
    scroll.contentInsetAdjustmentBehavior = .never
    let panel = UIStackView(arrangedSubviews: [scroll, buttons])
    panel.axis = .vertical
    panel.spacing = 18
    buttons.setContentCompressionResistancePriority(.required, for: .vertical)
    for button in [cancel, accept] {
      button.configuration?.cornerStyle = .fixed
      button.configuration?.background.cornerRadius = 15
      button.configuration?.titleAlignment = .center
      button.configuration?.titleTextAttributesTransformer = .init { incoming in
        var result = incoming
        result.font = UIFont.preferredFont(forTextStyle: .headline)
        return result
      }
      button.titleLabel?.adjustsFontForContentSizeCategory = true
      button.setContentCompressionResistancePriority(.required, for: .vertical)
    }
    cancel.configuration?.baseBackgroundColor = .tertiarySystemFill
    accept.configuration?.baseBackgroundColor = .clear
    let gradient = accept.gradient
    gradient.startPoint = CGPoint(x: 0, y: 0)
    gradient.endPoint = CGPoint(x: 1, y: 1)
    gradient.colors = [UIColor(red: 0.18, green: 0.39, blue: 0.96, alpha: 1).cgColor,
      UIColor(red: 0.20, green: 0.29, blue: 0.91, alpha: 1).cgColor]
    gradient.cornerRadius = 15
    accept.layer.insertSublayer(gradient, at: 0)

    view.addSubview(panel)
    content.translatesAutoresizingMaskIntoConstraints = false
    panel.translatesAutoresizingMaskIntoConstraints = false
    let safe = view.safeAreaLayoutGuide, guide = scroll.contentLayoutGuide
    NSLayoutConstraint.activate([
      panel.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 24),
      panel.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -24),
      panel.topAnchor.constraint(equalTo: safe.topAnchor, constant: 38),
      panel.bottomAnchor.constraint(equalTo: wifi == nil ? safe.bottomAnchor : view.keyboardLayoutGuide.topAnchor, constant: -12),
      content.topAnchor.constraint(equalTo: guide.topAnchor), content.bottomAnchor.constraint(equalTo: guide.bottomAnchor),
      content.leadingAnchor.constraint(equalTo: guide.leadingAnchor), content.trailingAnchor.constraint(equalTo: guide.trailingAnchor),
      content.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor)
    ])
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    guard #available(iOS 16.0, *), scroll.bounds.width > 0 else { return }
    // Custom detents exclude the bottom safe-area inset. Measure after wrapping, even
    // after rotation or a Dynamic Type change, and scroll only if the content cannot fit.
    let target = ceil(38 + content.bounds.height + 18 + buttons.bounds.height + 12)
    guard abs(target - sheetHeight) > 1 else { return }
    sheetHeight = target
    sheetPresentationController?.invalidateDetents()
  }

  override func traitCollectionDidChange(_ previous: UITraitCollection?) {
    super.traitCollectionDidChange(previous)
    if previous?.preferredContentSizeCategory != traitCollection.preferredContentSizeCategory {
      adaptRows()
      if #available(iOS 16.0, *) { sheetPresentationController?.invalidateDetents() }
      view.setNeedsLayout()
    }
  }

  override func accessibilityPerformEscape() -> Bool { settle(false); return true }

  private func settle(_ allowed: Bool) {
    guard let decision, !allowed || plan?.canSubmit != false else { return }
    if let wifi {
      if allowed, !wifi.prepare() { return }
      wifi.clear()
    }
    self.decision = nil
    dismiss(animated: true) { decision(allowed) }
  }
}

extension KeeDeviceConfirm: EKCalendarChooserDelegate {
  private func choice(_ title: String, _ button: UIButton) -> UIStackView {
    let name = label(title, .subheadline, color: Self.secondaryText)
    name.setContentCompressionResistancePriority(.required, for: .horizontal)
    name.setContentHuggingPriority(.required, for: .horizontal)
    button.configuration?.image = UIImage(systemName: "chevron.down")
    button.configuration?.baseForegroundColor = .label
    button.configuration?.contentInsets = .zero
    button.configuration?.preferredSymbolConfigurationForImage = .init(textStyle: .caption1)
    button.configuration?.imagePlacement = .trailing
    button.configuration?.imagePadding = 6
    button.configuration?.titleLineBreakMode = .byWordWrapping
    button.configuration?.titleTextAttributesTransformer = .init { attributes in
      var result = attributes
      result.font = .preferredFont(forTextStyle: .body)
      return result
    }
    button.contentHorizontalAlignment = .trailing
    button.titleLabel?.adjustsFontForContentSizeCategory = true
    button.setContentCompressionResistancePriority(.required, for: .vertical)
    let height = button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
    height.priority = .defaultHigh
    height.isActive = true
    return row(name, button)
  }

  private func refreshChoices() {
    guard let plan else { return }
    destination.configuration?.title = plan.destination
    calendarHint?.text = plan.hint
    destination.accessibilityLabel = plan.label + "，" + plan.destination
    if plan.reviewed && !plan.writeOnly {
      destination.showsMenuAsPrimaryAction = true
      destination.isEnabled = !plan.choices.isEmpty
      destination.menu = UIMenu(title: "选择" + plan.label, children: plan.choices.map { target in
        UIAction(title: target.display, state: target == plan.selected ? .on : .off) { [weak self] _ in
          self?.choose(target)
        }
      })
    }
    repeatRow?.isHidden = !plan.allowsRepeat
    if plan.allowsRepeat {
      repetition.configuration?.titleTextAttributesTransformer = .init { attributes in
        var result = attributes
        result.font = .preferredFont(forTextStyle: .headline)
        return result
      }
      repetition.showsMenuAsPrimaryAction = true
      repetition.configuration?.title = plan.frequency.rawValue
      repetition.accessibilityLabel = "重复，" + plan.frequency.rawValue
      repetition.menu = UIMenu(title: "重复次数包含本次", children: KeeCalendarPlan.Frequency.allCases.map { frequency in
        UIAction(title: frequency.rawValue, state: frequency == plan.frequency ? .on : .off) { [weak self] _ in
          self?.repeatEvery(frequency)
        }
      })
    }
    accept.isEnabled = plan.canSubmit
    accept.alpha = accept.isEnabled ? 1 : 0.45
    view.setNeedsLayout()
  }

  func choose(_ target: KeeCalendarPlan.Destination) {
    guard decision != nil else { return }
    plan?.choose(target)
    refreshChoices()
  }
  func repeatEvery(_ frequency: KeeCalendarPlan.Frequency) {
    guard decision != nil else { return }
    plan?.repeatEvery(frequency)
    refreshChoices()
  }
  private func selectDestination() {
    guard let plan, let operation, decision != nil, presentedViewController == nil else { return }
    if operation.access == .undetermined {
      destination.isEnabled = false
      accept.isEnabled = false
      operation.requestAccess { [weak self] allowed in
        DispatchQueue.main.async {
          guard let self, self.decision != nil, self.viewIfLoaded?.window != nil else { return }
          guard allowed else { self.settle(false); return }
          plan.load()
          self.destination.isEnabled = true
          self.refreshChoices()
          if plan.writeOnly { self.selectDestination() }
        }
      }
      return
    }
    guard plan.writeOnly, operation.access == .granted else { return }
    let chooser = EKCalendarChooser(selectionStyle: .single, displayStyle: .writableCalendarsOnly,
      entityType: .event, eventStore: KeeDeviceData.events)
    chooser.selectedCalendars = plan.opaqueCalendar.map { [$0] } ?? []
    chooser.showsDoneButton = true
    chooser.showsCancelButton = true
    chooser.delegate = self
    let navigation = UINavigationController(rootViewController: chooser)
    present(navigation, animated: true) {
      // The remote chooser installs its navigation items when it appears.
      chooser.navigationItem.title = String(localized: "选择日历")
    }
  }
  func calendarChooserDidFinish(_ calendarChooser: EKCalendarChooser) {
    guard decision != nil, calendarChooser.navigationController === presentedViewController else { return }
    if calendarChooser.selectedCalendars.count == 1, let calendar = calendarChooser.selectedCalendars.first {
      plan?.choose(calendar)
      refreshChoices()
    }
    calendarChooser.dismiss(animated: true)
  }
  func calendarChooserDidCancel(_ calendarChooser: EKCalendarChooser) {
    calendarChooser.dismiss(animated: true)
  }
}
