import ActivityKit
import Foundation
import UIKit
import UserNotifications

/// React Native iOS bridge for ActivityKit Live Activities (Dynamic Island & Lock Screen)
/// and local UNUserNotificationCenter alerts with privacy redaction and deep-link routing.
@objc(DsBotLiveActivity)
final class DsBotLiveActivityModule: NSObject {
  private static let urgentCategoryId = "dsbot_needs_you"
  private static let replyCategoryId = "dsbot_replies"

  private static let notificationDelegate = DsBotNotificationDelegate()
  private static var notificationSetupDone = false

  private var engineBox: AnyObject?

  @objc static func requiresMainQueueSetup() -> Bool {
    return true
  }

  override init() {
    super.init()
    Self.ensureNotificationSetup()
    if #available(iOS 16.2, *) {
      _ = currentEngine
    }
  }

  @available(iOS 16.2, *)
  private var currentEngine: DsBotLiveActivityEngine {
    if let existing = engineBox as? DsBotLiveActivityEngine {
      return existing
    }
    let created = DsBotLiveActivityEngine()
    engineBox = created
    return created
  }

  // MARK: - Live Activity (Wire Contract A)

  @objc(updateLiveActivity:resolver:rejecter:)
  func updateLiveActivity(
    _ payloadJson: String,
    resolver resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    guard #available(iOS 16.2, *) else {
      resolve(false)
      return
    }
    guard let data = payloadJson.data(using: .utf8),
          let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      resolve(false)
      return
    }
    currentEngine.apply(raw)
    resolve(true)
  }

  @objc(getLiveActivityStatus:resolver:rejecter:)
  func getLiveActivityStatus(
    _ fresh: Bool,
    resolver resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    DispatchQueue.main.async {
      var supported = false
      var allowed = false
      if #available(iOS 16.2, *) {
        let isPhone = UIDevice.current.userInterfaceIdiom == .phone
        let isPad17 = ProcessInfo.processInfo.isOperatingSystemAtLeast(
          OperatingSystemVersion(majorVersion: 17, minorVersion: 0, patchVersion: 0)
        )
        supported = isPhone || isPad17
        if supported {
          allowed = ActivityAuthorizationInfo().areActivitiesEnabled
        }
      }
      let payload: [String: Any] = [
        "platform": "ios",
        "supported": supported,
        "allowed": allowed,
        "backend": allowed ? "activitykit" : "none",
        "vendor": "apple",
        "canOpenSettings": supported,
        "promotableLast": NSNull(),
      ]
      if let data = try? JSONSerialization.data(withJSONObject: payload),
         let json = String(data: data, encoding: .utf8) {
        resolve(json)
      } else {
        resolve("{\"platform\":\"ios\",\"supported\":false,\"allowed\":false,\"backend\":\"none\",\"vendor\":\"apple\",\"canOpenSettings\":false,\"promotableLast\":null}")
      }
    }
  }

  @objc(openLiveActivitySettings:rejecter:)
  func openLiveActivitySettings(
    _ resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    DispatchQueue.main.async {
      guard let url = URL(string: UIApplication.openSettingsURLString) else {
        resolve(false)
        return
      }
      UIApplication.shared.open(url, options: [:]) { opened in
        resolve(opened)
      }
    }
  }

  @objc(clearLiveActivity:rejecter:)
  func clearLiveActivity(
    _ resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    guard #available(iOS 16.2, *) else {
      resolve(true)
      return
    }
    currentEngine.clear()
    resolve(true)
  }

  // MARK: - Local Notifications (Wire Contract A)

  @objc(getNotificationPermission:rejecter:)
  func getNotificationPermission(
    _ resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    UNUserNotificationCenter.current().getNotificationSettings { settings in
      switch settings.authorizationStatus {
      case .authorized, .provisional, .ephemeral:
        resolve("granted")
      case .denied:
        resolve("denied")
      default:
        resolve("undetermined")
      }
    }
  }

  @objc(requestNotificationPermission:rejecter:)
  func requestNotificationPermission(
    _ resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    Self.ensureNotificationSetup()
    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
      resolve(granted)
    }
  }

  @objc(notifyLocal:title:body:publicBody:deepLink:urgent:resolver:rejecter:)
  func notifyLocal(
    _ identifier: String,
    title: String,
    body: String,
    publicBody: String,
    deepLink: String,
    urgent: Bool,
    resolver resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    Self.ensureNotificationSetup()
    let center = UNUserNotificationCenter.current()
    center.getNotificationSettings { settings in
      let permitted = settings.authorizationStatus == .authorized
        || settings.authorizationStatus == .provisional
        || settings.authorizationStatus == .ephemeral
      guard permitted else {
        resolve(false)
        return
      }

      let content = UNMutableNotificationContent()
      content.title = title.isEmpty ? "DS Bot" : title
      content.body = body.isEmpty ? publicBody : body
      content.sound = .default
      content.categoryIdentifier = urgent ? Self.urgentCategoryId : Self.replyCategoryId
      if deepLink.hasPrefix("dsbot://") {
        content.userInfo = ["deepLink": deepLink]
      }
      if #available(iOS 15.0, *) {
        let canBreakFocus = settings.timeSensitiveSetting == .enabled
        content.interruptionLevel = (urgent && canBreakFocus) ? .timeSensitive : .active
        content.relevanceScore = urgent ? 1.0 : 0.6
      }

      let safeId = identifier.isEmpty ? UUID().uuidString : identifier
      // Remove any stale delivered banner with the same id so a new turn re-alerts cleanly.
      center.removeDeliveredNotifications(withIdentifiers: [safeId])
      let request = UNNotificationRequest(identifier: safeId, content: content, trigger: nil)
      center.add(request) { error in
        resolve(error == nil)
      }
    }
  }

  @objc(cancelLocalNotifications:resolver:rejecter:)
  func cancelLocalNotifications(
    _ prefix: String,
    resolver resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    let center = UNUserNotificationCenter.current()
    center.getDeliveredNotifications { delivered in
      let deliveredIds = delivered
        .map { $0.request.identifier }
        .filter { prefix.isEmpty || $0.hasPrefix(prefix) }
      if !deliveredIds.isEmpty {
        center.removeDeliveredNotifications(withIdentifiers: deliveredIds)
      }
      center.getPendingNotificationRequests { pending in
        let pendingIds = pending
          .map { $0.identifier }
          .filter { prefix.isEmpty || $0.hasPrefix(prefix) }
        if !pendingIds.isEmpty {
          center.removePendingNotificationRequests(withIdentifiers: pendingIds)
        }
        resolve(true)
      }
    }
  }

  @objc(clearBadge:rejecter:)
  func clearBadge(
    _ resolve: @escaping (Any?) -> Void,
    rejecter reject: @escaping (String?, String?, Error?) -> Void
  ) {
    DispatchQueue.main.async {
      if #available(iOS 16.0, *) {
        UNUserNotificationCenter.current().setBadgeCount(0) { _ in
          resolve(true)
        }
      } else {
        UIApplication.shared.applicationIconBadgeNumber = 0
        resolve(true)
      }
    }
  }

  private static func ensureNotificationSetup() {
    let apply = {
      guard !notificationSetupDone else { return }
      notificationSetupDone = true
      let center = UNUserNotificationCenter.current()
      let isZh = Locale.preferredLanguages.first?.lowercased().hasPrefix("zh") == true
      let urgentPlaceholder = isZh ? "有需要你处理的事项" : "Waiting for your input"
      let replyPlaceholder = isZh ? "收到新消息" : "New reply"
      let urgentCategory = UNNotificationCategory(
        identifier: urgentCategoryId,
        actions: [],
        intentIdentifiers: [],
        hiddenPreviewsBodyPlaceholder: urgentPlaceholder,
        options: []
      )
      let replyCategory = UNNotificationCategory(
        identifier: replyCategoryId,
        actions: [],
        intentIdentifiers: [],
        hiddenPreviewsBodyPlaceholder: replyPlaceholder,
        options: []
      )
      center.setNotificationCategories([urgentCategory, replyCategory])
      if center.delegate == nil {
        center.delegate = notificationDelegate
      } else if center.delegate !== notificationDelegate {
        notificationDelegate.fallbackDelegate = center.delegate
        center.delegate = notificationDelegate
      }
    }
    if Thread.isMainThread {
      apply()
    } else {
      DispatchQueue.main.async(execute: apply)
    }
  }
}

/// Forwards notification taps carrying a `dsbot://` deep link into React Native Linking.
private final class DsBotNotificationDelegate: NSObject, UNUserNotificationCenterDelegate {
  weak var fallbackDelegate: UNUserNotificationCenterDelegate?

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    if let fallback = fallbackDelegate,
       fallback.userNotificationCenter?(center, willPresent: notification, withCompletionHandler: completionHandler) != nil {
      return
    }
    // Foreground in-app banners handle live notices while DS Bot is active.
    completionHandler([])
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    let link = response.notification.request.content.userInfo["deepLink"] as? String
    if let link, link.hasPrefix("dsbot://"), let url = URL(string: link) {
      DispatchQueue.main.async {
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
      }
    }
    if let fallback = fallbackDelegate,
       fallback.userNotificationCenter?(center, didReceive: response, withCompletionHandler: completionHandler) != nil {
      return
    }
    completionHandler()
  }
}

// MARK: - ActivityKit Serialized Lifecycle Engine

@available(iOS 16.2, *)
private final class DsBotLiveActivityEngine {
  private typealias State = DsBotLiveAttributes.ContentState

  private static let runningStaleSeconds: TimeInterval = 150
  private static let runningRefreshSeconds: TimeInterval = 60
  private static let backgroundHoldSeconds: TimeInterval = 20
  private static let endedLockScreenSeconds: TimeInterval = 15 * 60

  private var tail: Task<Void, Never>?
  private var latestPayload: [String: Any] = [:]
  private var episodeKey: String?
  private var dismissed = false
  private var shown = false
  private var runClock: (episode: String, sinceMs: Double, untilMs: Double?)?
  private var refreshTimer: Timer?
  private var holdTimer: Timer?
  private var foregroundObserver: NSObjectProtocol?
  private var backgroundObserver: NSObjectProtocol?
  private var endingBackgroundTask: UIBackgroundTaskIdentifier = .invalid

  init() {
    foregroundObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.didBecomeActiveNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      self?.handleDidBecomeActive()
    }
    backgroundObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.didEnterBackgroundNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      self?.handleDidEnterBackground()
    }
    enqueue { engine in
      await engine.cleanupStaleOnLaunch()
    }
  }

  deinit {
    if let observer = foregroundObserver {
      NotificationCenter.default.removeObserver(observer)
    }
    if let observer = backgroundObserver {
      NotificationCenter.default.removeObserver(observer)
    }
    refreshTimer?.invalidate()
    holdTimer?.invalidate()
  }

  func apply(_ raw: [String: Any]) {
    enqueue { engine in
      engine.latestPayload = raw
      await engine.render(raw, allowHold: true)
    }
  }

  func clear() {
    enqueue { engine in
      engine.latestPayload = ["enabled": false, "active": false]
      await engine.finishAll(Activity<DsBotLiveAttributes>.activities, keepEndedOnLockScreen: false)
    }
  }

  private func enqueue(_ work: @escaping @MainActor (DsBotLiveActivityEngine) async -> Void) {
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      let previous = self.tail
      self.tail = Task { @MainActor in
        await previous?.value
        await work(self)
      }
    }
  }

  @MainActor
  private func cleanupStaleOnLaunch() async {
    let all = Activity<DsBotLiveAttributes>.activities
    for activity in all {
      switch activity.activityState {
      case .ended, .stale:
        await activity.end(nil, dismissalPolicy: .immediate)
      case .active:
        shown = true
        episodeKey = episodeIdentifier(for: activity.content.state)
      default:
        break
      }
    }
  }

  private func handleDidBecomeActive() {
    enqueue { engine in
      for activity in Activity<DsBotLiveAttributes>.activities where activity.activityState == .ended {
        await activity.end(nil, dismissalPolicy: .immediate)
      }
      if !engine.latestPayload.isEmpty {
        await engine.render(engine.latestPayload, allowHold: false)
      }
    }
  }

  private func endPendingBackgroundTask() {
    guard endingBackgroundTask != .invalid else { return }
    UIApplication.shared.endBackgroundTask(endingBackgroundTask)
    endingBackgroundTask = .invalid
  }

  private func handleDidEnterBackground() {
    let hasEnding = Activity<DsBotLiveAttributes>.activities.contains {
      ($0.activityState == .active || $0.activityState == .stale) && $0.content.state.isEnding
    }
    guard hasEnding else { return }
    endPendingBackgroundTask()
    endingBackgroundTask = UIApplication.shared.beginBackgroundTask(withName: "DsBotLiveActivityEnd") { [weak self] in
      DispatchQueue.main.async {
        self?.endPendingBackgroundTask()
      }
    }
    enqueue { engine in
      defer { engine.endPendingBackgroundTask() }
      let all = Activity<DsBotLiveAttributes>.activities
      let stillEnding = all.contains {
        ($0.activityState == .active || $0.activityState == .stale) && $0.content.state.isEnding
      }
      guard stillEnding else { return }
      await engine.finishAll(all, keepEndedOnLockScreen: true)
    }
  }

  @MainActor
  private func render(_ raw: [String: Any], allowHold: Bool) async {
    let all = Activity<DsBotLiveAttributes>.activities
    let live = all.filter { $0.activityState == .active || $0.activityState == .stale }
    let enabled = raw["enabled"] as? Bool == true
    let activeFlag = raw["active"] as? Bool == true
    let forceRefresh = raw["forceRefresh"] as? Bool == true

    guard enabled, activeFlag, let nextState = buildState(from: raw) else {
      // Hold briefly if a running turn ends while backgrounded so a trailing done/failed update
      // can reuse the existing Live Activity (iOS does not allow starting a new one in background).
      if enabled, allowHold, UIApplication.shared.applicationState != .active,
         live.contains(where: { $0.content.state.isRunning }) {
        scheduleBackgroundHold()
        return
      }
      await finishAll(all, keepEndedOnLockScreen: enabled)
      return
    }

    holdTimer?.invalidate()
    holdTimer = nil

    let nextEpisode = episodeIdentifier(for: nextState)

    if let existing = live.first {
      for duplicate in live.dropFirst() {
        await duplicate.end(nil, dismissalPolicy: .immediate)
      }
      episodeKey = nextEpisode
      updateRefreshTimer(for: nextState)

      if nextState.isEnding && UIApplication.shared.applicationState != .active {
        await existing.end(
          ActivityContent(state: nextState, staleDate: nil),
          dismissalPolicy: .after(Date().addingTimeInterval(Self.endedLockScreenSeconds))
        )
        shown = false
        return
      }

      // Skip redundant ActivityKit updates when ContentState is unchanged and still active,
      // unless the caller explicitly requested a forced refresh.
      if !forceRefresh && existing.activityState == .active && existing.content.state == nextState {
        shown = true
        return
      }

      await existing.update(ActivityContent(state: nextState, staleDate: staleDate(for: nextState)))
      shown = true
      return
    }

    // Do not start a brand-new Live Activity for an already-finished state.
    guard nextState.isActiveEpisode else { return }

    // Detect user swipe-dismissal of the current episode and avoid respawning until episode changes.
    if shown {
      shown = false
      dismissed = true
    }
    if nextEpisode != episodeKey {
      episodeKey = nextEpisode
      dismissed = false
    }
    guard !dismissed else { return }

    // ActivityKit permits starting a new activity only while the app is active in foreground.
    guard UIApplication.shared.applicationState == .active else { return }

    for staleEnded in all {
      await staleEnded.end(nil, dismissalPolicy: .immediate)
    }
    do {
      _ = try Activity.request(
        attributes: DsBotLiveAttributes(),
        content: ActivityContent(state: nextState, staleDate: staleDate(for: nextState)),
        pushType: nil
      )
      shown = true
      updateRefreshTimer(for: nextState)
    } catch {
      NSLog("dsbot live activity: failed to start (%@)", String(describing: error))
    }
  }

  @MainActor
  private func scheduleBackgroundHold() {
    guard holdTimer == nil else { return }
    holdTimer = Timer.scheduledTimer(withTimeInterval: Self.backgroundHoldSeconds, repeats: false) { [weak self] timer in
      self?.enqueue { engine in
        guard engine.holdTimer === timer else { return }
        engine.holdTimer = nil
        await engine.render(engine.latestPayload, allowHold: false)
      }
    }
  }

  @MainActor
  private func finishAll(_ all: [Activity<DsBotLiveAttributes>], keepEndedOnLockScreen: Bool) async {
    episodeKey = nil
    dismissed = false
    shown = false
    runClock = nil
    refreshTimer?.invalidate()
    refreshTimer = nil
    holdTimer?.invalidate()
    holdTimer = nil

    let inBackground = UIApplication.shared.applicationState != .active
    for activity in all {
      switch activity.activityState {
      case .active, .stale:
        let last = activity.content.state
        let linger = keepEndedOnLockScreen && inBackground && last.isEnding
        await activity.end(
          ActivityContent(state: last, staleDate: nil),
          dismissalPolicy: linger
            ? .after(Date().addingTimeInterval(Self.endedLockScreenSeconds))
            : .immediate
        )
      case .ended where !inBackground:
        await activity.end(nil, dismissalPolicy: .immediate)
      default:
        break
      }
    }
  }

  /// Refreshes `staleDate` (+150s every 60s) ONLY while `state.isRunning`.
  /// Waiting states intentionally have no staleDate so approval cards stay bright and active.
  @MainActor
  private func updateRefreshTimer(for state: State) {
    guard state.isRunning else {
      refreshTimer?.invalidate()
      refreshTimer = nil
      return
    }
    guard refreshTimer == nil else { return }
    refreshTimer = Timer.scheduledTimer(withTimeInterval: Self.runningRefreshSeconds, repeats: true) { [weak self] _ in
      self?.enqueue { engine in
        for activity in Activity<DsBotLiveAttributes>.activities
        where activity.activityState == .active || activity.activityState == .stale {
          let current = activity.content.state
          guard current.isRunning else { continue }
          await activity.update(ActivityContent(state: current, staleDate: engine.staleDate(for: current)))
        }
      }
    }
  }

  private func staleDate(for state: State) -> Date? {
    state.isRunning ? Date().addingTimeInterval(Self.runningStaleSeconds) : nil
  }

  private func episodeIdentifier(for state: State) -> String {
    if !state.eventId.isEmpty { return state.eventId }
    return "\(state.deepLink)|\(state.title)"
  }

  private func buildState(from raw: [String: Any]) -> State? {
    guard let kind = raw["kind"] as? String,
          ["running", "waiting", "done", "failed"].contains(kind) else {
      return nil
    }
    func str(_ key: String, _ limit: Int) -> String {
      let value = (raw[key] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      return String(value.prefix(limit))
    }

    let title = str("title", 80)
    let text = str("text", 160)
    let publicText = str("publicText", 160)
    let chip = str("chip", 16)
    let badgeCount = max(0, (raw["badgeCount"] as? NSNumber)?.intValue ?? 0)
    let accentHex = str("accentHex", 16)
    let character = str("character", 48)
    let preview = (raw["preview"] as? Bool) ?? true
    let rawLink = str("deepLink", 512)
    let deepLink = rawLink.hasPrefix("dsbot://") ? rawLink : "dsbot://open?kind=needs"
    let eventId = str("eventId", 200)
    let staleLabel = str("staleLabel", 80)
    let stage = str("stage", 32)
    let stageLabel = str("stageLabel", 60)
    let steps: [String] = Array((raw["steps"] as? [Any] ?? []).compactMap { value -> String? in
      guard let step = value as? String else { return nil }
      let trimmed = step.trimmingCharacters(in: .whitespacesAndNewlines)
      return trimmed.isEmpty ? nil : String(trimmed.prefix(24))
    }.prefix(4))
    let waitGroups: [DsBotWaitGroup] = Array((raw["waitGroups"] as? [[String: Any]] ?? []).compactMap { item -> DsBotWaitGroup? in
      guard let kind = item["kind"] as? String, !kind.isEmpty else { return nil }
      let count = (item["count"] as? NSNumber)?.intValue ?? 0
      guard count > 0 else { return nil }
      let label = ((item["label"] as? String) ?? kind).trimmingCharacters(in: .whitespacesAndNewlines)
      return DsBotWaitGroup(kind: String(kind.prefix(24)), count: count, label: String((label.isEmpty ? kind : label).prefix(24)))
    }.prefix(4))
    let waitSuffix = str("waitSuffix", 24)
    let waitBotsText = str("waitBotsText", 32)
    let leadName = str("leadName", 60)
    let leadText = str("leadText", 120)
    let othersText = str("othersText", 40)
    let avatarColor = str("avatarColor", 16)

    let rawSince = (raw["sinceMs"] as? NSNumber)?.doubleValue
    var sinceMs = (rawSince != nil && rawSince! > 0) ? rawSince : nil
    var untilMs: Double? = nil
    let clockKey = deepLink

    if kind == "done" || kind == "failed" {
      if let tracked = runClock, tracked.episode == clockKey {
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        let resolvedUntil = tracked.untilMs ?? max(nowMs, tracked.sinceMs)
        runClock = (clockKey, tracked.sinceMs, resolvedUntil)
        sinceMs = tracked.sinceMs
        untilMs = resolvedUntil
      }
    } else if kind == "running", let start = sinceMs {
      runClock = (clockKey, start, nil)
    }

    return State(
      kind: kind,
      title: title.isEmpty ? "DS Bot" : title,
      text: text,
      publicText: publicText.isEmpty ? chip : publicText,
      chip: chip,
      badgeCount: badgeCount,
      sinceMs: sinceMs,
      untilMs: untilMs,
      accentHex: accentHex.isEmpty ? "#4D6BFE" : accentHex,
      character: character,
      preview: preview,
      deepLink: deepLink,
      eventId: eventId,
      staleLabel: staleLabel.isEmpty ? "Paused" : staleLabel,
      stage: stage.isEmpty ? nil : stage,
      stageLabel: stageLabel.isEmpty ? nil : stageLabel,
      steps: steps.isEmpty ? nil : steps,
      waitGroups: waitGroups.isEmpty ? nil : waitGroups,
      waitSuffix: waitSuffix.isEmpty ? nil : waitSuffix,
      waitBotsText: waitBotsText.isEmpty ? nil : waitBotsText,
      leadName: leadName.isEmpty ? nil : leadName,
      leadText: leadText.isEmpty ? nil : leadText,
      othersText: othersText.isEmpty ? nil : othersText,
      avatarColor: avatarColor.isEmpty ? nil : avatarColor
    )
  }
}
