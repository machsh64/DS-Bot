const assert = require('node:assert/strict')
const { existsSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const { test } = require('node:test')
const {
  KOTLIN_FILES,
  REQUIRED_PERMISSIONS,
  patchManifest,
} = require('./android-native.js')
const {
  APP_NATIVE_FILES,
  WIDGET_BUNDLE_SUFFIX,
  WIDGET_DEPLOYMENT_TARGET,
  WIDGET_FRAMEWORKS,
  WIDGET_SWIFT_FILES,
  WIDGET_TARGET_NAME,
  patchInfoPlist,
  patchXcodeProject,
} = require('./ios-live-activity.js')

function createSampleXcodeProject() {
  let seq = 1
  const generateUuid = () => `AABBCCDD000000000000${String(seq++).padStart(4, '0')}`
  const objects = {
    PBXBuildFile: {},
    PBXFileReference: {
      APP0001: {
        isa: 'PBXFileReference',
        explicitFileType: 'wrapper.application',
        includeInIndex: 0,
        path: 'DSBot.app',
        sourceTree: 'BUILT_PRODUCTS_DIR',
      },
      APP0001_comment: 'DSBot.app',
    },
    PBXFrameworksBuildPhase: {
      FRAME001: {
        isa: 'PBXFrameworksBuildPhase',
        buildActionMask: 2147483647,
        files: [],
        runOnlyForDeploymentPostprocessing: 0,
      },
      FRAME001_comment: 'Frameworks',
    },
    PBXGroup: {
      ROOT001: {
        isa: 'PBXGroup',
        children: [
          { value: 'MAIN001', comment: 'DSBot' },
          { value: 'PROD001', comment: 'Products' },
          { value: 'FGRP001', comment: 'Frameworks' },
        ],
        sourceTree: '"<group>"',
      },
      MAIN001: {
        isa: 'PBXGroup',
        children: [],
        name: 'DSBot',
        path: 'DSBot',
        sourceTree: '"<group>"',
      },
      PROD001: {
        isa: 'PBXGroup',
        children: [{ value: 'APP0001', comment: 'DSBot.app' }],
        name: 'Products',
        sourceTree: '"<group>"',
      },
      FGRP001: {
        isa: 'PBXGroup',
        children: [],
        name: 'Frameworks',
        sourceTree: '"<group>"',
      },
    },
    PBXNativeTarget: {
      TARGET01: {
        isa: 'PBXNativeTarget',
        buildConfigurationList: 'CLIST01',
        buildPhases: [
          { value: 'SRC0001', comment: 'Sources' },
          { value: 'FRAME001', comment: 'Frameworks' },
          { value: 'RES0001', comment: 'Resources' },
          { value: 'SH0001', comment: 'Bundle React Native code and images' },
        ],
        buildRules: [],
        dependencies: [],
        name: 'DSBot',
        productName: 'DSBot',
        productReference: 'APP0001',
        productType: '"com.apple.product-type.application"',
      },
      TARGET01_comment: 'DSBot',
    },
    PBXProject: {
      PROJ001: {
        isa: 'PBXProject',
        attributes: { TargetAttributes: { TARGET01: { CreatedOnToolsVersion: '15.0' } } },
        mainGroup: 'ROOT001',
        targets: [{ value: 'TARGET01', comment: 'DSBot' }],
      },
      PROJ001_comment: 'Project object',
    },
    PBXResourcesBuildPhase: {
      RES0001: {
        isa: 'PBXResourcesBuildPhase',
        buildActionMask: 2147483647,
        files: [],
        runOnlyForDeploymentPostprocessing: 0,
      },
      RES0001_comment: 'Resources',
    },
    PBXShellScriptBuildPhase: {
      SH0001: {
        isa: 'PBXShellScriptBuildPhase',
        buildActionMask: 2147483647,
        files: [],
        name: '"Bundle React Native code and images"',
        runOnlyForDeploymentPostprocessing: 0,
      },
      SH0001_comment: 'Bundle React Native code and images',
    },
    PBXSourcesBuildPhase: {
      SRC0001: {
        isa: 'PBXSourcesBuildPhase',
        buildActionMask: 2147483647,
        files: [],
        runOnlyForDeploymentPostprocessing: 0,
      },
      SRC0001_comment: 'Sources',
    },
    XCBuildConfiguration: {},
    XCConfigurationList: {},
  }
  return {
    generateUuid,
    hash: { project: { objects } },
  }
}

test('android-native plugin wires all Live Activity Kotlin files, permissions, and Wire Contract A methods', () => {
  const androidDir = join(__dirname, 'android-native')
  for (const file of KOTLIN_FILES) {
    assert.equal(existsSync(join(androidDir, file)), true, `missing Kotlin file: ${file}`)
  }
  for (const file of ['DsBotVendorInfo.kt', 'DsBotLiveContent.kt', 'DsBotXiaomiFocus.kt', 'DsBotLiveActivity.kt']) {
    assert.ok(KOTLIN_FILES.includes(file), `KOTLIN_FILES missing ${file}`)
  }
  assert.ok(REQUIRED_PERMISSIONS.includes('android.permission.POST_PROMOTED_NOTIFICATIONS'))

  const manifest = patchManifest({
    manifest: {
      'uses-permission': [],
      application: [{ $: { 'android:name': '.MainApplication' } }],
    },
  })
  const perms = manifest.manifest['uses-permission'].map(entry => entry.$['android:name'])
  assert.ok(perms.includes('android.permission.POST_PROMOTED_NOTIFICATIONS'))

  const moduleSrc = readFileSync(join(androidDir, 'DsBotNotificationsModule.kt'), 'utf8')
  for (const method of [
    'fun updateLiveActivity(payloadJson: String, promise: Promise)',
    'fun getLiveActivityStatus(fresh: Boolean, promise: Promise)',
    'fun openLiveActivitySettings(promise: Promise)',
    'fun clearLiveActivity(promise: Promise)',
    'fun refreshNotificationChannels(locale: String, promise: Promise)',
  ]) {
    assert.ok(moduleSrc.includes(method), `DsBotNotificationsModule.kt missing ${method}`)
  }

  const helperSrc = readFileSync(join(androidDir, 'DsBotNotifyHelper.kt'), 'utf8')
  assert.match(helperSrc, /const val CHANNEL_LIVE = "dsbot_live"/)
  assert.match(helperSrc, /const val LIVE_NOTIFICATION_ID = 4101/)
  assert.match(helperSrc, /const val BG_NOTIFICATION_ID = 4100/)

  const contentSrc = readFileSync(join(androidDir, 'DsBotLiveContent.kt'), 'utf8')
  assert.match(contentSrc, /val forceRefresh: Boolean = false/)
  assert.match(contentSrc, /json\.optBoolean\("forceRefresh",\s*false\)/)

  const liveSrc = readFileSync(join(androidDir, 'DsBotLiveActivity.kt'), 'utf8')
  assert.match(liveSrc, /const val EXTRA_REQUEST_PROMOTED_ONGOING = "android\.requestPromotedOngoing"/)
  assert.match(liveSrc, /const val ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS = "android\.settings\.APP_NOTIFICATION_PROMOTION_SETTINGS"/)
  assert.match(liveSrc, /Notification\.ProgressStyle/)
  assert.match(liveSrc, /hasPromotableCharacteristics\(\)/)
  assert.match(liveSrc, /setShortCriticalText/)
  assert.match(liveSrc, /VISIBILITY_PRIVATE/)
  assert.match(liveSrc, /setPublicVersion/)
  assert.match(liveSrc, /parsed\.forceRefresh/)
  assert.match(liveSrc, /DsBotXiaomiFocus\.allowed\(ctx,\s*fresh = force\)/)
  assert.match(liveSrc, /if \(!force && content == shownContent && posted\) return/)
  assert.match(liveSrc, /DsBotXiaomiFocus\.invalidate\(\)\s+handler\.post \{\s+shownContent = null/)
  assert.doesNotMatch(liveSrc, /BG_NOTIFICATION_ID|CHANNEL_BACKGROUND/)

  const focusSrc = readFileSync(join(androidDir, 'DsBotXiaomiFocus.kt'), 'utf8')
  assert.match(focusSrc, /"miui\.focus\.param"/)
  assert.match(focusSrc, /"miui\.focus\.pics"/)
  assert.match(focusSrc, /"notification_focus_protocol"/)
  assert.match(focusSrc, /"canShowFocus"/)
  assert.match(focusSrc, /"dsbot_live"/)
  assert.match(focusSrc, /isKeyguardLocked/)
  assert.match(focusSrc, /3072/)

  const vendorSrc = readFileSync(join(androidDir, 'DsBotVendorInfo.kt'), 'utf8')
  for (const vendor of ['oppo', 'oneplus', 'realme', 'xiaomi', 'redmi', 'poco', 'honor', 'hihonor', 'vivo', 'iqoo', 'samsung', 'meizu', 'google']) {
    assert.ok(vendorSrc.includes(`"${vendor}"`), `DsBotVendorInfo.kt missing vendor token ${vendor}`)
  }
})

test('ios-live-activity plugin patches Info.plist and Xcode project idempotently with full Widget Extension wiring', () => {
  const iosDir = join(__dirname, 'ios-native')
  for (const file of [...new Set([...APP_NATIVE_FILES, ...WIDGET_SWIFT_FILES, 'WidgetInfo.plist'])]) {
    assert.equal(existsSync(join(iosDir, file)), true, `missing iOS file: ${file}`)
  }

  const plist = patchInfoPlist({ CFBundleLocalizations: ['en', 'zh-Hans'] })
  assert.equal(plist.NSSupportsLiveActivities, true)
  assert.equal(plist.NSSupportsLiveActivitiesFrequentUpdates, true)
  assert.deepEqual(plist.CFBundleLocalizations, ['en', 'zh-Hans'])

  const project = createSampleXcodeProject()
  const opts = {
    bundleIdentifier: 'io.github.fei2411.dsbot',
    version: '0.4.13',
    buildNumber: '0.4.13-rc.1',
    appleTeamId: 'ABCDE12345',
  }
  patchXcodeProject(project, opts)

  const objects = project.hash.project.objects
  const mainTarget = objects.PBXNativeTarget.TARGET01
  const mainSources = objects.PBXSourcesBuildPhase.SRC0001
  assert.equal(mainSources.files.length, APP_NATIVE_FILES.length)
  assert.equal(objects.PBXGroup.MAIN001.children.length, APP_NATIVE_FILES.length)
  for (const child of objects.PBXGroup.MAIN001.children) {
    const ref = objects.PBXFileReference[child.value]
    assert.ok(!String(ref.path).includes('DSBot/'), `main group already has path=DSBot; file path must not double-prefix: ${ref.path}`)
  }

  // Main target links weak ActivityKit.framework.
  const mainFrameFiles = objects.PBXFrameworksBuildPhase.FRAME001.files
  assert.equal(mainFrameFiles.length, 1)
  assert.deepEqual(objects.PBXBuildFile[mainFrameFiles[0].value].settings, { ATTRIBUTES: ['Weak'] })

  // Widget extension target exists with matching bundle ID, version, buildNumber, teamId, and no App Groups.
  const widgetTargetEntry = Object.entries(objects.PBXNativeTarget)
    .find(([k, v]) => !k.endsWith('_comment') && v.name === WIDGET_TARGET_NAME)
  assert.ok(widgetTargetEntry, 'widget target missing')
  const [widgetUuid, widgetTarget] = widgetTargetEntry
  assert.equal(widgetTarget.productType, '"com.apple.product-type.app-extension"')

  const configList = objects.XCConfigurationList[widgetTarget.buildConfigurationList]
  assert.equal(configList.buildConfigurations.length, 2)
  for (const ref of configList.buildConfigurations) {
    const settings = objects.XCBuildConfiguration[ref.value].buildSettings
    assert.equal(settings.PRODUCT_BUNDLE_IDENTIFIER, `io.github.fei2411.dsbot.${WIDGET_BUNDLE_SUFFIX}`)
    assert.equal(settings.IPHONEOS_DEPLOYMENT_TARGET, WIDGET_DEPLOYMENT_TARGET)
    assert.equal(settings.SWIFT_VERSION, '5.0')
    assert.equal(settings.APPLICATION_EXTENSION_API_ONLY, 'YES')
    assert.equal(settings.SKIP_INSTALL, 'YES')
    assert.equal(settings.GENERATE_INFOPLIST_FILE, 'NO')
    assert.equal(settings.CODE_SIGN_STYLE, 'Automatic')
    assert.equal(settings.MARKETING_VERSION, '0.4.13')
    assert.equal(settings.CURRENT_PROJECT_VERSION, '"0.4.13-rc.1"')
    assert.equal(settings.DEVELOPMENT_TEAM, 'ABCDE12345')
    assert.equal(settings.INFOPLIST_FILE, `"${WIDGET_TARGET_NAME}/Info.plist"`)
    assert.equal(settings.CODE_SIGN_ENTITLEMENTS, undefined)
  }

  // Widget target has all 3 Swift sources and 3 frameworks.
  const widgetSourcesRef = widgetTarget.buildPhases.find(p => objects.PBXSourcesBuildPhase[p.value])
  assert.equal(objects.PBXSourcesBuildPhase[widgetSourcesRef.value].files.length, WIDGET_SWIFT_FILES.length)
  const widgetFrameworksRef = widgetTarget.buildPhases.find(p => objects.PBXFrameworksBuildPhase[p.value])
  assert.equal(objects.PBXFrameworksBuildPhase[widgetFrameworksRef.value].files.length, WIDGET_FRAMEWORKS.length)

  // Main target depends on widget target and embeds .appex in dstSubfolderSpec=13.
  assert.equal(mainTarget.dependencies.length, 1)
  assert.equal(objects.PBXTargetDependency[mainTarget.dependencies[0].value].target, widgetUuid)
  const embedPhaseIdx = mainTarget.buildPhases.findIndex(p => objects.PBXCopyFilesBuildPhase?.[p.value]?.dstSubfolderSpec === 13)
  assert.ok(embedPhaseIdx >= 0, 'Embed Foundation Extensions phase missing')
  const embedPhaseRef = mainTarget.buildPhases[embedPhaseIdx]
  const resIdx = mainTarget.buildPhases.findIndex(p => p.value === 'RES0001')
  const shIdx = mainTarget.buildPhases.findIndex(p => p.value === 'SH0001')
  assert.equal(embedPhaseIdx, resIdx + 1, 'Embed Foundation Extensions must sit right after Copy Bundle Resources')
  assert.ok(embedPhaseIdx < shIdx, 'Embed Foundation Extensions must precede React Native shell script phases')
  assert.equal(objects.PBXCopyFilesBuildPhase[embedPhaseRef.value].files.length, 1)

  // Re-running patchXcodeProject without appleTeamId is idempotent and clears DEVELOPMENT_TEAM cleanly.
  patchXcodeProject(project, { ...opts, version: '0.4.14', buildNumber: '0.4.14', appleTeamId: '' })
  assert.equal(Object.keys(objects.PBXNativeTarget).filter(k => !k.endsWith('_comment')).length, 2)
  assert.equal(mainSources.files.length, APP_NATIVE_FILES.length)
  assert.equal(mainTarget.dependencies.length, 1)
  assert.equal(objects.PBXCopyFilesBuildPhase[embedPhaseRef.value].files.length, 1)
  assert.equal(objects.PBXSourcesBuildPhase[widgetSourcesRef.value].files.length, WIDGET_SWIFT_FILES.length)
  assert.equal(objects.PBXFrameworksBuildPhase[widgetFrameworksRef.value].files.length, WIDGET_FRAMEWORKS.length)
  for (const ref of configList.buildConfigurations) {
    const settings = objects.XCBuildConfiguration[ref.value].buildSettings
    assert.equal(settings.MARKETING_VERSION, '0.4.14')
    assert.equal(settings.CURRENT_PROJECT_VERSION, '0.4.14')
    assert.equal(settings.DEVELOPMENT_TEAM, undefined)
  }
})

test('iOS Swift and Objective-C bridge files implement full Wire Contract A without App Groups or third-party logos', () => {
  const iosDir = join(__dirname, 'ios-native')
  const swiftBridge = readFileSync(join(iosDir, 'DsBotLiveActivityModule.swift'), 'utf8')
  const objcBridge = readFileSync(join(iosDir, 'DsBotLiveActivityModule.m'), 'utf8')
  const sharedSwift = readFileSync(join(iosDir, 'DsBotLiveActivityShared.swift'), 'utf8')
  const widgetSwift = readFileSync(join(iosDir, 'DsBotLiveActivityWidget.swift'), 'utf8')
  const widgetPlist = readFileSync(join(iosDir, 'WidgetInfo.plist'), 'utf8')

  const requiredWireMethods = [
    'updateLiveActivity',
    'getLiveActivityStatus',
    'openLiveActivitySettings',
    'clearLiveActivity',
    'getNotificationPermission',
    'requestNotificationPermission',
    'notifyLocal',
    'cancelLocalNotifications',
    'clearBadge',
  ]
  for (const method of requiredWireMethods) {
    assert.match(objcBridge, new RegExp(`RCT_EXTERN_METHOD\\(${method}:`), `DsBotLiveActivityModule.m missing ${method}`)
    assert.match(swiftBridge, new RegExp(`func ${method}\\(`), `DsBotLiveActivityModule.swift missing ${method}`)
  }

  assert.match(objcBridge, /RCT_EXTERN_MODULE\(DsBotLiveActivity,\s*NSObject\)/)
  assert.match(swiftBridge, /@objc\(DsBotLiveActivity\)/)
  assert.match(swiftBridge, /func requiresMainQueueSetup\(\) -> Bool \{\s*return true\s*\}/)
  assert.match(swiftBridge, /if Thread\.isMainThread \{/)
  // Never reference @objc optional UNUserNotificationCenterDelegate methods as unapplied closures.
  assert.doesNotMatch(swiftBridge, /fallback\.userNotificationCenter\(_:/)
  assert.match(swiftBridge, /fallback\.userNotificationCenter\?\(center,\s*willPresent:/)
  assert.match(swiftBridge, /fallback\.userNotificationCenter\?\(center,\s*didReceive:/)
  assert.match(swiftBridge, /UIApplication\.didEnterBackgroundNotification/)
  assert.match(swiftBridge, /let forceRefresh = raw\["forceRefresh"\] as\? Bool == true/)
  assert.match(swiftBridge, /if !forceRefresh && existing\.activityState == \.active && existing\.content\.state == nextState/)
  // Avoid `import React` in Swift so static-library CocoaPods builds never fail.
  assert.doesNotMatch(swiftBridge, /^\s*import\s+React\b/m)
  assert.match(swiftBridge, /hiddenPreviewsBodyPlaceholder/)
  assert.match(swiftBridge, /\.timeSensitive/)
  assert.match(swiftBridge, /removeDeliveredNotifications/)
  assert.match(swiftBridge, /state\.isRunning \? Date\(\)\.addingTimeInterval/)

  assert.match(sharedSwift, /var isRunning: Bool \{ kind == "running" \}/)
  assert.match(sharedSwift, /var isWaiting: Bool \{ kind == "waiting" \}/)
  assert.match(widgetSwift, /privacySensitive/)
  assert.match(widgetSwift, /widgetURL/)
  const lockScreenSection = widgetSwift.slice(widgetSwift.indexOf('private struct DsBotLockScreenView'))
  assert.doesNotMatch(lockScreenSection, /state\.staleLabel/, 'Lock Screen view must not repeat state.staleLabel in the trailing pill')
  assert.doesNotMatch(widgetSwift, new RegExp(`${['Whale', 'Logo'].join('')}|com\\.apple\\.security\\.application-groups`))
  // Expanded island views must preserve privacy redaction and stale timer handling without dead legacy subviews.
  const islandStageSection = widgetSwift.slice(
    widgetSwift.indexOf('private struct DsBotIslandStageBody'),
    widgetSwift.indexOf('private struct DsBotIslandWaitingLeadRow'),
  )
  assert.match(islandStageSection, /DsBotPrivacyText\(sensitive: title, fallback: "DS Bot", allowPreview: state\.preview\)/)
  assert.match(islandStageSection, /DsBotPrivacyText\(sensitive: detail, fallback: safeDetail, allowPreview: state\.preview\)/)
  assert.match(islandStageSection, /DsBotIslandTime\(state: state, isStale: isStale/)
  const islandTimeSection = widgetSwift.slice(
    widgetSwift.indexOf('private struct DsBotIslandTime'),
    widgetSwift.indexOf('private struct DsBotIslandCompactTrailing'),
  )
  assert.match(islandTimeSection, /else if isStale && state\.isRunning/)
  assert.match(islandTimeSection, /let clamped = min\(since, now\)/)
  for (const deadView of ['DsBotCompactTrailingView', 'DsBotMinimalView', 'DsBotExpandedCenterView', 'DsBotExpandedBottomView']) {
    assert.equal(widgetSwift.includes(deadView), false, `dead legacy widget view should be removed: ${deadView}`)
  }
  assert.match(widgetSwift, /if hex\.count == 3 \{/, 'DsBotTone.parseHex should expand 3-digit shorthand hex used in avatar paints')
  assert.match(widgetPlist, /com\.apple\.widgetkit-extension/)
  assert.match(widgetPlist, /\$\(MARKETING_VERSION\)/)
  assert.match(widgetPlist, /\$\(CURRENT_PROJECT_VERSION\)/)
})

test('DsBotAvatarShapes.swift stays in sync with ds-bot/src/shared/characters.js', async () => {
  const { pathToFileURL } = require('node:url')
  const { CHARACTERS } = await import(pathToFileURL(join(__dirname, '../../ds-bot/src/shared/characters.js')).href)
  let expected = `// Generated from ds-bot/src/shared/characters.js (CHARACTERS) by
// mobile/scripts/gen-island-avatar-shapes.mjs — do not edit by hand.
// Static rest poses of the DS Bot character avatars, drawn in a 100-unit box.
import SwiftUI

struct DsBotAvatarEye {
  let cx: Double
  let cy: Double
  let w: Double
  let h: Double
  let tilt: Double
}

struct DsBotAvatarPaint {
  let path: String
  let hex: String
  let opacity: Double
}

struct DsBotAvatarShape {
  let path: String
  let paints: [DsBotAvatarPaint]
  let eyes: [DsBotAvatarEye]
}

let dsBotAvatarShapes: [String: DsBotAvatarShape] = [
`
  for (const [id, character] of Object.entries(CHARACTERS)) {
    const paints = (character.paints ?? [])
      .map(paint => `DsBotAvatarPaint(path: ${JSON.stringify(paint[0])}, hex: ${JSON.stringify(paint[1])}, opacity: ${paint[2]})`)
      .join(', ')
    const eyes = character.eyes
      .map(eye => `DsBotAvatarEye(cx: ${eye[0]}, cy: ${eye[1]}, w: ${eye[2]}, h: ${eye[3]}, tilt: ${eye[4]})`)
      .join(', ')
    expected += `  ${JSON.stringify(id)}: DsBotAvatarShape(path: ${JSON.stringify(character.body)}, paints: [${paints}], eyes: [${eyes}]),\n`
  }
  expected += ']\n'
  const actual = readFileSync(join(__dirname, 'ios-native/DsBotAvatarShapes.swift'), 'utf8')
  assert.equal(actual, expected, 'DsBotAvatarShapes.swift is out of sync with characters.js — run: node mobile/scripts/gen-island-avatar-shapes.mjs')
})
