import ActivityKit
import Foundation

/// One tile of the waiting breakdown in the Dynamic Island. The label is localized by the app.
public struct DsBotWaitGroup: Codable, Hashable {
  public var kind: String
  public var count: Int
  public var label: String

  public init(kind: String, count: Int, label: String) {
    self.kind = kind
    self.count = count
    self.label = label
  }
}

/// Shared ActivityKit model compiled into both the DS Bot app target and the DSBotLiveActivity widget extension.
@available(iOS 16.2, *)
public struct DsBotLiveAttributes: ActivityAttributes {
  public struct ContentState: Codable, Hashable {
    /// "running" | "waiting" | "done" | "failed"
    public var kind: String
    /// Bot or group chat name.
    public var title: String
    /// Current step, prompt, or result detail line.
    public var text: String
    /// Safe lock-screen fallback shown when previews are disabled or redacted.
    public var publicText: String
    /// Compact status pill label (<= 12 chars).
    public var chip: String
    /// Extra concurrent active or waiting items (0 when single).
    public var badgeCount: Int
    /// Epoch milliseconds when the active turn started.
    public var sinceMs: Double?
    /// Epoch milliseconds when a finished turn ended (freezes elapsed timer).
    public var untilMs: Double?
    /// Semantic accent hex color (e.g. "#4D6BFE").
    public var accentHex: String
    /// Optional bot character id, "room", or "inbox".
    public var character: String
    /// Whether detailed preview text may be shown when unlocked.
    public var preview: Bool
    /// Deep link opened on tap (e.g. "dsbot://open?kind=bot&id=...").
    public var deepLink: String
    /// Transition identifier for deduplication and dismissed-episode tracking.
    public var eventId: String
    /// Localized fallback shown when a running activity becomes stale after background suspension.
    public var staleLabel: String
    /// Coarse action kind for the island stage badge (thinking, search, command, ...).
    public var stage: String?
    /// Human wording for the stage badge; the island never shows a raw tool name.
    public var stageLabel: String?
    /// Recent action kinds for the island's step rail, oldest first.
    public var steps: [String]?
    /// Waiting breakdown by request kind (at most four tiles; the last may aggregate "other").
    public var waitGroups: [DsBotWaitGroup]?
    /// Localized suffix after the large waiting count (e.g. "项等你处理").
    public var waitSuffix: String?
    /// Localized "5 个 Bot" header note for waiting items.
    public var waitBotsText: String?
    /// Name of the most urgent waiting target.
    public var leadName: String?
    /// Short human line for the most urgent waiting request (never a raw tool name).
    public var leadText: String?
    /// Localized footer note naming the other active turns (e.g. "还有 1 个 Bot 也在跑").
    public var othersText: String?
    /// Hex ink for the Bot's avatar shape (its own color), nil for rooms/agents.
    public var avatarColor: String?

    public init(
      kind: String,
      title: String,
      text: String,
      publicText: String,
      chip: String,
      badgeCount: Int = 0,
      sinceMs: Double? = nil,
      untilMs: Double? = nil,
      accentHex: String = "#4D6BFE",
      character: String = "",
      preview: Bool = true,
      deepLink: String = "dsbot://open?kind=needs",
      eventId: String = "",
      staleLabel: String = "Paused",
      stage: String? = nil,
      stageLabel: String? = nil,
      steps: [String]? = nil,
      waitGroups: [DsBotWaitGroup]? = nil,
      waitSuffix: String? = nil,
      waitBotsText: String? = nil,
      leadName: String? = nil,
      leadText: String? = nil,
      othersText: String? = nil,
      avatarColor: String? = nil
    ) {
      self.kind = kind
      self.title = title
      self.text = text
      self.publicText = publicText
      self.chip = chip
      self.badgeCount = badgeCount
      self.sinceMs = sinceMs
      self.untilMs = untilMs
      self.accentHex = accentHex
      self.character = character
      self.preview = preview
      self.deepLink = deepLink
      self.eventId = eventId
      self.staleLabel = staleLabel
      self.stage = stage
      self.stageLabel = stageLabel
      self.steps = steps
      self.waitGroups = waitGroups
      self.waitSuffix = waitSuffix
      self.waitBotsText = waitBotsText
      self.leadName = leadName
      self.leadText = leadText
      self.othersText = othersText
      self.avatarColor = avatarColor
    }

    // Separate running vs waiting so waiting cards never turn into dim paused UI after 150s.
    public var isRunning: Bool { kind == "running" }
    public var isWaiting: Bool { kind == "waiting" }
    public var isEnding: Bool { kind == "done" || kind == "failed" }
    public var isActiveEpisode: Bool { isRunning || isWaiting }

    public var sinceDate: Date? {
      guard let ms = sinceMs, ms > 0 else { return nil }
      return Date(timeIntervalSince1970: ms / 1000.0)
    }

    public var untilDate: Date? {
      guard let ms = untilMs, ms > 0 else { return nil }
      return Date(timeIntervalSince1970: ms / 1000.0)
    }

    public var deepLinkURL: URL? {
      if deepLink.hasPrefix("dsbot://"), let url = URL(string: deepLink) {
        return url
      }
      return URL(string: "dsbot://open?kind=needs")
    }

    public func resolvedDetail(isStale: Bool, privacyRedacted: Bool) -> String {
      if isStale && isRunning {
        return staleLabel.isEmpty ? "Paused" : staleLabel
      }
      if privacyRedacted || !preview {
        return publicText.isEmpty ? chip : publicText
      }
      return text.isEmpty ? publicText : text
    }
  }

  public init() {}
}
