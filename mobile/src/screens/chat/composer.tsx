import * as Haptics from 'expo-haptics'
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react'
import { ActivityIndicator, Alert, Image, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { Bot, CapabilityItem, Room } from '../../connection.ts'
import { pickFiles, pickImages, prepareWebFiles } from '../../team/attachment-picker'
import { useTeam } from '../../team/context.tsx'
import { abortStagedAttachment, formatBytes, uploadAttachment, type PickedAttachment, type UploadedStage } from '../../team/upload.ts'
import { noteInput } from '../../ui/avatar/host.ts'
import { isZh, t } from '../../ui/i18n.ts'
import { ArrowUpIcon, CloseIcon, FileIcon, ImageIcon, PeopleIcon, PlusIcon, StopIcon } from '../../ui/icons.tsx'
import { Avatar } from '../../ui/marks.tsx'
import { radius, shadow, type as typeScale, type Palette } from '../../ui/tokens.ts'
import { enterHandler, submitProps } from './composer.enter'
import {
  activeComposerTrigger,
  applyMentionInsert,
  applyTriggerText,
  buildMentionItems,
  buildSlashItems,
  composerTriggerKey,
  estimateCaretAfterEdit,
  mentionCandidates,
  parseLocalSlashSubmit,
  reconcileSubmittedSlashDraft,
  type ComposerPickerItem,
  type ComposerTrigger,
  type LocalSlashAction,
} from './composer-picker.ts'
import { checkDocumentCount } from './documents.ts'
import {
  acquireSideSubmitLock,
  clearDraftTextIfUnchanged,
  draftSnapshotOf,
  draftTextOf,
  draftVersionOf,
  keepDraftText,
  subscribeDraftText,
  type DraftSnapshot,
} from './draft-text.ts'

export interface DraftAttachmentHandle {
  uploadId?: string
  stagedId?: string
  abort?: AbortController
  promise?: Promise<UploadedStage>
}

export interface DraftAttachment {
  item: PickedAttachment
  status: 'queued' | 'uploading' | 'ready' | 'error'
  progress: number
  stagedId?: string
  uploadId?: string
  error?: string
  promise?: Promise<UploadedStage>
  abort?: AbortController
  handle: DraftAttachmentHandle
}

const DEFAULT_MAX_IMAGE_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_CONCURRENT_PRE_UPLOADS = 2

// The composer card: min height 44, radius 22 (18 when multi-line), level-1
// shadow; send is a 36px accent circle. While the Bot runs and the draft is
// empty a stop button shows instead of send. "+" adds photos and files,
// pre-staging uploads immediately over chunked binary RPC so sending is instant.
export function Composer({
  chatKey,
  chatKind = 'bot',
  bot,
  room,
  bots = [],
  capabilities = [],
  canSide = false,
  canSchedules = false,
  canDetails = false,
  canMemory = false,
  name,
  running,
  canStop,
  canAttachImages,
  canAttachFiles,
  canChunkUpload,
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  sends,
  onSend,
  onCommand,
  onSlashAction,
  onStop,
  p,
  dark = false,
}: {
  chatKey: string
  chatKind?: 'bot' | 'room' | 'agent'
  bot?: Bot
  room?: Room
  bots?: Bot[]
  capabilities?: CapabilityItem[]
  canSide?: boolean
  canSchedules?: boolean
  canDetails?: boolean
  canMemory?: boolean
  name: string
  running: boolean
  canStop: boolean
  canAttachImages: boolean
  canAttachFiles: boolean
  canChunkUpload: boolean
  maxImageBytes?: number
  maxFileBytes?: number
  sends: boolean
  onSend: (text: string, attachments: DraftAttachment[]) => Promise<void>
  // A command the chat runs itself: 'kept' leaves the draft as typed; a promise clears it once it resolves true.
  onCommand?: (text: string, attachments: number) => 'none' | 'kept' | Promise<boolean>
  onSlashAction?: (action: Exclude<LocalSlashAction, { kind: 'error' }>) => Promise<void> | void
  onStop: () => void
  p: Palette
  dark?: boolean
}) {
  const { call, callBinary } = useTeam()
  const [initialDraft] = useState(() => draftSnapshotOf(chatKey))
  const [text, setText] = useState(initialDraft.text)
  const [caret, setCaret] = useState(initialDraft.text.length)
  const textRef = useRef(text)
  const caretRef = useRef(caret)
  const draftVersionRef = useRef(initialDraft.version)
  const [pendingSelection, setPendingSelection] = useState<{ start: number; end: number } | undefined>(undefined)
  const [attachments, setAttachments] = useState<DraftAttachment[]>([])
  const [preparing, setPreparing] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [pickError, setPickError] = useState<string | null>(null)
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null)
  const enterReleasePendingRef = useRef(false)
  const [awaitEnterRelease, setAwaitEnterRelease] = useState(false)
  const mountedRef = useRef(true)
  const attachmentsRef = useRef<DraftAttachment[]>([])
  const activeUploadsRef = useRef(0)
  const pendingQueueRef = useRef<string[]>([])
  const transferredIdsRef = useRef(new Set<string>())

  const insets = useSafeAreaInsets()
  const bottom = Math.max(insets.bottom, 10)
  const canAttach = canAttachImages || canAttachFiles
  const draft = text.trim()
  const ready = (draft !== '' || attachments.length > 0) && !preparing

  // Abort and clean up any unsent draft attachments on unmount.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      pendingQueueRef.current = []
      for (const entry of attachmentsRef.current) {
        if (transferredIdsRef.current.has(entry.item.id)) continue
        entry.handle.abort?.abort()
        const uploadId = entry.handle.uploadId ?? entry.uploadId
        const stagedId = entry.handle.stagedId ?? entry.stagedId
        if (uploadId || stagedId) {
          void abortStagedAttachment(call, { uploadId, id: stagedId })
        }
        entry.item.cleanup?.()
      }
      attachmentsRef.current = []
    }
  }, [call])

  const commitAttachments = useCallback((next: DraftAttachment[]) => {
    attachmentsRef.current = next
    if (mountedRef.current) setAttachments(next)
  }, [])

  const patchAttachment = useCallback((id: string, patch: Partial<DraftAttachment>) => {
    const next = attachmentsRef.current.map(entry => (entry.item.id === id ? { ...entry, ...patch } : entry))
    commitAttachments(next)
  }, [commitAttachments])

  const pumpUploads = useCallback(() => {
    if (!mountedRef.current) return
    while (activeUploadsRef.current < MAX_CONCURRENT_PRE_UPLOADS && pendingQueueRef.current.length > 0) {
      const nextId = pendingQueueRef.current.shift()!
      const entry = attachmentsRef.current.find(a => a.item.id === nextId)
      if (entry === undefined || entry.status !== 'queued') continue

      activeUploadsRef.current += 1
      const abort = new AbortController()
      const handle = entry.handle
      handle.abort = abort
      handle.uploadId = undefined
      const promise = uploadAttachment(entry.item, {
        call,
        callBinary,
        canChunkUpload,
        signal: abort.signal,
        onUploadId: (uploadId) => {
          handle.uploadId = uploadId
          patchAttachment(nextId, { uploadId })
        },
        onProgress: (loaded, total) => {
          const pct = total > 0 ? Math.min(1, loaded / total) : 1
          patchAttachment(nextId, { progress: pct })
        },
      })
      handle.promise = promise
      patchAttachment(nextId, { status: 'uploading', progress: 0.02, abort, promise, error: undefined })

      void promise.then((staged) => {
        handle.stagedId = staged.id
        handle.uploadId = undefined
        patchAttachment(nextId, { status: 'ready', progress: 1, stagedId: staged.id, uploadId: undefined })
      }, (failure) => {
        handle.uploadId = undefined
        if (abort.signal.aborted) return
        const msg = failure instanceof Error ? failure.message : String(failure)
        patchAttachment(nextId, { status: 'error', error: msg, uploadId: undefined })
      }).finally(() => {
        activeUploadsRef.current = Math.max(0, activeUploadsRef.current - 1)
        if (mountedRef.current) pumpUploads()
      })
    }
  }, [call, callBinary, canChunkUpload, patchAttachment])

  const enqueueItems = useCallback((items: PickedAttachment[]) => {
    if (items.length === 0) return
    if (!mountedRef.current) {
      for (const item of items) item.cleanup?.()
      return
    }
    const accepted: DraftAttachment[] = []
    let firstError: string | null = null
    // The host only keeps 20 staged files per device at once; a larger pick fails as a batch.
    try {
      checkDocumentCount(attachmentsRef.current.filter(entry => entry.item.kind === 'file').length
        + items.filter(item => item.kind === 'file').length)
    } catch (failure) {
      firstError = t(failure instanceof Error ? failure.message : String(failure))
    }
    for (const item of items) {
      if (item.kind === 'image' && !canAttachImages) {
        item.cleanup?.()
        continue
      }
      if (item.kind === 'file' && !canAttachFiles) {
        item.cleanup?.()
        continue
      }
      if (firstError !== null && item.kind === 'file') {
        item.cleanup?.()
        continue
      }
      const limit = item.kind === 'image' ? maxImageBytes : maxFileBytes
      if (item.size > limit) {
        firstError ??= `${item.name}: max ${formatBytes(limit)}`
        item.cleanup?.()
        continue
      }
      accepted.push({ item, status: 'queued', progress: 0, handle: {} })
      pendingQueueRef.current.push(item.id)
    }
    if (firstError !== null) setPickError(firstError)
    if (accepted.length > 0) {
      commitAttachments([...attachmentsRef.current, ...accepted])
      queueMicrotask(pumpUploads)
    }
  }, [canAttachFiles, canAttachImages, commitAttachments, maxFileBytes, maxImageBytes, pumpUploads])

  // Web remote: clipboard paste (Cmd/Ctrl+V screenshots & files) and drag-and-drop.
  useEffect(() => {
    if (Platform.OS !== 'web' || !canAttach || typeof window === 'undefined') return
    let dragDepth = 0

    const onPaste = (event: ClipboardEvent) => {
      const files: File[] = []
      const list = event.clipboardData?.files
      if (list && list.length > 0) {
        for (let i = 0; i < list.length; i += 1) {
          const f = list[i]
          if (f) files.push(f)
        }
      } else if (event.clipboardData?.items) {
        for (let i = 0; i < event.clipboardData.items.length; i += 1) {
          const item = event.clipboardData.items[i]
          if (item && item.kind === 'file') {
            const f = item.getAsFile()
            if (f) files.push(f)
          }
        }
      }
      if (files.length === 0) return
      event.preventDefault()
      setPickError(null)
      setPreparing(true)
      void prepareWebFiles(files, canAttachFiles ? 'auto' : 'image')
        .then(enqueueItems, err => { if (mountedRef.current) setPickError(t(err instanceof Error ? err.message : String(err))) })
        .finally(() => { if (mountedRef.current) setPreparing(false) })
    }

    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files')
    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      dragDepth += 1
      setDragging(true)
    }
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    }
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return
      dragDepth = Math.max(0, dragDepth - 1)
      if (dragDepth === 0) setDragging(false)
    }
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      dragDepth = 0
      setDragging(false)
      const files = Array.from(e.dataTransfer?.files ?? [])
      if (files.length === 0) return
      setPickError(null)
      setPreparing(true)
      void prepareWebFiles(files, canAttachFiles ? 'auto' : 'image')
        .then(enqueueItems, err => { if (mountedRef.current) setPickError(t(err instanceof Error ? err.message : String(err))) })
        .finally(() => { if (mountedRef.current) setPreparing(false) })
    }

    window.addEventListener('paste', onPaste)
    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('paste', onPaste)
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
    }
  }, [canAttach, canAttachFiles, enqueueItems])

  const clearPendingEnterRelease = useCallback(() => {
    if (!enterReleasePendingRef.current) return
    enterReleasePendingRef.current = false
    setAwaitEnterRelease(false)
  }, [])

  // Web remote: release the Enter guard on keyup or window blur so holding Enter
  // to accept a picker candidate cannot fire send() until the key is released.
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Enter') clearPendingEnterRelease()
    }
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', clearPendingEnterRelease)
    return () => {
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', clearPendingEnterRelease)
    }
  }, [clearPendingEnterRelease])

  // Sync external draft clears (e.g. an in-flight /side resolving after switching
  // away and back to this chatKey) while never clobbering newer user edits.
  useEffect(() => {
    const syncFromStore = (snapshot: DraftSnapshot, expectedText?: string) => {
      if (snapshot.version === draftVersionRef.current) return
      if (snapshot.text === textRef.current) {
        draftVersionRef.current = snapshot.version
        return
      }
      if (expectedText !== undefined && textRef.current !== expectedText) return
      draftVersionRef.current = snapshot.version
      textRef.current = snapshot.text
      caretRef.current = snapshot.text.length
      setText(snapshot.text)
      setCaret(snapshot.text.length)
    }
    const unsubscribe = subscribeDraftText(chatKey, syncFromStore)
    const current = draftSnapshotOf(chatKey)
    if (current.version !== draftVersionRef.current && textRef.current === initialDraft.text) {
      syncFromStore(current)
    }
    return unsubscribe
  }, [chatKey, initialDraft.text])

  const changeText = (value: string, nextCaret?: number) => {
    const prevText = textRef.current
    const nextPos = nextCaret !== undefined
      ? nextCaret
      : estimateCaretAfterEdit(prevText, value, caretRef.current)
    textRef.current = value
    caretRef.current = nextPos
    draftVersionRef.current = keepDraftText(chatKey, value)
    setText(value)
    setCaret(nextPos)
  }

  const mentionBots = useMemo(
    () => mentionCandidates({ chatKind, bot, room, bots }),
    [chatKind, bot, room, bots],
  )
  // Rendering and the Enter key both build candidates from a draft and caret; Enter
  // passes the latest refs so it never accepts a row from an older render.
  const pickerItemsFor = useCallback((value: string, at: number): { trigger: ComposerTrigger | null; items: ComposerPickerItem[] } => {
    const trigger = activeComposerTrigger(value, at, { mentionBots })
    if (trigger === null) return { trigger, items: [] }
    if (trigger.kind === 'mention') {
      return { trigger, items: buildMentionItems({
        chatKind,
        bot,
        room,
        bots,
        query: trigger.query,
        everyoneLabel: isZh() ? '所有人' : 'Everyone',
        membersLabel: count => t('{count} members', { count }),
      }) }
    }
    return { trigger, items: buildSlashItems({
      chatKind,
      bot,
      room,
      bots,
      capabilities,
      canSide,
      canSchedules,
      canDetails,
      canMemory,
      query: trigger.query,
      labels: {
        sideLabel: t('Side chat'),
        sideDesc: t('Ask without interrupting'),
        scheduleLabel: t('Scheduled task'),
        scheduleDesc: t('Open the scheduled tasks of this chat'),
        detailsLabel: t('Details'),
        detailsDesc: t('View conversation details'),
        memoryLabel: t('Memory'),
        memoryDesc: t('View and edit saved memories'),
        skillBadge: t('Skill'),
      },
    }) }
  }, [mentionBots, chatKind, bot, room, bots, capabilities, canSide, canSchedules, canDetails, canMemory])
  const picker = useMemo(() => pickerItemsFor(text, caret), [pickerItemsFor, text, caret])
  const trigger = picker.trigger
  const pickerItems = picker.items
  // Escape closes the picker for the token it was open on; a new token opens it again.
  const triggerKey = composerTriggerKey(trigger)
  const [dismissedTrigger, setDismissedTrigger] = useState<string | null>(null)
  useEffect(() => {
    if (dismissedTrigger !== null && dismissedTrigger !== triggerKey) setDismissedTrigger(null)
  }, [dismissedTrigger, triggerKey])
  const pickerOpen = pickerItems.length > 0 && (triggerKey === null || triggerKey !== dismissedTrigger)

  const pickCandidate = (item: ComposerPickerItem) => {
    const currentText = textRef.current
    const active = activeComposerTrigger(currentText, caretRef.current, { mentionBots })
    if (active === null) return
    void Haptics.selectionAsync()
    const applied = item.kind === 'mention'
      ? applyMentionInsert(currentText, active, item.insertText, mentionBots)
      : applyTriggerText(currentText, active, item.insertText)
    setPickError(null)
    changeText(applied.text, applied.caret)
    if (applied.caret !== applied.text.length) {
      setPendingSelection({ start: applied.caret, end: applied.caret })
    }
    inputRef.current?.focus()
  }

  useEffect(() => {
    if (pendingSelection === undefined) return
    const timer = setTimeout(() => setPendingSelection(undefined), 60)
    return () => clearTimeout(timer)
  }, [pendingSelection])

  const removeAttachment = (entry: DraftAttachment) => {
    entry.handle.abort?.abort()
    pendingQueueRef.current = pendingQueueRef.current.filter(id => id !== entry.item.id)
    const uploadId = entry.handle.uploadId ?? entry.uploadId
    const stagedId = entry.handle.stagedId ?? entry.stagedId
    if (uploadId || stagedId) {
      void abortStagedAttachment(call, { uploadId, id: stagedId })
    }
    entry.item.cleanup?.()
    commitAttachments(attachmentsRef.current.filter(a => a.item.id !== entry.item.id))
  }

  const retryAttachment = (entry: DraftAttachment) => {
    if (entry.status !== 'error') return
    patchAttachment(entry.item.id, { status: 'queued', progress: 0, error: undefined })
    pendingQueueRef.current.push(entry.item.id)
    queueMicrotask(pumpUploads)
  }

  // The message shows in the chat at once; the composer is free for the next one.
  const send = () => {
    const currentText = textRef.current
    const currentDraft = currentText.trim()
    const sending = attachmentsRef.current
    if ((currentDraft === '' && sending.length === 0) || preparing) return
    const command = onCommand?.(currentDraft, sending.length) ?? 'none'
    if (command === 'kept') return
    if (command !== 'none') {
      // The draft stays until the host accepts the command, and only if it was not edited meanwhile.
      setMenuOpen(false)
      const typed = textRef.current
      void command.then(done => {
        if (!done) return
        if (mountedRef.current) { if (textRef.current === typed) changeText('', 0) }
        else if (draftTextOf(chatKey) === typed) keepDraftText(chatKey, '')
      })
      return
    }
    if (onSlashAction !== undefined) {
      const slash = parseLocalSlashSubmit(currentDraft, {
        chatKind,
        bot,
        room,
        bots,
        capabilities,
        hasAttachments: sending.length > 0,
        canSide,
        canSchedules,
        canDetails,
        canMemory,
        errors: {
          sidePrivateOnly: t("Side chat is only available in a Bot's private chat."),
          sideNoAttachments: t('/side does not take attachments.'),
          sideNeedsQuestion: t('Write a question after /side.'),
          commandUnavailable: command => t('{command} is not available in this chat.', { command }),
          commandNoAttachments: command => t('{command} does not take attachments.', { command }),
          commandNoArgs: command => t('{command} does not take arguments.', { command }),
        },
      })
      if (slash !== null) {
        if (slash.kind === 'error') {
          setPickError(slash.message)
          return
        }
        if (slash.kind !== 'side') {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
          setPickError(null)
          setMenuOpen(false)
          changeText('', 0)
          void onSlashAction(slash)
          return
        }
        // The in-flight guard lives in the shared draft store, not on this instance:
        // switching away and back remounts the composer, and the new instance must
        // not fire a second side-ask while the first one is still awaiting its reply.
        const sideLock = acquireSideSubmitLock(chatKey)
        if (sideLock === null) return
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
        setPickError(null)
        setMenuOpen(false)
        const submitted = currentText
        const submittedVersion = draftVersionRef.current
        void (async () => {
          try {
            await onSlashAction(slash)
            reconcileSubmittedSlashDraft({
              mounted: mountedRef.current,
              submitted,
              submittedVersion,
              currentText: textRef.current,
              currentVersion: draftVersionRef.current,
              storedDraft: draftTextOf(chatKey),
              storedVersion: draftVersionOf(chatKey),
              clearMounted: () => changeText('', 0),
              clearStored: () => {
                clearDraftTextIfUnchanged(chatKey, submitted, submittedVersion)
              },
            })
          } catch (failure) {
            if (mountedRef.current) setPickError(t(failure instanceof Error ? failure.message : String(failure)))
          } finally {
            sideLock.release()
          }
        })()
        return
      }
    }
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    for (const entry of sending) transferredIdsRef.current.add(entry.item.id)
    pendingQueueRef.current = []
    setPickError(null)
    setMenuOpen(false)
    changeText('', 0)
    commitAttachments([])
    void onSend(currentDraft, sending)
  }

  const runPick = async (kind: 'images' | 'files') => {
    setMenuOpen(false)
    setPickError(null)
    setPreparing(true)
    try {
      const items = kind === 'images' ? await pickImages() : await pickFiles()
      enqueueItems(items)
    } catch (failure) {
      if (mountedRef.current) setPickError(t(failure instanceof Error ? failure.message : String(failure)))
    } finally {
      if (mountedRef.current) setPreparing(false)
    }
  }

  const onPressAttach = () => {
    if (canAttachImages && canAttachFiles) {
      // Android documents arrive over the system picker dialog; web & iOS use the inline menu.
      if (Platform.OS === 'android') {
        Alert.alert(t('Add attachments'), undefined, [
          { text: t('Cancel'), style: 'cancel' },
          { text: t('Photos'), onPress: () => void runPick('images') },
          { text: t('Files'), onPress: () => void runPick('files') },
        ], { cancelable: true })
        return
      }
      setMenuOpen(open => !open)
    } else if (canAttachImages) {
      void runPick('images')
    } else if (canAttachFiles) {
      void runPick('files')
    }
  }

  const multi = text.includes('\n') || text.length > 80 || attachments.length > 0 || menuOpen || pickerOpen || pickError !== null || dragging
  return (
    <View style={{ marginBottom: bottom }}>
      <View style={[styles.card, { backgroundColor: p.card, borderRadius: multi ? radius.composerLong : radius.composer, borderColor: dragging ? p.accent : p.line2 }]}>
        {pickerOpen ? (
          <ScrollView
            style={[styles.pickerWrap, { borderBottomColor: p.line }]}
            contentContainerStyle={styles.pickerContent}
            keyboardShouldPersistTaps="always"
            nestedScrollEnabled
            showsVerticalScrollIndicator={false}
            accessibilityLabel={trigger?.kind === 'command' ? t('Commands') : t('Mention')}
          >
            {pickerItems.map(item => (
              <Pressable
                key={item.key}
                accessibilityRole="button"
                accessibilityLabel={item.kind === 'command' ? `${item.command} ${item.label}` : `@${item.label}`}
                onPress={() => pickCandidate(item)}
                style={({ pressed }) => [styles.pickerRow, pressed && { backgroundColor: p.hover }]}
              >
                {item.kind === 'mention' ? (
                  item.bot !== undefined ? (
                    <Avatar bot={item.bot} dark={dark} size={28} ring={p.card} />
                  ) : (
                    <View style={[styles.icon, { backgroundColor: p.hover }]}>
                      <PeopleIcon size={15} color={p.ink2} />
                    </View>
                  )
                ) : (
                  <View style={[styles.icon, { backgroundColor: p.hover }]}>
                    <Text style={[typeScale.small, { color: p.accent, fontWeight: '700' }]}>/</Text>
                  </View>
                )}
                <View style={styles.pickerText}>
                  <View style={styles.pickerTitleRow}>
                    <Text style={[typeScale.small, { color: p.ink, fontWeight: '600', flexShrink: 1 }]} numberOfLines={1}>
                      {item.kind === 'command' ? item.command : item.label}
                    </Text>
                    {item.kind === 'command' && item.badge !== undefined ? (
                      <View style={[styles.chip, { backgroundColor: p.hover }]}>
                        <Text style={[typeScale.caption, { color: p.ink3, fontWeight: '500' }]}>{item.badge}</Text>
                      </View>
                    ) : null}
                  </View>
                  {item.description !== '' ? (
                    <Text style={[typeScale.caption, { color: p.ink3 }]} numberOfLines={1}>
                      {item.description}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
            ))}
          </ScrollView>
        ) : null}
        {dragging ? (
          <View style={[styles.dropHint, { borderColor: p.accent }]}>
            <Text style={[typeScale.small, { color: p.accent, fontWeight: '500' }]}>{t('Drop photos or files to attach')}</Text>
          </View>
        ) : null}
        {pickError !== null ? (
          <View style={styles.pickErrorRow}>
            <Text accessibilityRole="alert" style={[typeScale.small, { color: p.danger, flex: 1, minWidth: 0 }]} numberOfLines={2}>{pickError}</Text>
            <Pressable accessibilityRole="button" accessibilityLabel={t('Dismiss')} hitSlop={8} onPress={() => setPickError(null)} style={styles.pickErrorClose}>
              <CloseIcon size={12} color={p.ink3} />
            </Pressable>
          </View>
        ) : null}
        {menuOpen && canAttachImages && canAttachFiles ? (
          <View style={[styles.attachMenu, { borderBottomColor: p.line }]}>
            <Pressable accessibilityRole="button" onPress={() => void runPick('images')}
              style={({ pressed }) => [styles.attachMenuItem, pressed && { backgroundColor: p.hover }]}>
              <ImageIcon size={17} color={p.ink2} />
              <Text style={[typeScale.small, { color: p.ink, fontWeight: '500' }]}>{t('Photos')}</Text>
            </Pressable>
            <View style={[styles.attachMenuDivider, { backgroundColor: p.line }]} />
            <Pressable accessibilityRole="button" onPress={() => void runPick('files')}
              style={({ pressed }) => [styles.attachMenuItem, pressed && { backgroundColor: p.hover }]}>
              <FileIcon size={17} color={p.ink2} />
              <Text style={[typeScale.small, { color: p.ink, fontWeight: '500' }]}>{t('Files')}</Text>
            </Pressable>
          </View>
        ) : null}
        {attachments.length > 0 || preparing ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={styles.attachments} keyboardShouldPersistTaps="handled">
            {attachments.map(entry => {
              const uploading = entry.status === 'uploading' || entry.status === 'queued'
              const failed = entry.status === 'error'
              if (entry.item.kind === 'image' && entry.item.previewUri !== undefined) {
                return (
                  <View key={entry.item.id} style={styles.thumbWrap}>
                    <Pressable onPress={failed ? () => retryAttachment(entry) : undefined} style={[styles.photoBox, { backgroundColor: p.hover, borderColor: failed ? p.danger : p.line }]}>
                      <Image source={{ uri: entry.item.previewUri }} style={styles.photo} resizeMode="cover" />
                      {uploading ? (
                        <View style={styles.progressTrack}>
                          <View style={[styles.progressFill, { backgroundColor: p.accent, width: `${Math.max(8, Math.round(entry.progress * 100))}%` }]} />
                        </View>
                      ) : null}
                      {failed ? (
                        <View style={styles.failedBadge}>
                          <Text style={[typeScale.caption, { color: '#fff', fontWeight: '600' }]}>{t('Retry')}</Text>
                        </View>
                      ) : null}
                    </Pressable>
                    <Pressable accessibilityRole="button" accessibilityLabel={t('Remove')} hitSlop={8} onPress={() => removeAttachment(entry)}
                      style={[styles.unpick, { backgroundColor: p.ink }]}>
                      <CloseIcon size={10} color={p.main} />
                    </Pressable>
                  </View>
                )
              }
              const pctLabel = uploading && entry.progress > 0 ? `${Math.round(entry.progress * 100)}%` : ''
              const sub = failed
                ? t('Retry')
                : [formatBytes(entry.item.size), pctLabel || (uploading ? t('Uploading…') : '')].filter(Boolean).join(' · ')
              return (
                <View key={entry.item.id} style={styles.fileWrap}>
                  <Pressable onPress={failed ? () => retryAttachment(entry) : undefined}
                    style={[styles.fileChip, { backgroundColor: p.hover, borderColor: failed ? p.danger : p.line2 }]}>
                    <FileIcon size={18} color={failed ? p.danger : p.ink2} />
                    <View style={styles.fileMeta}>
                      <Text style={[typeScale.caption, { color: p.ink, fontWeight: '500' }]} numberOfLines={1}>{entry.item.name}</Text>
                      <Text style={[typeScale.caption, { color: failed ? p.danger : p.ink3 }]} numberOfLines={1}>{sub}</Text>
                    </View>
                    {uploading ? (
                      <View style={styles.fileProgressTrack}>
                        <View style={[styles.progressFill, { backgroundColor: p.accent, width: `${Math.max(8, Math.round(entry.progress * 100))}%` }]} />
                      </View>
                    ) : null}
                  </Pressable>
                  <Pressable accessibilityRole="button" accessibilityLabel={t('Remove')} hitSlop={8} onPress={() => removeAttachment(entry)}
                    style={[styles.unpick, { backgroundColor: p.ink }]}>
                    <CloseIcon size={10} color={p.main} />
                  </Pressable>
                </View>
              )
            })}
            {preparing ? <View style={[styles.photoBox, { backgroundColor: p.hover, borderColor: p.line, alignItems: 'center', justifyContent: 'center' }]}><ActivityIndicator color={p.ink3} /></View> : null}
          </ScrollView>
        ) : null}
        <View style={styles.line}>
          {canAttach ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={canAttachFiles ? t('Add attachments') : t('Add photos')}
              disabled={preparing}
              onPress={onPressAttach}
              hitSlop={6}
              style={styles.attach}
            >
              <PlusIcon size={20} color={menuOpen ? p.accent : p.ink2} />
            </Pressable>
          ) : null}
          <TextInput
            ref={inputRef}
            value={text}
            selection={pendingSelection}
            onChangeText={next => { noteInput(); changeText(next) }}
            onSelectionChange={event => {
              const end = event.nativeEvent.selection.end
              caretRef.current = end
              setCaret(end)
              if (pendingSelection !== undefined && end === pendingSelection.end) setPendingSelection(undefined)
            }}
            onFocus={() => { if (menuOpen) setMenuOpen(false) }}
            onBlur={clearPendingEnterRelease}
            placeholder={t('Message {name}', { name })}
            placeholderTextColor={p.ink3}
            multiline
            {...submitProps(sends)}
            onKeyPress={enterHandler(
              sends,
              send,
              pickerOpen
                ? () => {
                    const fresh = pickerItemsFor(textRef.current, caretRef.current)
                    if (fresh.items.length === 0 || composerTriggerKey(fresh.trigger) === dismissedTrigger) {
                      if (sends) send()
                      return
                    }
                    enterReleasePendingRef.current = true
                    setAwaitEnterRelease(true)
                    pickCandidate(fresh.items[0])
                  }
                : undefined,
              () => enterReleasePendingRef.current || awaitEnterRelease,
              pickerOpen
                ? () => setDismissedTrigger(composerTriggerKey(activeComposerTrigger(textRef.current, caretRef.current, { mentionBots })))
                : undefined,
            )}
            onSubmitEditing={sends ? send : undefined}
            style={[styles.input, { color: p.ink, paddingLeft: canAttach ? 2 : 6 }]}
            accessibilityLabel={t('Message {name}', { name })}
          />
          {running && canStop && !ready
            ? <Pressable accessibilityRole="button" accessibilityLabel={t('Stop')} onPress={onStop} hitSlop={6}
                style={[styles.send, { backgroundColor: p.accent }]}>
                <StopIcon size={14} />
              </Pressable>
            : <Pressable accessibilityRole="button" accessibilityLabel={t('Send')} disabled={!ready} onPress={send} hitSlop={6}
                style={[styles.send, { backgroundColor: p.accent, opacity: ready ? 1 : 0.35 }]}>
                <ArrowUpIcon size={18} />
              </Pressable>}
        </View>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  pickerWrap: { borderBottomWidth: StyleSheet.hairlineWidth, marginBottom: 4, maxHeight: 204 },
  pickerContent: { paddingVertical: 2 },
  pickerRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 10, paddingVertical: 8, minHeight: 44, borderRadius: 10 },
  pickerText: { flex: 1, minWidth: 0, gap: 1 },
  pickerTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  icon: { width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  chip: { paddingHorizontal: 6, paddingVertical: 1, borderRadius: 6 },
  dropHint: { marginHorizontal: 4, marginBottom: 6, paddingVertical: 8, paddingHorizontal: 12, borderRadius: 12, borderWidth: 1, borderStyle: 'dashed', alignItems: 'center' },
  attachMenu: { flexDirection: 'row', alignItems: 'center', borderBottomWidth: StyleSheet.hairlineWidth, marginBottom: 4, paddingBottom: 4 },
  attachMenuItem: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, minHeight: 44, borderRadius: 10 },
  attachMenuDivider: { width: StyleSheet.hairlineWidth, height: 18 },
  card: { marginHorizontal: 12, paddingHorizontal: 7.5, paddingVertical: 7.5, borderWidth: 0.5, ...shadow(1) },
  line: { flexDirection: 'row', alignItems: 'flex-end' },
  attachments: { gap: 10, paddingHorizontal: 6, paddingTop: 8, paddingBottom: 8, alignItems: 'center' },
  thumbWrap: { position: 'relative' },
  photoBox: { width: 64, height: 64, borderRadius: 12, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth },
  photo: { width: '100%', height: '100%' },
  progressTrack: { position: 'absolute', left: 0, right: 0, bottom: 0, height: 3, backgroundColor: 'rgba(0,0,0,0.28)' },
  fileProgressTrack: { position: 'absolute', left: 0, right: 0, bottom: 0, height: 2, backgroundColor: 'rgba(0,0,0,0.12)' },
  progressFill: { height: '100%' },
  failedBadge: { position: 'absolute', inset: 0, backgroundColor: 'rgba(0,0,0,0.55)', alignItems: 'center', justifyContent: 'center' },
  fileWrap: { position: 'relative' },
  fileChip: { flexDirection: 'row', alignItems: 'center', gap: 9, height: 64, maxWidth: 212, minWidth: 136, paddingLeft: 12, paddingRight: 18, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  fileMeta: { flex: 1, minWidth: 0, gap: 1 },
  unpick: { position: 'absolute', top: -5, right: -5, width: 20, height: 20, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  pickErrorRow: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingLeft: 12, paddingRight: 2, paddingTop: 4, paddingBottom: 2 },
  pickErrorClose: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  attach: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  input: { flex: 1, fontSize: 16, lineHeight: 22, paddingTop: 7, paddingBottom: 7, paddingRight: 6, maxHeight: 130 },
  send: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
})
