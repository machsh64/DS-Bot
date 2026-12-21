import UIKit
import ActivityKit
import SwiftUI
import WidgetKit

/// Dynamic Island and Lock Screen Live Activity presentation for DS Bot.
@available(iOS 16.2, *)
struct DsBotLiveActivityWidget: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: DsBotLiveAttributes.self) { context in
      DsBotLockScreenView(state: context.state, isStale: context.isStale)
        .widgetURL(context.state.deepLinkURL)
        .activityBackgroundTint(DsBotTone.lockScreenBackground)
        .activitySystemActionForegroundColor(DsBotTone.accent(for: context.state, dark: true))
    } dynamicIsland: { context in
      let state = context.state
      let stale = context.isStale
      let accent = DsBotTone.accent(for: state, dark: true)

      return DynamicIsland {
        DynamicIslandExpandedRegion(.center) {
          DsBotIslandExpandedBody(state: state, isStale: stale, accent: accent)
        }
      } compactLeading: {
        DsBotIslandStatusGlyph(state: state, accent: accent)
      } compactTrailing: {
        DsBotIslandCompactTrailing(state: state, isStale: stale, accent: accent)
      } minimal: {
        DsBotIslandStatusGlyph(state: state, accent: accent)
      }
      .widgetURL(state.deepLinkURL)
      .keylineTint(accent)
    }
  }
}

// MARK: - DS Bot Original Vector Mark (matches ic_dsbot_notification.xml)

private struct DsBotMarkShape: Shape {
  private static let outlinePoints: [(CGFloat, CGFloat)] = [
    (65.3, 20.9), (70.4, 21.0), (75.2, 21.9), (80.0, 23.6), (84.3, 25.9),
    (88.1, 29.0), (91.1, 32.4), (93.4, 36.2), (95.0, 40.5), (95.9, 44.8),
    (95.9, 49.6), (95.1, 54.4), (93.7, 58.7), (91.4, 63.0), (88.2, 67.3),
    (84.8, 70.6), (80.5, 73.7), (73.3, 77.2), (65.7, 78.9), (58.5, 79.0),
    (48.9, 77.4), (45.6, 76.4), (42.7, 74.7), (33.9, 65.8), (27.9, 61.1),
    (24.6, 60.6), (16.9, 61.7), (12.1, 61.6), (7.4, 60.4), (5.5, 59.2),
    (4.5, 58.2), (4.0, 56.7), (4.4, 55.3), (5.5, 54.0), (7.4, 52.7),
    (12.1, 51.2), (19.8, 50.6), (20.9, 50.1), (21.6, 49.1), (21.6, 47.7),
    (18.8, 40.5), (17.6, 35.2), (17.5, 30.9), (17.9, 29.5), (18.8, 28.3),
    (20.7, 28.1), (22.7, 29.1), (24.9, 31.4), (27.1, 34.8), (30.3, 42.4),
    (32.2, 52.1), (32.7, 52.0), (33.8, 44.8), (35.6, 40.0), (38.8, 34.8),
    (42.7, 30.5), (47.6, 26.6), (53.2, 23.7), (59.0, 21.8),
  ]

  func path(in rect: CGRect) -> Path {
    let side = min(rect.width, rect.height)
    let scale = side / 100.0
    let dx = rect.midX - (side / 2.0)
    let dy = rect.midY - (side / 2.0)
    func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
      CGPoint(x: dx + x * scale, y: dy + y * scale)
    }

    var path = Path()
    if let first = Self.outlinePoints.first {
      path.move(to: pt(first.0, first.1))
      for point in Self.outlinePoints.dropFirst() {
        path.addLine(to: pt(point.0, point.1))
      }
      path.closeSubpath()
    }
    path.addEllipse(in: CGRect(x: dx + 69.5 * scale, y: dy + 34.3 * scale, width: 8.4 * scale, height: 8.4 * scale))
    path.addEllipse(in: CGRect(x: dx + 81.5 * scale, y: dy + 31.0 * scale, width: 7.0 * scale, height: 7.0 * scale))
    return path
  }
}

private struct DsBotMarkBadge: View {
  let accent: Color
  let size: CGFloat

  var body: some View {
    ZStack {
      Circle()
        .fill(accent)
      Circle()
        .strokeBorder(Color.white.opacity(0.22), lineWidth: max(0.75, size * 0.04))
      DsBotMarkShape()
        .fill(Color.white, style: FillStyle(eoFill: true))
        .padding(size * 0.16)
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

// MARK: - Tone & Symbols

@available(iOS 16.2, *)
private enum DsBotTone {
  static let lockScreenBackground = Color(red: 0.09, green: 0.10, blue: 0.14).opacity(0.92)

  static func accent(for state: DsBotLiveAttributes.ContentState, dark: Bool) -> Color {
    if let parsed = parseHex(state.accentHex) {
      return parsed
    }
    switch state.kind {
    case "waiting":
      return dark ? Color(red: 0.95, green: 0.67, blue: 0.22) : Color(red: 0.78, green: 0.49, blue: 0.07)
    case "done":
      return dark ? Color(red: 0.18, green: 0.76, blue: 0.49) : Color(red: 0.13, green: 0.63, blue: 0.42)
    case "failed":
      return dark ? Color(red: 0.94, green: 0.38, blue: 0.38) : Color(red: 0.85, green: 0.28, blue: 0.28)
    default:
      return dark ? Color(red: 0.37, green: 0.48, blue: 1.00) : Color(red: 0.30, green: 0.42, blue: 0.99)
    }
  }

  static func symbol(for state: DsBotLiveAttributes.ContentState) -> String {
    switch state.kind {
    case "waiting": return "hand.raised.fill"
    case "done": return "checkmark.circle.fill"
    case "failed": return "exclamationmark.triangle.fill"
    default: return "bolt.fill"
    }
  }

  static func parseHex(_ raw: String) -> Color? {
    var hex = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if hex.hasPrefix("#") { hex.removeFirst() }
    if hex.count == 3 {
      hex = hex.map { "\($0)\($0)" }.joined()
    }
    guard hex.count == 6 || hex.count == 8, let value = UInt64(hex, radix: 16) else { return nil }
    let r, g, b: Double
    if hex.count == 8 {
      r = Double((value >> 16) & 0xFF) / 255.0
      g = Double((value >> 8) & 0xFF) / 255.0
      b = Double(value & 0xFF) / 255.0
    } else {
      r = Double((value >> 16) & 0xFF) / 255.0
      g = Double((value >> 8) & 0xFF) / 255.0
      b = Double(value & 0xFF) / 255.0
    }
    return Color(red: r, green: g, blue: b)
  }
}

// MARK: - Subviews

@available(iOS 16.2, *)
private struct DsBotElapsedView: View {
  let state: DsBotLiveAttributes.ContentState
  let isStale: Bool
  let dark: Bool
  let fontSize: CGFloat
  let compact: Bool

  var body: some View {
    let color = DsBotTone.accent(for: state, dark: dark)
    Group {
      if isStale && state.isRunning {
        Image(systemName: "pause.fill")
          .font(.system(size: fontSize * 0.78, weight: .semibold))
          .accessibilityLabel(state.staleLabel)
      } else if let since = state.sinceDate, let until = state.untilDate, since < until {
        Text(timerInterval: since...until, pauseTime: until, countsDown: false, showsHours: !compact)
      } else if let since = state.sinceDate, state.isRunning, since < Date.distantFuture {
        Text(timerInterval: since...Date.distantFuture, countsDown: false, showsHours: !compact)
      } else {
        Image(systemName: DsBotTone.symbol(for: state))
          .font(.system(size: fontSize * 0.88, weight: .semibold))
      }
    }
    .font(.system(size: fontSize, weight: .semibold, design: .rounded))
    .monospacedDigit()
    .multilineTextAlignment(.trailing)
    .foregroundStyle(color)
    .opacity(isStale && state.isRunning ? 0.55 : 1.0)
    .lineLimit(1)
  }
}

@available(iOS 16.2, *)
private struct DsBotPrivacyText: View {
  let sensitive: String
  let fallback: String
  let allowPreview: Bool

  var body: some View {
    if allowPreview {
      Inner(sensitive: sensitive, fallback: fallback)
        .privacySensitive()
    } else {
      Text(fallback)
    }
  }

  private struct Inner: View {
    let sensitive: String
    let fallback: String
    @Environment(\.redactionReasons) private var reasons

    var body: some View {
      if reasons.contains(.privacy) {
        Text(fallback).unredacted()
      } else {
        Text(sensitive)
      }
    }
  }
}

// MARK: - Dynamic Island · stage visuals

@available(iOS 16.2, *)
private struct DsBotCharacterGlyph: View {
  let character: String
  let accent: Color
  let size: CGFloat
  var colorHex: String? = nil

  var body: some View {
    Group {
      if let hex = colorHex, let ink = DsBotTone.parseHex(hex), dsBotAvatarShapes[character] != nil {
        DsBotAvatarMark(shape: character, ink: ink)
      } else {
        Image(systemName: DsBotGlyph.characterSymbol(character))
          .font(.system(size: size * 0.78, weight: .semibold))
          .foregroundStyle(accent)
      }
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

/// The Bot's real avatar silhouette (same 100-unit path data as the app's character
/// marks): body in the Bot's ink, decal paints on top, eyes cut out.
@available(iOS 16.2, *)
private struct DsBotAvatarMark: View {
  let shape: String
  let ink: Color

  var body: some View {
    Canvas { context, canvasSize in
      guard let def = dsBotAvatarShapes[shape] else { return }
      let scale = min(canvasSize.width, canvasSize.height) / 100
      let t = CGAffineTransform(scaleX: scale, y: scale)
      let bodyPath = dsBotSVGPath(def.path).applying(t)
      context.fill(bodyPath, with: .color(ink), style: FillStyle(eoFill: true))
      if !def.paints.isEmpty {
        var clipped = context
        clipped.clip(to: bodyPath)
        for paint in def.paints {
          let hex = paint.hex.hasPrefix("#") ? paint.hex : "#\(paint.hex)"
          clipped.opacity = paint.opacity
          clipped.fill(dsBotSVGPath(paint.path).applying(t), with: .color(DsBotTone.parseHex(hex) ?? Color.white))
        }
      }
      if !def.eyes.isEmpty {
        var eyes = Path()
        for eye in def.eyes {
          let cx = CGFloat(eye.cx), cy = CGFloat(eye.cy), w = CGFloat(eye.w), h = CGFloat(eye.h)
          let rect = CGRect(x: cx - w / 2, y: cy - h / 2, width: w, height: h)
          let capsule = Path(roundedRect: rect, cornerSize: CGSize(width: w / 2, height: w / 2))
          let rotate = CGAffineTransform(translationX: cx, y: cy)
            .rotated(by: CGFloat(eye.tilt) * .pi / 180)
            .translatedBy(x: -cx, y: -cy)
          eyes.addPath(capsule.applying(rotate))
        }
        var cut = context
        cut.blendMode = .destinationOut
        cut.fill(eyes.applying(t), with: .color(.black))
      }
    }
  }
}

/// Tiny SVG path parser for the avatar path data (only M, l and z appear).
private func dsBotSVGPath(_ d: String) -> Path {
  var path = Path()
  var tokens: [String] = []
  var num = ""
  for ch in d {
    if ch.isLetter {
      if !num.isEmpty { tokens.append(num); num = "" }
      tokens.append(String(ch))
    } else if ch == " " || ch == "," {
      if !num.isEmpty { tokens.append(num); num = "" }
    } else if (ch == "-" || ch == "+") && !num.isEmpty {
      tokens.append(num)
      num = String(ch)
    } else if ch == "." && num.contains(".") {
      tokens.append(num)
      num = "."
    } else {
      num.append(ch)
    }
  }
  if !num.isEmpty { tokens.append(num) }

  var i = 0
  var command = "M"
  var point = CGPoint.zero
  var start = CGPoint.zero
  while i < tokens.count {
    let token = tokens[i]
    if token.count == 1, let first = token.first, first.isLetter {
      command = String(first)
      i += 1
      if command == "z" || command == "Z" {
        path.closeSubpath()
        point = start
      }
      continue
    }
    guard i + 1 < tokens.count, let x = Double(tokens[i]), let y = Double(tokens[i + 1]) else { i += 1; continue }
    let dx = CGFloat(x), dy = CGFloat(y)
    switch command {
    case "M", "L":
      point = CGPoint(x: dx, y: dy)
      if command == "M" { start = point; path.move(to: point); command = "L" } else { path.addLine(to: point) }
    case "m", "l":
      point = CGPoint(x: point.x + dx, y: point.y + dy)
      if command == "m" { start = point; path.move(to: point); command = "l" } else { path.addLine(to: point) }
    default:
      i += 2
      continue
    }
    i += 2
  }
  return path
}

@available(iOS 16.2, *)
private struct DsBotPrivacyCharacterGlyph: View {
  let character: String
  let accent: Color
  let size: CGFloat
  var colorHex: String? = nil
  let allowPreview: Bool

  var body: some View {
    if allowPreview {
      Inner(character: character, accent: accent, size: size, colorHex: colorHex)
        .privacySensitive()
    } else {
      DsBotMarkBadge(accent: accent, size: size)
    }
  }

  private struct Inner: View {
    let character: String
    let accent: Color
    let size: CGFloat
    let colorHex: String?
    @Environment(\.redactionReasons) private var reasons

    var body: some View {
      if reasons.contains(.privacy) {
        DsBotMarkBadge(accent: accent, size: size).unredacted()
      } else {
        DsBotCharacterGlyph(character: character, accent: accent, size: size, colorHex: colorHex)
      }
    }
  }
}

@available(iOS 16.2, *)
private struct DsBotIslandTime: View {
  let state: DsBotLiveAttributes.ContentState
  let isStale: Bool
  let accent: Color
  var size: CGFloat = 14

  var body: some View {
    if state.kind == "waiting" {
      EmptyView()
    } else if isStale && state.isRunning {
      Image(systemName: "pause.fill")
        .font(.system(size: size * 0.72, weight: .semibold))
        .foregroundStyle(Color.white.opacity(0.55))
        .accessibilityLabel(state.staleLabel)
    } else if state.kind == "done" || state.kind == "failed" {
      Image(systemName: state.kind == "done" ? "checkmark" : "exclamationmark.triangle.fill")
        .font(.system(size: size, weight: .semibold))
        .foregroundStyle(accent)
    } else if let since = state.sinceDate {
      let now = Date()
      let elapsed = now.timeIntervalSince(since)
      if elapsed >= -60, elapsed < 43_200 {
        let clamped = min(since, now)
        Text(timerInterval: clamped...Date.distantFuture, countsDown: false)
          .font(.system(size: size, weight: .bold, design: .rounded))
          .monospacedDigit()
          .foregroundStyle(accent)
          .lineLimit(1)
          .frame(maxWidth: max(68, size * 3), alignment: .trailing)
      }
    }
  }
}

@available(iOS 16.2, *)
private struct DsBotIslandCompactTrailing: View {
  let state: DsBotLiveAttributes.ContentState
  let isStale: Bool
  let accent: Color

  var body: some View {
    if isStale && state.isRunning {
      Image(systemName: "pause.fill")
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(Color.white.opacity(0.55))
        .accessibilityLabel(state.staleLabel)
    } else if state.kind == "waiting" {
      Text("\(max(1, state.badgeCount + 1))")
        .font(.system(size: 14, weight: .bold, design: .rounded))
        .monospacedDigit()
        .foregroundStyle(accent)
    } else if state.isRunning, let since = state.sinceDate {
      let now = Date()
      let clamped = min(since, now)
      Text(timerInterval: clamped...Date.distantFuture, countsDown: false)
        .font(.system(size: 12, weight: .semibold, design: .rounded))
        .monospacedDigit()
        .foregroundStyle(accent)
        .lineLimit(1)
        .minimumScaleFactor(0.8)
        .frame(maxWidth: 46, alignment: .trailing)
    } else if state.isEnding {
      // The leading glyph already carries the done/failed mark.
      EmptyView()
    } else {
      Image(systemName: DsBotGlyph.stageSymbol(state.stage ?? state.kind))
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(accent)
    }
  }
}

/// Compact/minimal presentation glyph: the current step (thinking, command, ...),
/// not the Bot's avatar.
@available(iOS 16.2, *)
private struct DsBotIslandStatusGlyph: View {
  let state: DsBotLiveAttributes.ContentState
  let accent: Color

  var body: some View {
    Image(systemName: DsBotGlyph.stageSymbol(state.stage ?? state.kind))
      .font(.system(size: 15, weight: .semibold))
      .foregroundStyle(accent)
      .frame(width: 22, height: 22)
  }
}

@available(iOS 16.2, *)
private struct DsBotIslandExpandedBody: View {
  let state: DsBotLiveAttributes.ContentState
  let isStale: Bool
  let accent: Color

  var body: some View {
    if state.kind == "waiting" {
      DsBotIslandWaitingBody(state: state, isStale: isStale, accent: accent)
    } else {
      DsBotIslandStageBody(state: state, isStale: isStale, accent: accent)
    }
  }
}

@available(iOS 16.2, *)
private struct DsBotIslandStageBody: View {
  let state: DsBotLiveAttributes.ContentState
  let isStale: Bool
  let accent: Color

  var body: some View {
    let stage = state.stage ?? state.kind
    let staleRunning = isStale && state.isRunning
    let title = state.title.isEmpty ? "DS Bot" : state.title
    let label: String = {
      if let value = state.stageLabel, !value.isEmpty { return value }
      return state.chip
    }()
    let detail = state.resolvedDetail(isStale: isStale, privacyRedacted: false)
    let safeDetail = state.resolvedDetail(isStale: isStale, privacyRedacted: true)
    let showDetail = (!detail.isEmpty && detail != label) || (!safeDetail.isEmpty && safeDetail != label)
    let steps = state.steps ?? []

    VStack(alignment: .leading, spacing: 5) {
      HStack(spacing: 6) {
        DsBotPrivacyCharacterGlyph(
          character: state.character,
          accent: accent,
          size: 22,
          colorHex: state.avatarColor,
          allowPreview: state.preview
        )
        DsBotPrivacyText(sensitive: title, fallback: "DS Bot", allowPreview: state.preview)
          .font(.system(size: 16, weight: .semibold))
          .foregroundStyle(Color.white)
          .lineLimit(1)
          .minimumScaleFactor(0.8)
        Rectangle().fill(Color.white.opacity(0.18)).frame(width: 1, height: 13)
        HStack(spacing: 4) {
          Image(systemName: staleRunning ? "pause.fill" : DsBotGlyph.stageSymbol(stage))
            .font(.system(size: 11, weight: .semibold))
          Text(label)
            .font(.system(size: 13, weight: .semibold))
            .lineLimit(1)
        }
        .foregroundStyle(accent)
        .opacity(staleRunning ? 0.65 : 1.0)
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(Capsule().fill(accent.opacity(0.16)))
        Spacer(minLength: 2)
        DsBotIslandTime(state: state, isStale: isStale, accent: accent, size: 22)
      }
      if steps.count > 1 {
        DsBotStepRail(steps: steps, accent: accent)
      }
      if showDetail || state.badgeCount > 0 {
        HStack(spacing: 6) {
          if showDetail {
            DsBotPrivacyText(sensitive: detail, fallback: safeDetail, allowPreview: state.preview)
              .font(.system(size: 12.5))
              .foregroundStyle(Color.white.opacity(0.55))
              .lineLimit(1)
          }
          Spacer(minLength: 4)
          if state.badgeCount > 0, let others = state.othersText, !others.isEmpty {
            Text(others)
              .font(.system(size: 11, weight: .semibold))
              .foregroundStyle(accent.opacity(0.92))
              .lineLimit(1)
          }
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.bottom, 14)
  }
}

@available(iOS 16.2, *)
private struct DsBotIslandWaitingLeadRow: View {
  let state: DsBotLiveAttributes.ContentState
  let accent: Color

  var body: some View {
    if state.preview {
      Inner(state: state, accent: accent)
        .privacySensitive()
    } else {
      RedactedRow(state: state, accent: accent)
    }
  }

  private struct RedactedRow: View {
    let state: DsBotLiveAttributes.ContentState
    let accent: Color

    var body: some View {
      let fallback = {
        if let stage = state.stageLabel, !stage.isEmpty { return stage }
        if !state.publicText.isEmpty { return state.publicText }
        return state.chip
      }()
      HStack(spacing: 5) {
        DsBotMarkBadge(accent: accent, size: 18)
        if !fallback.isEmpty {
          Text(fallback)
            .font(.system(size: 12.5))
            .foregroundStyle(Color.white.opacity(0.8))
            .lineLimit(1)
        }
        Spacer(minLength: 2)
        Image(systemName: "chevron.right")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(Color.white.opacity(0.3))
      }
    }
  }

  private struct Inner: View {
    let state: DsBotLiveAttributes.ContentState
    let accent: Color
    @Environment(\.redactionReasons) private var reasons

    var body: some View {
      if reasons.contains(.privacy) {
        RedactedRow(state: state, accent: accent).unredacted()
      } else {
        let leadName = state.leadName ?? ""
        let leadText = state.leadText ?? state.stageLabel ?? ""
        HStack(spacing: 5) {
          DsBotCharacterGlyph(character: state.character, accent: accent, size: 18, colorHex: state.avatarColor)
          if !leadName.isEmpty {
            Text(leadName)
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(Color.white)
              .lineLimit(1)
          }
          if !leadName.isEmpty && !leadText.isEmpty {
            Rectangle().fill(Color.white.opacity(0.18)).frame(width: 1, height: 12)
          }
          if !leadText.isEmpty {
            Text(leadText)
              .font(.system(size: 12.5))
              .foregroundStyle(Color.white.opacity(0.8))
              .lineLimit(1)
          }
          Spacer(minLength: 2)
          Image(systemName: "chevron.right")
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(Color.white.opacity(0.3))
        }
      }
    }
  }
}

@available(iOS 16.2, *)
private struct DsBotIslandWaitingBody: View {
  let state: DsBotLiveAttributes.ContentState
  let isStale: Bool
  let accent: Color

  var body: some View {
    let count = max(1, state.badgeCount + 1)
    let groups = state.waitGroups ?? []
    let suffix = (state.waitSuffix?.isEmpty == false) ? state.waitSuffix! : state.chip

    VStack(alignment: .leading, spacing: 5) {
      HStack(alignment: .firstTextBaseline, spacing: 5) {
        Text("\(count)")
          .font(.system(size: 28, weight: .heavy, design: .rounded))
          .monospacedDigit()
          .foregroundStyle(accent)
        Text(suffix)
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(Color.white)
          .lineLimit(1)
        Spacer(minLength: 4)
        if let bots = state.waitBotsText, !bots.isEmpty {
          Text(bots)
            .font(.system(size: 11))
            .foregroundStyle(Color.white.opacity(0.5))
            .lineLimit(1)
        }
      }
      if groups.count > 1 {
        HStack(spacing: 5) {
          ForEach(Array(groups.enumerated()), id: \.offset) { _, group in
            HStack(spacing: 3) {
              Image(systemName: DsBotGlyph.waitKindSymbol(group.kind))
                .font(.system(size: 9.5, weight: .bold))
              Text("\(group.count)")
                .font(.system(size: 12, weight: .bold, design: .rounded))
                .monospacedDigit()
              Text(group.label)
                .font(.system(size: 11.5, weight: .semibold))
                .lineLimit(1)
            }
            .foregroundStyle(accent)
            .padding(.horizontal, 7)
            .padding(.vertical, 4)
            .background(Capsule().fill(accent.opacity(0.14)))
          }
          Spacer(minLength: 0)
        }
      }
      DsBotIslandWaitingLeadRow(state: state, accent: accent)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.bottom, 4)
  }
}

@available(iOS 16.2, *)
private struct DsBotStepRail: View {
  let steps: [String]
  let accent: Color

  var body: some View {
    if steps.count > 1 {
      HStack(spacing: 3) {
        ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
          if index > 0 {
            Capsule().fill(Color.white.opacity(0.18)).frame(width: 5, height: 1.5)
          }
          ZStack {
            Circle().fill(index == steps.count - 1 ? accent : Color.white.opacity(0.10))
            Image(systemName: DsBotGlyph.stageSymbol(step))
              .font(.system(size: 6.5, weight: .bold))
              .foregroundStyle(index == steps.count - 1 ? Color.black.opacity(0.78) : Color.white.opacity(0.55))
          }
          .frame(width: 13, height: 13)
        }
      }
    }
  }
}

private enum DsBotGlyph {
  private static let characterCandidates: [String: [String]] = [
    "whale": ["fish.fill"],
    "star": ["star.fill"],
    "moon": ["moon.fill"],
    "cloud": ["cloud.fill"],
    "spark": ["sparkles"],
    "bear": ["teddybear.fill", "pawprint.fill"],
    "puppy": ["dog.fill", "pawprint.fill"],
    "kitty": ["cat.fill", "pawprint.fill"],
    "bunny": ["rabbit.fill", "hare.fill", "pawprint.fill"],
    "octopus": ["octopus.fill", "aqi.medium"],
    "sprout": ["leaf.fill"],
    "bloom": ["camera.macro", "seal.fill"],
    "acorn": ["leaf.fill"],
    "squircle": ["app.fill"],
    "gumdrop": ["drop.fill"],
    "peanut": ["peanut", "capsule.fill"],
    "saucer": ["flying.saucer.fill", "circle.circle.fill"],
    "beacon": ["light.beacon.max.fill", "lightbulb.fill"],
    "pebbles": ["circle.grid.2x2.fill"],
    "plus": ["plus"],
    "magnet": ["magnet"],
    "ring": ["circle.inset.filled"],
    "gem": ["diamond.fill"],
    "room": ["person.2.fill"],
    "agent": ["sparkle"],
    "inbox": ["tray.full.fill"],
    "bot": ["fish.fill"],
  ]

  private static let stageCandidates: [String: [String]] = [
    "thinking": ["brain", "brain.head.profile", "ellipsis.bubble"],
    "search": ["magnifyingglass"],
    "browse": ["safari", "globe"],
    "command": ["terminal.fill", "terminal", "chevron.left.forwardslash.chevron.right"],
    "read": ["doc.text", "doc.text.fill"],
    "write": ["square.and.pencil", "pencil.line", "pencil"],
    "memory": ["archivebox", "archivebox.fill"],
    "send": ["paperplane.fill", "paperplane"],
    "waiting": ["hand.raised.fill", "hourglass"],
    "done": ["checkmark", "checkmark.circle.fill"],
    "failed": ["exclamationmark.triangle.fill", "exclamationmark.triangle"],
    "working": ["bolt.fill", "circle.fill"],
  ]

  private static let waitKindCandidates: [String: [String]] = [
    "approval": ["hand.raised.fill", "checkmark.seal.fill"],
    "question": ["questionmark.bubble.fill", "questionmark.circle.fill"],
    "secret": ["key.fill"],
    "connector": ["link", "plug"],
    "handoff": ["safari.fill", "globe"],
    "view": ["doc.text.fill", "rectangle.on.rectangle"],
    "blocked": ["exclamationmark.triangle.fill"],
    "mail": ["envelope.fill"],
    "other": ["ellipsis"],
  ]

  static func waitKindSymbol(_ kind: String) -> String {
    for name in waitKindCandidates[kind] ?? [] where UIImage(systemName: name) != nil {
      return name
    }
    return "ellipsis"
  }

  static func characterSymbol(_ character: String) -> String {
    for name in characterCandidates[character] ?? [] where UIImage(systemName: name) != nil {
      return name
    }
    return "fish.fill"
  }

  static func stageSymbol(_ stage: String?) -> String {
    for name in stageCandidates[stage ?? ""] ?? [] where UIImage(systemName: name) != nil {
      return name
    }
    return "circle.fill"
  }
}

// MARK: - Lock Screen

@available(iOS 16.2, *)
private struct DsBotLockScreenView: View {
  let state: DsBotLiveAttributes.ContentState
  let isStale: Bool

  var body: some View {
    let accent = DsBotTone.accent(for: state, dark: true)
    let heading = state.title.isEmpty ? "DS Bot" : state.title
    let detail = state.resolvedDetail(isStale: isStale, privacyRedacted: false)
    let safeDetail = state.resolvedDetail(isStale: isStale, privacyRedacted: true)

    HStack(alignment: .center, spacing: 12) {
      DsBotMarkBadge(accent: accent, size: 42)
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 6) {
          DsBotPrivacyText(sensitive: heading, fallback: "DS Bot", allowPreview: state.preview)
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(Color.white)
            .lineLimit(1)
          if state.badgeCount > 0 {
            Text("+\(state.badgeCount)")
              .font(.system(size: 11, weight: .semibold, design: .rounded))
              .monospacedDigit()
              .foregroundStyle(Color.white.opacity(0.88))
              .padding(.horizontal, 5)
              .padding(.vertical, 1)
              .background(Capsule().fill(accent.opacity(0.28)))
              .privacySensitive()
          }
        }
        DsBotPrivacyText(sensitive: detail, fallback: safeDetail, allowPreview: state.preview)
          .font(.system(size: 13))
          .foregroundStyle(Color.white.opacity(0.76))
          .lineLimit(2)
      }
      .frame(maxWidth: .infinity, alignment: .leading)

      VStack(alignment: .trailing, spacing: 5) {
        DsBotElapsedView(state: state, isStale: isStale, dark: true, fontSize: 16, compact: false)
        if isStale && state.isRunning {
          HStack(spacing: 4) {
            Image(systemName: "pause.fill")
              .font(.system(size: 9, weight: .semibold))
            if !state.chip.isEmpty {
              Text(state.chip)
                .font(.system(size: 11, weight: .semibold))
                .lineLimit(1)
            }
          }
          .foregroundStyle(accent)
          .padding(.horizontal, 7)
          .padding(.vertical, 2)
          .background(Capsule().fill(accent.opacity(0.20)))
        } else if !state.chip.isEmpty {
          Text(state.chip)
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(accent)
            .lineLimit(1)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(Capsule().fill(accent.opacity(0.20)))
        }
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 14)
  }
}
