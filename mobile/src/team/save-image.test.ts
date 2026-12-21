import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'

interface MockEntry {
  name: string
  uri: string
  deleted: boolean
  delete(): void
}

interface Control {
  platform: { OS: string; Version: number | string }
  native: Record<string, unknown>
  saved: { data: string; name: string; mime: string }[]
  written: Uint8Array[]
  closed: number
  shared: { uri: string; name: string; mime: string }[]
  createdDirs: string[]
  deletedDirs: string[]
  cacheEntries: MockEntry[]
  failWrite: Error | undefined
  failShare: Error | undefined
}

const control: Control = {
  platform: { OS: 'android', Version: 33 },
  native: {},
  saved: [],
  written: [],
  closed: 0,
  shared: [],
  createdDirs: [],
  deletedDirs: [],
  cacheEntries: [],
  failWrite: undefined,
  failShare: undefined,
}

let hooks: ReturnType<typeof registerHooks> | undefined
let save: typeof import('./save-image.ts')

before(async () => {
  ;(globalThis as any).__saveImageTest = control
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'expo-file-system') return { url: 'mock:expo-file-system', shortCircuit: true }
      if (specifier === 'react-native') return { url: 'mock:react-native', shortCircuit: true }
      if (specifier === './share-file' || specifier === './share-file.ts') return { url: 'mock:share-file', shortCircuit: true }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:expo-file-system') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const Paths = { cache: '/mock-cache' }
            export const FileMode = { Truncate: 'truncate' }
            export class Directory {
              constructor(...parts) {
                const segs = parts.map(part => (typeof part === 'string' ? part : part.uri))
                this.uri = segs.join('/')
                this.name = String(parts.at(-1) ?? '')
              }
              get exists() {
                return this.uri === '/mock-cache/shared-photos' && globalThis.__saveImageTest.cacheEntries.length > 0
              }
              list() {
                return this.uri === '/mock-cache/shared-photos' ? [...globalThis.__saveImageTest.cacheEntries] : []
              }
              create() {
                globalThis.__saveImageTest.createdDirs.push(this.uri)
              }
              delete() {
                globalThis.__saveImageTest.deletedDirs.push(this.uri)
              }
            }
            export class File {
              constructor(dir, name) {
                this.name = name
                this.uri = dir.uri + '/' + name
              }
              create() {}
              open() {
                return {
                  async writeBytes(bytes) {
                    if (globalThis.__saveImageTest.failWrite !== undefined) throw globalThis.__saveImageTest.failWrite
                    globalThis.__saveImageTest.written.push(bytes)
                  },
                  close() { globalThis.__saveImageTest.closed += 1 },
                }
              }
            }
          `,
        }
      }
      if (url === 'mock:react-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const Platform = globalThis.__saveImageTest.platform
            export const NativeModules = globalThis.__saveImageTest.native
          `,
        }
      }
      if (url === 'mock:share-file') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export async function shareFile(saved) {
              if (globalThis.__saveImageTest.failShare !== undefined) throw globalThis.__saveImageTest.failShare
              globalThis.__saveImageTest.shared.push(saved)
            }
          `,
        }
      }
      return nextLoad(url, context)
    },
  })
  save = await import('./save-image.ts')
})

after(() => {
  hooks?.deregister()
  delete (globalThis as any).__saveImageTest
})

function resetControl() {
  control.saved = []
  control.written = []
  control.closed = 0
  control.shared = []
  control.createdDirs = []
  control.deletedDirs = []
  control.cacheEntries = []
  control.failWrite = undefined
  control.failShare = undefined
}

test('the gallery name follows the bytes of the photo and strips path segments and leading dots', () => {
  assert.equal(save.galleryName({ mime: 'image/png', data: '', name: 'screenshot.jpg' }), 'screenshot.png')
  assert.equal(save.galleryName({ mime: 'image/jpeg', data: '', name: 'a/b:c.jpg' }), 'a_b_c.jpg')
  assert.equal(save.galleryName({ mime: 'image/webp', data: '' }), 'DS Bot.webp')
  assert.equal(save.galleryName({ mime: 'image/png', data: '', name: '..' }), 'DS Bot.png')
  assert.equal(save.galleryName({ mime: 'image/png', data: '', name: '.' }), 'DS Bot.png')
  assert.equal(save.galleryName({ mime: 'image/png', data: '', name: '...' }), 'DS Bot.png')
  assert.equal(save.galleryName({ mime: 'image/png', data: '', name: '.chart.png' }), 'chart.png')
  assert.equal(save.galleryName({ mime: 'image/png', data: '', name: '  ..hidden.jpg  ' }), 'hidden.png')
  assert.equal(save.galleryName({ mime: 'image/png', data: '', name: ' . . .png' }), 'DS Bot.png')
  assert.throws(
    () => save.galleryName({ mime: 'image/svg+xml', data: '' }),
    (error: { code?: string }) => error.code === 'unsupported-format',
  )
})

test('only Android 10 and later save to the gallery, and only with the module', async () => {
  resetControl()
  const photo = { mime: 'image/png', data: btoa('hello'), name: 'shot.png' }
  control.platform.OS = 'ios'
  assert.equal(save.canSaveToGallery(), false)
  control.platform.OS = 'android'
  control.platform.Version = 28
  assert.equal(save.canSaveToGallery(), false)
  await assert.rejects(() => save.saveImageToGallery(photo), (error: { code?: string }) => error.code === 'unsupported')

  control.platform.Version = 29
  assert.equal(save.canSaveToGallery(), true)
  control.native.DsBotMedia = undefined
  await assert.rejects(() => save.saveImageToGallery(photo), (error: { code?: string }) => error.code === 'unsupported')

  control.native.DsBotMedia = {
    saveImage: async (data: string, name: string, mime: string) => { control.saved.push({ data, name, mime }) },
  }
  await save.saveImageToGallery(photo)
  assert.deepEqual(control.saved, [{ data: btoa('hello'), name: 'shot.png', mime: 'image/png' }])
  // The gallery is told the standard spelling of a type.
  await save.saveImageToGallery({ mime: 'image/jpg', data: btoa('hello'), name: 'shot' })
  assert.deepEqual(control.saved[1], { data: btoa('hello'), name: 'shot.jpg', mime: 'image/jpeg' })
  assert.notEqual(save.saveFailure({ code: 'unsupported-format' }), save.saveFailure({ code: 'save-failed' }))
})

test('sharing writes under shared-photos with galleryName/galleryMime, prunes entries older than 30m, and rejects empty data', async () => {
  resetControl()
  const now = Date.now()
  const staleEntry: MockEntry = {
    name: `${now - 31 * 60_000}-old`,
    uri: `/mock-cache/shared-photos/${now - 31 * 60_000}-old`,
    deleted: false,
    delete() { this.deleted = true },
  }
  const freshEntry: MockEntry = {
    name: `${now - 5 * 60_000}-fresh`,
    uri: `/mock-cache/shared-photos/${now - 5 * 60_000}-fresh`,
    deleted: false,
    delete() { this.deleted = true },
  }
  control.cacheEntries = [staleEntry, freshEntry]

  await save.shareImage({ mime: 'IMAGE/JPG', data: btoa('hello'), name: '..' })
  assert.equal(staleEntry.deleted, true, 'stale shared-photos subdir older than 30 minutes must be pruned')
  assert.equal(freshEntry.deleted, false, 'recent shared-photos subdir must remain for async chooser targets')
  assert.equal(control.shared.length, 1)
  assert.equal(control.shared[0].name, 'DS Bot.jpg')
  assert.equal(control.shared[0].mime, 'image/jpeg')
  assert.match(control.shared[0].uri, /^\/mock-cache\/shared-photos\/\d+-[a-z0-9]+\/DS Bot\.jpg$/)
  assert.deepEqual([...control.written[0]], [...new TextEncoder().encode('hello')])
  assert.equal(control.closed, 1)

  // Extensionless / mismatched name follows real MIME so iOS share sheet infers image UTI.
  await save.shareImage({ mime: 'image/png', data: btoa('png'), name: 'shot' })
  assert.equal(control.shared[1].name, 'shot.png')
  await save.shareImage({ mime: 'image/png', data: btoa('png'), name: 'screenshot.jpg' })
  assert.equal(control.shared[2].name, 'screenshot.png')

  // Empty data is refused before creating any cache directory.
  const dirsBefore = control.createdDirs.length
  await assert.rejects(() => save.shareImage({ mime: 'image/png', data: '', name: 'empty.png' }))
  await assert.rejects(() => save.shareImage({ mime: 'image/png', data: '   ', name: 'blank.png' }))
  assert.equal(control.createdDirs.length, dirsBefore)
})

test('sharing deletes its temp directory when writing or opening the share sheet throws', async () => {
  resetControl()
  control.failWrite = new Error('disk full')
  await assert.rejects(() => save.shareImage({ mime: 'image/png', data: btoa('hello'), name: 'shot.png' }), /disk full/)
  assert.equal(control.closed, 1)
  assert.deepEqual(control.deletedDirs, control.createdDirs)

  resetControl()
  control.failShare = new Error('share sheet failed')
  await assert.rejects(() => save.shareImage({ mime: 'image/png', data: btoa('hello'), name: 'shot.png' }), /share sheet failed/)
  assert.equal(control.closed, 1)
  assert.deepEqual(control.deletedDirs, control.createdDirs)
})
