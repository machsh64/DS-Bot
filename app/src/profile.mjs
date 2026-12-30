// The app's own DSH profile: its name, its bundles and its installation.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { LEGACY_ENGINE } from './legacy.mjs'
import { initProfile, loadProfileDirectory, readProfileManifest, resolveProfileDir, writeProfileBundles } from '@deepseek-ai/dsh-app-boot'

export const PROFILE = 'ds-bot'
// DSH's shared core, DS Bot's own pure-engine layer (../engine, serving ../ui/dist without
// any DSH Web front-end rows), voice input, then the Bot team. User-installed bundles follow.
export const BUNDLES = ['@deepseek-ai/dsh-base', 'dsbot-engine', '@deepseek-ai/dsh-experimental-voice-input-bundle', 'ds-bot']
// The first-run check reads a copy of the team's chats without the Bot team running on them.
// DSH reads a log the same way whatever the profile mounts.
export const CHECK_PROFILE = 'import-check'
export const CHECK_BUNDLES = ['@deepseek-ai/dsh-base', 'dsbot-engine']
// Bundles that earlier builds of the app put in its profile and that dsbot-engine always replaces.
export const RETIRED_BUNDLES = [
  LEGACY_ENGINE,
  '@deepseek-ai/dsh-web-app',
]
// Bundles removed in DSH 0.3.0: only prune them once the active installation no longer
// ships the package, so existing DSH 0.2.2 profiles keep user-selected bundles intact.
export const RETIRED_WHEN_UNINSTALLED_BUNDLES = [
  '@deepseek-ai/dsh-cua-bundle',
  '@deepseek-ai/dsh-experimental-ralph-bundle',
  '@deepseek-ai/dsh-personalized-recommendations',
  '@deepseek-ai/dsh-deepseek-chat-import',
  '@deepseek-ai/dsh-client-ui-rewind',
]
// The app's own manifest is the installation: DSH imports plugins only from the installation's dependency
// graph, resolves bundles there first, and keeps the bundles it names as direct dependencies from removal.
export const INSTALL_ANCHOR = fileURLToPath(new URL('../package.json', import.meta.url))
const appRequire = createRequire(INSTALL_ANCHOR)

const isBundleInstalled = (name, resolvePkg = (spec) => appRequire.resolve(spec)) => {
  try {
    resolvePkg(`${name}/package.json`)
    return true
  } catch {
    return false
  }
}

/**
 * Put the app's bundles at the head of a profile's bundle list and keep the user's after them.
 * initProfile writes the list only into a new profile, so a profile from an earlier build keeps its old list.
 * @param {string} dir - the profile directory
 * @param {{ isInstalled?: (name: string) => boolean }} [options]
 */
export function claimBundles(dir, options = {}) {
  const manifest = readProfileManifest('dsh', dir)
  const listed = manifest.dsh?.profile?.bundles ?? []
  const checkInstalled = typeof options.isInstalled === 'function' ? options.isInstalled : isBundleInstalled
  const shouldDrop = (name) => RETIRED_BUNDLES.includes(name)
    || (RETIRED_WHEN_UNINSTALLED_BUNDLES.includes(name) && !checkInstalled(name))
  const bundles = [...BUNDLES, ...listed.filter((name) => !BUNDLES.includes(name) && !shouldDrop(name))]
  if (bundles.join('\n') !== listed.join('\n')) writeProfileBundles(dir, manifest, bundles)
}

/**
 * Create or update the profile under the current DSH_HOME and load it.
 * @returns {import('@deepseek-ai/dsh-app-boot').Profile} the loaded profile
 * @throws when one of the app's own bundles does not load
 */
export function loadAppProfile() {
  const dir = resolveProfileDir(PROFILE)
  initProfile(dir, BUNDLES)
  claimBundles(dir)
  return loadOwnBundles(dir, BUNDLES)
}

/** The profile of the first-run check, under the current DSH_HOME. */
export function loadCheckProfile() {
  const dir = resolveProfileDir(CHECK_PROFILE)
  initProfile(dir, CHECK_BUNDLES)
  return loadOwnBundles(dir, CHECK_BUNDLES)
}

function loadOwnBundles(dir, bundles) {
  const profile = loadProfileDirectory('dsh', dir, INSTALL_ANCHOR)
  const lost = profile.skippedBundles.filter(({ packageName }) => bundles.includes(packageName))
  if (lost.length > 0) throw new Error(`The app could not load its own bundles:\n${lost.map(({ packageName, reason }) => `${packageName}: ${reason}`).join('\n')}`)
  return profile
}
