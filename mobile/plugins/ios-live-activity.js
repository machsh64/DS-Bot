// Expo config plugin that installs DS Bot's iOS ActivityKit Live Activity native
// bridge module (DsBotLiveActivity) and DSBotLiveActivity Widget Extension target
// during `expo prebuild --platform ios`. Requires no App Groups and works under both
// unsigned simulator CI (CODE_SIGNING_ALLOWED=NO) and automatic archive signing.
const { copyFileSync, mkdirSync } = require('node:fs')
const { join } = require('node:path')
const { withDangerousMod, withInfoPlist, withXcodeProject } = require('expo/config-plugins')

const WIDGET_TARGET_NAME = 'DSBotLiveActivity'
const WIDGET_BUNDLE_SUFFIX = 'LiveActivity'
const WIDGET_DEPLOYMENT_TARGET = '16.4'

const APP_NATIVE_FILES = [
  'DsBotLiveActivityShared.swift',
  'DsBotLiveActivityModule.swift',
  'DsBotLiveActivityModule.m',
]

const WIDGET_SWIFT_FILES = [
  'DsBotLiveActivityShared.swift',
  'DsBotLiveActivityWidget.swift',
  'DsBotLiveActivityBundle.swift',
  'DsBotAvatarShapes.swift',
]

const WIDGET_FRAMEWORKS = [
  'ActivityKit.framework',
  'WidgetKit.framework',
  'SwiftUI.framework',
]

function unquote(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/^"(.*)"$/u, '$1')
}

function quotePbx(value) {
  const str = String(value)
  if (str.length === 0 || !/^[A-Za-z0-9_.]+$/u.test(str)) {
    return `"${str.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  }
  return str
}

function fileTypeOf(fileName) {
  if (fileName.endsWith('.swift')) return 'sourcecode.swift'
  if (fileName.endsWith('.m')) return 'sourcecode.c.objc'
  if (fileName.endsWith('.plist')) return 'text.plist.xml'
  if (fileName.endsWith('.framework')) return 'wrapper.framework'
  return 'text'
}

function ensureSection(objects, key) {
  if (!objects[key] || typeof objects[key] !== 'object') {
    objects[key] = {}
  }
  return objects[key]
}

function patchInfoPlist(infoPlist) {
  return {
    ...infoPlist,
    NSSupportsLiveActivities: true,
    NSSupportsLiveActivitiesFrequentUpdates: true,
  }
}

function findMainAppTarget(objects) {
  const targets = objects.PBXNativeTarget ?? {}
  for (const [uuid, entry] of Object.entries(targets)) {
    if (uuid.endsWith('_comment') || !entry || typeof entry !== 'object') continue
    if (unquote(entry.productType) === 'com.apple.product-type.application') {
      return { uuid, target: entry, name: unquote(entry.name) }
    }
  }
  throw new Error('ios-live-activity: could not locate main iOS application target in project.pbxproj')
}

function findTargetByName(objects, targetName) {
  const targets = objects.PBXNativeTarget ?? {}
  for (const [uuid, entry] of Object.entries(targets)) {
    if (uuid.endsWith('_comment') || !entry || typeof entry !== 'object') continue
    if (unquote(entry.name) === targetName) {
      return { uuid, target: entry }
    }
  }
  return null
}

function findProjectObject(objects) {
  const projects = objects.PBXProject ?? {}
  for (const [uuid, entry] of Object.entries(projects)) {
    if (uuid.endsWith('_comment') || !entry || typeof entry !== 'object') continue
    return { uuid, project: entry }
  }
  throw new Error('ios-live-activity: PBXProject entry missing in project.pbxproj')
}

function findGroup(objects, predicate) {
  const groups = objects.PBXGroup ?? {}
  for (const [uuid, entry] of Object.entries(groups)) {
    if (uuid.endsWith('_comment') || !entry || typeof entry !== 'object') continue
    if (predicate(entry, uuid)) return { uuid, group: entry }
  }
  return null
}

function findBuildPhase(objects, target, sectionName) {
  const section = objects[sectionName] ?? {}
  for (const ref of target.buildPhases ?? []) {
    if (section[ref.value]) return { uuid: ref.value, phase: section[ref.value] }
  }
  return null
}

function ensureFileInGroupAndSources(project, objects, { group, sourcesPhase, fileName, groupSubdir }) {
  const fileRefs = ensureSection(objects, 'PBXFileReference')
  const buildFiles = ensureSection(objects, 'PBXBuildFile')
  const groupPath = unquote(group.path)
  const expectedPath = groupSubdir && groupPath !== groupSubdir ? `${groupSubdir}/${fileName}` : fileName

  let fileRefUuid = null
  for (const child of group.children ?? []) {
    const ref = fileRefs[child.value]
    if (!ref) continue
    const refPath = unquote(ref.path)
    const refName = unquote(ref.name)
    if (refPath === expectedPath || refPath === fileName || refName === fileName) {
      fileRefUuid = child.value
      break
    }
  }

  if (!fileRefUuid) {
    fileRefUuid = project.generateUuid()
    fileRefs[fileRefUuid] = {
      isa: 'PBXFileReference',
      fileEncoding: 4,
      lastKnownFileType: fileTypeOf(fileName),
      name: quotePbx(fileName),
      path: quotePbx(expectedPath),
      sourceTree: '"<group>"',
    }
    fileRefs[`${fileRefUuid}_comment`] = fileName
    if (!Array.isArray(group.children)) group.children = []
    group.children.push({ value: fileRefUuid, comment: fileName })
  }

  if (sourcesPhase) {
    if (!Array.isArray(sourcesPhase.files)) sourcesPhase.files = []
    const alreadyInSources = sourcesPhase.files.some(entry => buildFiles[entry.value]?.fileRef === fileRefUuid)
    if (!alreadyInSources) {
      const buildFileUuid = project.generateUuid()
      buildFiles[buildFileUuid] = {
        isa: 'PBXBuildFile',
        fileRef: fileRefUuid,
        fileRef_comment: fileName,
      }
      buildFiles[`${buildFileUuid}_comment`] = `${fileName} in Sources`
      sourcesPhase.files.push({ value: buildFileUuid, comment: `${fileName} in Sources` })
    }
  }

  return fileRefUuid
}

function ensureSystemFramework(project, objects, { frameworksPhase, frameworkName, weak = false }) {
  const fileRefs = ensureSection(objects, 'PBXFileReference')
  const buildFiles = ensureSection(objects, 'PBXBuildFile')
  const frameworkPath = `System/Library/Frameworks/${frameworkName}`

  let fileRefUuid = null
  for (const [uuid, ref] of Object.entries(fileRefs)) {
    if (uuid.endsWith('_comment') || !ref || typeof ref !== 'object') continue
    if (unquote(ref.path) === frameworkPath || unquote(ref.name) === frameworkName) {
      fileRefUuid = uuid
      break
    }
  }

  if (!fileRefUuid) {
    fileRefUuid = project.generateUuid()
    fileRefs[fileRefUuid] = {
      isa: 'PBXFileReference',
      lastKnownFileType: 'wrapper.framework',
      name: quotePbx(frameworkName),
      path: quotePbx(frameworkPath),
      sourceTree: 'SDKROOT',
    }
    fileRefs[`${fileRefUuid}_comment`] = frameworkName
    const frameworksGroup = findGroup(objects, g => unquote(g.name) === 'Frameworks')
    if (frameworksGroup) {
      if (!Array.isArray(frameworksGroup.group.children)) frameworksGroup.group.children = []
      frameworksGroup.group.children.push({ value: fileRefUuid, comment: frameworkName })
    }
  }

  if (!Array.isArray(frameworksPhase.files)) frameworksPhase.files = []
  const alreadyLinked = frameworksPhase.files.some(entry => buildFiles[entry.value]?.fileRef === fileRefUuid)
  if (!alreadyLinked) {
    const buildFileUuid = project.generateUuid()
    buildFiles[buildFileUuid] = {
      isa: 'PBXBuildFile',
      fileRef: fileRefUuid,
      fileRef_comment: frameworkName,
      ...(weak ? { settings: { ATTRIBUTES: ['Weak'] } } : {}),
    }
    buildFiles[`${buildFileUuid}_comment`] = `${frameworkName} in Frameworks`
    frameworksPhase.files.push({ value: buildFileUuid, comment: `${frameworkName} in Frameworks` })
  }
}

function syncWidgetBuildSettings(objects, widgetTarget, options) {
  const configLists = ensureSection(objects, 'XCConfigurationList')
  const buildConfigs = ensureSection(objects, 'XCBuildConfiguration')
  const configList = configLists[widgetTarget.buildConfigurationList]
  if (!configList || !Array.isArray(configList.buildConfigurations)) return

  const { widgetBundleId, marketingVersion, buildNumber, appleTeamId } = options
  for (const ref of configList.buildConfigurations) {
    const cfg = buildConfigs[ref.value]
    if (!cfg) continue
    if (!cfg.buildSettings || typeof cfg.buildSettings !== 'object') cfg.buildSettings = {}
    const isDebug = unquote(cfg.name) === 'Debug'
    Object.assign(cfg.buildSettings, {
      ALWAYS_EMBED_SWIFT_STANDARD_LIBRARIES: 'NO',
      APPLICATION_EXTENSION_API_ONLY: 'YES',
      CLANG_ENABLE_MODULES: 'YES',
      CODE_SIGN_STYLE: 'Automatic',
      CURRENT_PROJECT_VERSION: quotePbx(buildNumber),
      DEBUG_INFORMATION_FORMAT: isDebug ? 'dwarf' : '"dwarf-with-dsym"',
      GENERATE_INFOPLIST_FILE: 'NO',
      INFOPLIST_FILE: quotePbx(`${WIDGET_TARGET_NAME}/Info.plist`),
      IPHONEOS_DEPLOYMENT_TARGET: WIDGET_DEPLOYMENT_TARGET,
      LD_RUNPATH_SEARCH_PATHS: '"$(inherited) @executable_path/Frameworks @executable_path/../../Frameworks"',
      MARKETING_VERSION: quotePbx(marketingVersion),
      PRODUCT_BUNDLE_IDENTIFIER: quotePbx(widgetBundleId),
      PRODUCT_NAME: '"$(TARGET_NAME)"',
      SKIP_INSTALL: 'YES',
      SWIFT_EMIT_LOC_STRINGS: 'YES',
      SWIFT_OPTIMIZATION_LEVEL: isDebug ? '"-Onone"' : '"-O"',
      SWIFT_VERSION: '5.0',
      TARGETED_DEVICE_FAMILY: '"1,2"',
      ...(isDebug ? { SWIFT_ACTIVE_COMPILATION_CONDITIONS: 'DEBUG' } : { SWIFT_COMPILATION_MODE: 'wholemodule', VALIDATE_PRODUCT: 'YES' }),
    })
    if (appleTeamId) {
      cfg.buildSettings.DEVELOPMENT_TEAM = quotePbx(appleTeamId)
    } else {
      delete cfg.buildSettings.DEVELOPMENT_TEAM
    }
  }
}

function patchXcodeProject(project, options) {
  const objects = project.hash.project.objects
  const mainApp = findMainAppTarget(objects)
  const { uuid: projectUuid, project: pbxProject } = findProjectObject(objects)

  const bundleId = options.bundleIdentifier || 'io.github.fei2411.dsbot'
  const widgetBundleId = `${bundleId}.${WIDGET_BUNDLE_SUFFIX}`
  const marketingVersion = String(options.version || '0.1.0')
  const buildNumber = String(options.buildNumber || marketingVersion)
  const appleTeamId = (options.appleTeamId || '').trim()
  const appGroupSubdir = (options.projectName || mainApp.name || 'DSBot').trim()

  // 1. Register main-app native bridge files on the main DSBot target.
  const mainGroup = findGroup(objects, g => unquote(g.name) === appGroupSubdir || unquote(g.path) === appGroupSubdir)
    ?? findGroup(objects, g => unquote(g.name) === mainApp.name || unquote(g.path) === mainApp.name)
    ?? findGroup(objects, (_g, uuid) => uuid === pbxProject.mainGroup)
  const mainSources = findBuildPhase(objects, mainApp.target, 'PBXSourcesBuildPhase')
  if (!mainGroup || !mainSources) {
    throw new Error('ios-live-activity: main app target is missing its group or Sources build phase')
  }
  for (const fileName of APP_NATIVE_FILES) {
    ensureFileInGroupAndSources(project, objects, {
      group: mainGroup.group,
      sourcesPhase: mainSources.phase,
      fileName,
      groupSubdir: appGroupSubdir,
    })
  }
  const mainFrameworks = findBuildPhase(objects, mainApp.target, 'PBXFrameworksBuildPhase')
  if (mainFrameworks) {
    ensureSystemFramework(project, objects, {
      frameworksPhase: mainFrameworks.phase,
      frameworkName: 'ActivityKit.framework',
      weak: true,
    })
  }

  // 2. Ensure the DSBotLiveActivity Widget Extension target exists.
  let widgetEntry = findTargetByName(objects, WIDGET_TARGET_NAME)
  const fileRefs = ensureSection(objects, 'PBXFileReference')
  const groups = ensureSection(objects, 'PBXGroup')
  const buildFiles = ensureSection(objects, 'PBXBuildFile')
  const sourcesSection = ensureSection(objects, 'PBXSourcesBuildPhase')
  const frameworksSection = ensureSection(objects, 'PBXFrameworksBuildPhase')
  const resourcesSection = ensureSection(objects, 'PBXResourcesBuildPhase')
  const copyPhases = ensureSection(objects, 'PBXCopyFilesBuildPhase')
  const proxies = ensureSection(objects, 'PBXContainerItemProxy')
  const dependencies = ensureSection(objects, 'PBXTargetDependency')
  const buildConfigs = ensureSection(objects, 'XCBuildConfiguration')
  const configLists = ensureSection(objects, 'XCConfigurationList')
  const nativeTargets = ensureSection(objects, 'PBXNativeTarget')

  let widgetGroupEntry = findGroup(objects, g => unquote(g.name) === WIDGET_TARGET_NAME || unquote(g.path) === WIDGET_TARGET_NAME)
  if (!widgetGroupEntry) {
    const widgetGroupUuid = project.generateUuid()
    groups[widgetGroupUuid] = {
      isa: 'PBXGroup',
      children: [],
      path: WIDGET_TARGET_NAME,
      sourceTree: '"<group>"',
    }
    groups[`${widgetGroupUuid}_comment`] = WIDGET_TARGET_NAME
    const rootGroup = groups[pbxProject.mainGroup]
    if (rootGroup && Array.isArray(rootGroup.children)) {
      rootGroup.children.push({ value: widgetGroupUuid, comment: WIDGET_TARGET_NAME })
    }
    widgetGroupEntry = { uuid: widgetGroupUuid, group: groups[widgetGroupUuid] }
  }

  let appexFileRefUuid = widgetEntry?.target?.productReference ?? null
  if (!widgetEntry) {
    const appexName = `${WIDGET_TARGET_NAME}.appex`
    appexFileRefUuid = project.generateUuid()
    fileRefs[appexFileRefUuid] = {
      isa: 'PBXFileReference',
      explicitFileType: '"wrapper.app-extension"',
      includeInIndex: 0,
      path: appexName,
      sourceTree: 'BUILT_PRODUCTS_DIR',
    }
    fileRefs[`${appexFileRefUuid}_comment`] = appexName

    const productsGroup = findGroup(objects, g => unquote(g.name) === 'Products')
    if (productsGroup) {
      if (!Array.isArray(productsGroup.group.children)) productsGroup.group.children = []
      productsGroup.group.children.push({ value: appexFileRefUuid, comment: appexName })
    }

    const debugCfgUuid = project.generateUuid()
    const releaseCfgUuid = project.generateUuid()
    buildConfigs[debugCfgUuid] = { isa: 'XCBuildConfiguration', buildSettings: {}, name: 'Debug' }
    buildConfigs[`${debugCfgUuid}_comment`] = 'Debug'
    buildConfigs[releaseCfgUuid] = { isa: 'XCBuildConfiguration', buildSettings: {}, name: 'Release' }
    buildConfigs[`${releaseCfgUuid}_comment`] = 'Release'

    const configListUuid = project.generateUuid()
    configLists[configListUuid] = {
      isa: 'XCConfigurationList',
      buildConfigurations: [
        { value: debugCfgUuid, comment: 'Debug' },
        { value: releaseCfgUuid, comment: 'Release' },
      ],
      defaultConfigurationIsVisible: 0,
      defaultConfigurationName: 'Release',
    }
    configLists[`${configListUuid}_comment`] = `Build configuration list for PBXNativeTarget "${WIDGET_TARGET_NAME}"`

    const widgetSourcesUuid = project.generateUuid()
    sourcesSection[widgetSourcesUuid] = {
      isa: 'PBXSourcesBuildPhase',
      buildActionMask: 2147483647,
      files: [],
      runOnlyForDeploymentPostprocessing: 0,
    }
    sourcesSection[`${widgetSourcesUuid}_comment`] = 'Sources'

    const widgetFrameworksUuid = project.generateUuid()
    frameworksSection[widgetFrameworksUuid] = {
      isa: 'PBXFrameworksBuildPhase',
      buildActionMask: 2147483647,
      files: [],
      runOnlyForDeploymentPostprocessing: 0,
    }
    frameworksSection[`${widgetFrameworksUuid}_comment`] = 'Frameworks'

    const widgetResourcesUuid = project.generateUuid()
    resourcesSection[widgetResourcesUuid] = {
      isa: 'PBXResourcesBuildPhase',
      buildActionMask: 2147483647,
      files: [],
      runOnlyForDeploymentPostprocessing: 0,
    }
    resourcesSection[`${widgetResourcesUuid}_comment`] = 'Resources'

    const widgetTargetUuid = project.generateUuid()
    nativeTargets[widgetTargetUuid] = {
      isa: 'PBXNativeTarget',
      buildConfigurationList: configListUuid,
      buildConfigurationList_comment: `Build configuration list for PBXNativeTarget "${WIDGET_TARGET_NAME}"`,
      buildPhases: [
        { value: widgetSourcesUuid, comment: 'Sources' },
        { value: widgetFrameworksUuid, comment: 'Frameworks' },
        { value: widgetResourcesUuid, comment: 'Resources' },
      ],
      buildRules: [],
      dependencies: [],
      name: WIDGET_TARGET_NAME,
      productName: WIDGET_TARGET_NAME,
      productReference: appexFileRefUuid,
      productReference_comment: appexName,
      productType: '"com.apple.product-type.app-extension"',
    }
    nativeTargets[`${widgetTargetUuid}_comment`] = WIDGET_TARGET_NAME

    if (!Array.isArray(pbxProject.targets)) pbxProject.targets = []
    pbxProject.targets.push({ value: widgetTargetUuid, comment: WIDGET_TARGET_NAME })

    widgetEntry = { uuid: widgetTargetUuid, target: nativeTargets[widgetTargetUuid] }
  }

  // 3. Ensure widget Swift files, Info.plist, and frameworks are wired into the widget target.
  const widgetSources = findBuildPhase(objects, widgetEntry.target, 'PBXSourcesBuildPhase')
  for (const fileName of WIDGET_SWIFT_FILES) {
    ensureFileInGroupAndSources(project, objects, {
      group: widgetGroupEntry.group,
      sourcesPhase: widgetSources?.phase ?? null,
      fileName,
      groupSubdir: WIDGET_TARGET_NAME,
    })
  }
  ensureFileInGroupAndSources(project, objects, {
    group: widgetGroupEntry.group,
    sourcesPhase: null,
    fileName: 'Info.plist',
    groupSubdir: WIDGET_TARGET_NAME,
  })
  const widgetFrameworks = findBuildPhase(objects, widgetEntry.target, 'PBXFrameworksBuildPhase')
  if (widgetFrameworks) {
    for (const frameworkName of WIDGET_FRAMEWORKS) {
      ensureSystemFramework(project, objects, {
        frameworksPhase: widgetFrameworks.phase,
        frameworkName,
        weak: false,
      })
    }
  }

  // 4. Sync build settings and TargetAttributes (version, buildNumber, bundleId, teamId).
  syncWidgetBuildSettings(objects, widgetEntry.target, {
    widgetBundleId,
    marketingVersion,
    buildNumber,
    appleTeamId,
  })
  if (!pbxProject.attributes || typeof pbxProject.attributes !== 'object') pbxProject.attributes = {}
  if (!pbxProject.attributes.TargetAttributes || typeof pbxProject.attributes.TargetAttributes !== 'object') {
    pbxProject.attributes.TargetAttributes = {}
  }
  pbxProject.attributes.TargetAttributes[widgetEntry.uuid] = {
    CreatedOnToolsVersion: '15.0',
    ProvisioningStyle: 'Automatic',
    ...(appleTeamId ? { DevelopmentTeam: quotePbx(appleTeamId) } : {}),
  }

  // 5. Ensure main target depends on widget target (PBXTargetDependency).
  if (!Array.isArray(mainApp.target.dependencies)) mainApp.target.dependencies = []
  const hasDependency = mainApp.target.dependencies.some(ref => dependencies[ref.value]?.target === widgetEntry.uuid)
  if (!hasDependency) {
    const proxyUuid = project.generateUuid()
    proxies[proxyUuid] = {
      isa: 'PBXContainerItemProxy',
      containerPortal: projectUuid,
      containerPortal_comment: 'Project object',
      proxyType: 1,
      remoteGlobalIDString: widgetEntry.uuid,
      remoteInfo: WIDGET_TARGET_NAME,
    }
    proxies[`${proxyUuid}_comment`] = 'PBXContainerItemProxy'

    const depUuid = project.generateUuid()
    dependencies[depUuid] = {
      isa: 'PBXTargetDependency',
      target: widgetEntry.uuid,
      target_comment: WIDGET_TARGET_NAME,
      targetProxy: proxyUuid,
      targetProxy_comment: 'PBXContainerItemProxy',
    }
    dependencies[`${depUuid}_comment`] = 'PBXTargetDependency'
    mainApp.target.dependencies.push({ value: depUuid, comment: 'PBXTargetDependency' })
  }

  // 6. Ensure main target has an Embed Foundation Extensions phase (dstSubfolderSpec = 13) with the .appex.
  if (!Array.isArray(mainApp.target.buildPhases)) mainApp.target.buildPhases = []
  let embedPhaseEntry = null
  for (const ref of mainApp.target.buildPhases) {
    const candidate = copyPhases[ref.value]
    if (candidate && Number(candidate.dstSubfolderSpec) === 13) {
      embedPhaseEntry = { uuid: ref.value, phase: candidate }
      break
    }
  }
  if (!embedPhaseEntry) {
    const embedPhaseUuid = project.generateUuid()
    copyPhases[embedPhaseUuid] = {
      isa: 'PBXCopyFilesBuildPhase',
      buildActionMask: 2147483647,
      dstPath: '""',
      dstSubfolderSpec: 13,
      files: [],
      name: '"Embed Foundation Extensions"',
      runOnlyForDeploymentPostprocessing: 0,
    }
    copyPhases[`${embedPhaseUuid}_comment`] = 'Embed Foundation Extensions'
    // Place Embed Foundation Extensions right after Copy Bundle Resources (and before
    // React Native / CocoaPods script phases) to prevent Xcode 15/16 build cycle errors.
    const resourcesIndex = mainApp.target.buildPhases.findIndex(ref => Boolean(resourcesSection[ref.value]))
    const phaseRef = { value: embedPhaseUuid, comment: 'Embed Foundation Extensions' }
    if (resourcesIndex >= 0) {
      mainApp.target.buildPhases.splice(resourcesIndex + 1, 0, phaseRef)
    } else {
      mainApp.target.buildPhases.push(phaseRef)
    }
    embedPhaseEntry = { uuid: embedPhaseUuid, phase: copyPhases[embedPhaseUuid] }
  }
  if (!Array.isArray(embedPhaseEntry.phase.files)) embedPhaseEntry.phase.files = []
  const alreadyEmbedded = embedPhaseEntry.phase.files.some(ref => buildFiles[ref.value]?.fileRef === appexFileRefUuid)
  if (!alreadyEmbedded && appexFileRefUuid) {
    const embedBuildFileUuid = project.generateUuid()
    buildFiles[embedBuildFileUuid] = {
      isa: 'PBXBuildFile',
      fileRef: appexFileRefUuid,
      fileRef_comment: `${WIDGET_TARGET_NAME}.appex`,
      settings: { ATTRIBUTES: ['RemoveHeadersOnCopy'] },
    }
    buildFiles[`${embedBuildFileUuid}_comment`] = `${WIDGET_TARGET_NAME}.appex in Embed Foundation Extensions`
    embedPhaseEntry.phase.files.push({
      value: embedBuildFileUuid,
      comment: `${WIDGET_TARGET_NAME}.appex in Embed Foundation Extensions`,
    })
  }

  return project
}

function withIosNativeFiles(config) {
  return withDangerousMod(config, ['ios', async (mod) => {
    const srcDir = join(__dirname, 'ios-native')
    const projectName = mod.modRequest.projectName || 'DSBot'
    const appDest = join(mod.modRequest.platformProjectRoot, projectName)
    const widgetDest = join(mod.modRequest.platformProjectRoot, WIDGET_TARGET_NAME)
    mkdirSync(appDest, { recursive: true })
    mkdirSync(widgetDest, { recursive: true })

    for (const file of APP_NATIVE_FILES) {
      copyFileSync(join(srcDir, file), join(appDest, file))
    }
    for (const file of WIDGET_SWIFT_FILES) {
      copyFileSync(join(srcDir, file), join(widgetDest, file))
    }
    copyFileSync(join(srcDir, 'WidgetInfo.plist'), join(widgetDest, 'Info.plist'))
    return mod
  }])
}

module.exports = (config) => {
  let next = withInfoPlist(config, (mod) => {
    mod.modResults = patchInfoPlist(mod.modResults)
    return mod
  })
  next = withIosNativeFiles(next)
  next = withXcodeProject(next, (mod) => {
    patchXcodeProject(mod.modResults, {
      bundleIdentifier: mod.ios?.bundleIdentifier,
      version: mod.version,
      buildNumber: mod.ios?.buildNumber,
      appleTeamId: mod.ios?.appleTeamId || process.env.DS_BOT_APPLE_TEAM_ID || '',
      projectName: mod.modRequest?.projectName,
    })
    return mod
  })
  return next
}

module.exports.WIDGET_TARGET_NAME = WIDGET_TARGET_NAME
module.exports.WIDGET_BUNDLE_SUFFIX = WIDGET_BUNDLE_SUFFIX
module.exports.WIDGET_DEPLOYMENT_TARGET = WIDGET_DEPLOYMENT_TARGET
module.exports.APP_NATIVE_FILES = APP_NATIVE_FILES
module.exports.WIDGET_SWIFT_FILES = WIDGET_SWIFT_FILES
module.exports.WIDGET_FRAMEWORKS = WIDGET_FRAMEWORKS
module.exports.patchInfoPlist = patchInfoPlist
module.exports.patchXcodeProject = patchXcodeProject
