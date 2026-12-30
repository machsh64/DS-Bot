// Expo config plugin that installs DS Bot's Android native modules (in-app APK
// updater with streaming SHA-256 verification and FileProvider handoff, a MediaStore
// gallery save, plus native notification channels, Foreground Service, JobScheduler
// sync, and UnifiedPush v2 connector) without affecting iOS or Web builds.
const { copyFileSync, mkdirSync } = require('node:fs')
const { join } = require('node:path')
const { AndroidConfig, withAndroidManifest, withAndroidStyles, withAppBuildGradle, withDangerousMod, withMainApplication } = require('expo/config-plugins')

const SYSTEM_PKG = 'io.github.fei2411.dsbot.system'
const PACKAGE_IMPORT = `import ${SYSTEM_PKG}.DsBotAndroidPackage`
const PACKAGE_ADD = '          add(DsBotAndroidPackage())'
const RELAY_IMPORT = `import ${SYSTEM_PKG}.DsBotRelaySockets`
const RELAY_INSTALL = '    DsBotRelaySockets.install()'

const KOTLIN_FILES = [
  'ApkFileProvider.kt',
  'DsBotAndroidPackage.kt',
  'DsBotBackgroundService.kt',
  'DsBotBootReceiver.kt',
  'DsBotHeadlessRunner.kt',
  'DsBotLiveActivity.kt',
  'DsBotLiveContent.kt',
  'DsBotMediaModule.kt',
  'DsBotNotificationsModule.kt',
  'DsBotNotifyHelper.kt',
  'DsBotRelaySockets.kt',
  'DsBotSyncJobService.kt',
  'DsBotUnifiedPushReceiver.kt',
  'DsBotUpdaterModule.kt',
  'DsBotVendorInfo.kt',
  'DsBotXiaomiFocus.kt',
]

const KOTLIN_TEST_FILES = [
  'DsBotLiveContentTest.kt',
  'DsBotRelaySocketsTest.kt',
  'DsBotUnifiedPushReceiverTest.kt',
  'DsBotUpdaterModuleTest.kt',
]

const REQUIRED_PERMISSIONS = [
  'android.permission.REQUEST_INSTALL_PACKAGES',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_REMOTE_MESSAGING',
  'android.permission.RECEIVE_BOOT_COMPLETED',
  'android.permission.WAKE_LOCK',
  'android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS',
  'android.permission.POST_PROMOTED_NOTIFICATIONS',
]

function patchMainApplication(contents) {
  let next = contents
  const imports = [PACKAGE_IMPORT, RELAY_IMPORT].filter(line => !next.includes(line))
  if (imports.length > 0) {
    const pkgMatch = /^package\s+[^\r\n]+\r?\n/u.exec(next)
    if (!pkgMatch) throw new Error('android-native: MainApplication.kt has no package declaration')
    next = `${pkgMatch[0]}\n${imports.join('\n')}\n${next.slice(pkgMatch[0].length)}`
  }
  if (!next.includes('add(DsBotAndroidPackage())')) {
    const anchor = /(PackageList\(this\)\.packages\.apply\s*\{)/u
    if (!anchor.test(next)) throw new Error('android-native: MainApplication.kt has an unexpected PackageList layout')
    next = next.replace(anchor, `$1\n${PACKAGE_ADD}`)
  }
  if (!next.includes(RELAY_INSTALL)) {
    const anchor = /(^[ \t]*loadReactNative\(this\)[ \t]*$)/mu
    if (!anchor.test(next)) throw new Error('android-native: MainApplication.kt has no loadReactNative call')
    next = next.replace(anchor, `${RELAY_INSTALL}\n$1`)
  }
  return next
}

function ensureList(parent, key) {
  if (!Array.isArray(parent[key])) parent[key] = []
  return parent[key]
}

function upsertByName(list, entry) {
  const name = entry.$['android:name']
  const idx = list.findIndex(item => item?.$?.['android:name'] === name)
  if (idx >= 0) list[idx] = entry
  else list.push(entry)
}

function patchManifest(manifest) {
  const root = manifest.manifest
  const perms = ensureList(root, 'uses-permission')
  for (const name of REQUIRED_PERMISSIONS) {
    if (!perms.some(item => item?.$?.['android:name'] === name)) {
      perms.push({ $: { 'android:name': name } })
    }
  }

  // Package visibility for discovering UnifiedPush distributors and external
  // browsers (OAuth sign-in via Linking.openURL) on Android 11+ / HarmonyOS.
  const queries = ensureList(root, 'queries')
  const queryBlock = queries[0] ?? (queries.push({}) && queries[0])
  const queryIntents = ensureList(queryBlock, 'intent')
  const upAction = 'org.unifiedpush.android.distributor.REGISTER'
  if (!queryIntents.some(intent => Array.isArray(intent?.action) && intent.action.some(a => a?.$?.['android:name'] === upAction))) {
    queryIntents.push({ action: [{ $: { 'android:name': upAction } }] })
  }
  for (const scheme of ['https', 'http']) {
    const hasScheme = queryIntents.some(intent =>
      Array.isArray(intent?.action)
      && intent.action.some(a => a?.$?.['android:name'] === 'android.intent.action.VIEW')
      && Array.isArray(intent?.data)
      && intent.data.some(d => d?.$?.['android:scheme'] === scheme && !d?.$?.['android:host'] && !d?.$?.['android:mimeType']),
    )
    if (!hasScheme) {
      queryIntents.push({
        action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }],
        category: [{ $: { 'android:name': 'android.intent.category.BROWSABLE' } }],
        data: [{ $: { 'android:scheme': scheme } }],
      })
    }
  }

  const app = root.application?.[0]
  if (!app) throw new Error('android-native: AndroidManifest.xml has no <application>')

  const providers = ensureList(app, 'provider')
  upsertByName(providers, {
    $: {
      'android:name': `${SYSTEM_PKG}.ApkFileProvider`,
      'android:authorities': '${applicationId}.dsbot.apkprovider',
      'android:exported': 'false',
      'android:grantUriPermissions': 'true',
    },
    'meta-data': [
      {
        $: {
          'android:name': 'android.support.FILE_PROVIDER_PATHS',
          'android:resource': '@xml/dsbot_update_paths',
        },
      },
    ],
  })

  const services = ensureList(app, 'service')
  upsertByName(services, {
    $: {
      'android:name': `${SYSTEM_PKG}.DsBotBackgroundService`,
      'android:exported': 'false',
      'android:foregroundServiceType': 'remoteMessaging',
    },
  })
  upsertByName(services, {
    $: {
      'android:name': `${SYSTEM_PKG}.DsBotSyncJobService`,
      'android:exported': 'false',
      'android:permission': 'android.permission.BIND_JOB_SERVICE',
    },
  })

  const receivers = ensureList(app, 'receiver')
  upsertByName(receivers, {
    $: {
      'android:name': `${SYSTEM_PKG}.DsBotUnifiedPushReceiver`,
      'android:exported': 'true',
    },
    'intent-filter': [
      {
        action: [
          { $: { 'android:name': 'org.unifiedpush.android.connector.MESSAGE' } },
          { $: { 'android:name': 'org.unifiedpush.android.connector.NEW_ENDPOINT' } },
          { $: { 'android:name': 'org.unifiedpush.android.connector.REGISTRATION_FAILED' } },
          { $: { 'android:name': 'org.unifiedpush.android.connector.UNREGISTERED' } },
        ],
      },
    ],
  })
  upsertByName(receivers, {
    $: {
      'android:name': `${SYSTEM_PKG}.DsBotBootReceiver`,
      'android:exported': 'false',
    },
    'intent-filter': [
      {
        action: [
          { $: { 'android:name': 'android.intent.action.BOOT_COMPLETED' } },
          { $: { 'android:name': 'android.intent.action.MY_PACKAGE_REPLACED' } },
        ],
      },
    ],
  })

  return manifest
}

const TEST_DEPENDENCIES = [
  { pattern: /^[ \t]*testImplementation(?:[ \t]+|[ \t]*\([ \t]*)(['"])junit:junit:[^'"]+\1/mu, line: "    testImplementation 'junit:junit:4.13.2'" },
  { pattern: /^[ \t]*testImplementation(?:[ \t]+|[ \t]*\([ \t]*)(['"])org\.json:json:[^'"]+\1/mu, line: "    testImplementation 'org.json:json:20240303'" },
]

function stripGradleComments(contents) {
  return contents.replace(
    /(['"])(?:\\.|(?!\1)[^\\\r\n])*\1|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu,
    (match, quote) => (quote ? match : match.replace(/[^\r\n]/gu, '')),
  )
}

function patchAppBuildGradle(contents) {
  let next = contents
  const active = stripGradleComments(next)
  if (!active.includes('unitTests.returnDefaultValues = true')) {
    const androidAnchor = /(^[ \t]*androidResources\s*\{[\s\S]*?^[ \t]*\})/mu
    if (!androidAnchor.test(next)) {
      throw new Error('android-native: app/build.gradle has an unexpected android block layout')
    }
    next = next.replace(
      androidAnchor,
      '$1\n    testOptions {\n        unitTests.returnDefaultValues = true\n    }',
    )
  }
  const missingDeps = TEST_DEPENDENCIES.filter(({ pattern }) => !pattern.test(active))
  if (missingDeps.length > 0) {
    const depsAnchor = /(^dependencies\s*\{)/mu
    if (!depsAnchor.test(next)) {
      throw new Error('android-native: app/build.gradle has no dependencies block')
    }
    next = next.replace(
      depsAnchor,
      `$1\n${missingDeps.map(({ line }) => line).join('\n')}`,
    )
  }
  return next
}

function withAndroidNativeFiles(config) {
  return withDangerousMod(config, ['android', async (mod) => {
    const srcDir = join(__dirname, 'android-native')
    const testSrcDir = join(__dirname, 'android-native-test')
    const kotlinDest = join(mod.modRequest.platformProjectRoot, 'app', 'src', 'main', 'java', ...SYSTEM_PKG.split('.'))
    const kotlinTestDest = join(mod.modRequest.platformProjectRoot, 'app', 'src', 'test', 'java', ...SYSTEM_PKG.split('.'))
    const xmlDest = join(mod.modRequest.platformProjectRoot, 'app', 'src', 'main', 'res', 'xml')
    const drawableDest = join(mod.modRequest.platformProjectRoot, 'app', 'src', 'main', 'res', 'drawable')
    mkdirSync(kotlinDest, { recursive: true })
    mkdirSync(kotlinTestDest, { recursive: true })
    mkdirSync(xmlDest, { recursive: true })
    mkdirSync(drawableDest, { recursive: true })
    for (const file of KOTLIN_FILES) {
      copyFileSync(join(srcDir, file), join(kotlinDest, file))
    }
    for (const file of KOTLIN_TEST_FILES) {
      copyFileSync(join(testSrcDir, file), join(kotlinTestDest, file))
    }
    copyFileSync(join(srcDir, 'dsbot_update_paths.xml'), join(xmlDest, 'dsbot_update_paths.xml'))
    copyFileSync(join(srcDir, 'ic_dsbot_notification.xml'), join(drawableDest, 'ic_dsbot_notification.xml'))
    return mod
  }])
}

// The caret, the selection handles and the highlight of every field and selectable text
// come from the theme; without these they show the system's teal instead of the app's blue.
const ACCENT = '#4d6bfe'
const TEXT_COLORS = { colorAccent: ACCENT, 'android:textColorHighlight': `#40${ACCENT.slice(1)}` }

function patchStyles(xml) {
  return Object.entries(TEXT_COLORS).reduce((next, [name, value]) =>
    AndroidConfig.Styles.assignStylesValue(next, { add: true, parent: AndroidConfig.Styles.getAppThemeGroup(), name, value }), xml)
}

module.exports = (config) => {
  let next = withAndroidNativeFiles(config)
  next = withAppBuildGradle(next, (mod) => {
    mod.modResults.contents = patchAppBuildGradle(mod.modResults.contents)
    return mod
  })
  next = withMainApplication(next, (mod) => {
    mod.modResults.contents = patchMainApplication(mod.modResults.contents)
    return mod
  })
  next = withAndroidManifest(next, (mod) => {
    mod.modResults = patchManifest(mod.modResults)
    return mod
  })
  next = withAndroidStyles(next, (mod) => {
    mod.modResults = patchStyles(mod.modResults)
    return mod
  })
  return next
}

module.exports.patchAppBuildGradle = patchAppBuildGradle
module.exports.patchMainApplication = patchMainApplication
module.exports.patchManifest = patchManifest
module.exports.patchStyles = patchStyles
module.exports.ACCENT = ACCENT
module.exports.REQUIRED_PERMISSIONS = REQUIRED_PERMISSIONS
module.exports.KOTLIN_FILES = KOTLIN_FILES
module.exports.KOTLIN_TEST_FILES = KOTLIN_TEST_FILES
