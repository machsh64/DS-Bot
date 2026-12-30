// Group rooms, goals/tasks, folders, DSH agents, and sidebar sections channel routes.

export function roomRoutes(rt, ch) {
  return {
    'room-progress': {
      readOnly: true,
      handler: async ({ body }) => {
        // Any part id of the group's own Session means the group itself.
        const room = rt.roomOf(body.roomId) ?? rt.roomOf(rt.pastOwners.get(body.roomId)?.roomId)
        const targetRoomId = room?.id ?? body.roomId
        const hasProgress = room !== undefined && [...rt.roomProgress.values()].some(entry => entry.roomId === room.id)
        if (hasProgress && typeof rt.ledger?.openAsync === 'function') {
          await rt.ledger.openAsync(`group-${room.id}`)
        }
        return [...rt.roomProgress.entries()]
          .filter(([, entry]) => entry.roomId === targetRoomId)
          .map(([callId, entry]) => ({
            callId,
            replies: rt.groupRows(entry.roomId, entry.from, undefined, entry.anchor),
            speaking: entry.slots.filter(slot => slot.status === 'speaking').map(slot => slot.id),
          }))
      },
    },
    // Search a group's messages, newest first, each hit with its neighbours.
    // `before` (a seq) or `offset` continues into older hits.
    'group-search': {
      handler: async ({ body }) => {
        await rt.load()
        const room = rt.roomOf(body.roomId) ?? rt.roomOf(rt.pastOwners.get(body.roomId)?.roomId)
        if (room === undefined) throw ch.fail('Unknown group chat', 'bot/not-found')
        if (typeof rt.ledger?.openAsync === 'function') await rt.ledger.openAsync(`group-${room.id}`)
        return rt.groupSearch(room.id, body.query, { before: body.before, offset: body.offset })
      },
    },
    // The rows a settled round of a group chat shows, from its book.
    'group-rows': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        const room = rt.roomOf(body.roomId) ?? rt.roomOf(rt.pastOwners.get(body.roomId)?.roomId)
        const from = Number(body.from)
        const to = body.to === undefined ? undefined : Number(body.to)
        if (room === undefined || !Number.isInteger(from) || (to !== undefined && !Number.isInteger(to))) {
          return { rows: [], open: false, speaking: [] }
        }
        if (typeof rt.ledger?.openAsync === 'function') await rt.ledger.openAsync(`group-${room.id}`)
        const rowsView = rt.groupRowsView(room.id, from, to, typeof body.anchor === 'string' ? body.anchor : undefined)
        // The newest call's rows grow while the group works; who is answering shows under them.
        const active = rowsView.open && rt.roomActive(room.id)
        const speaking = active
          ? [...rt.roomProgress.values()].filter(round => round.roomId === room.id).flatMap(round => round.slots.filter(slot => slot.status === 'speaking').map(slot => slot.id))
          : []
        return { ...rowsView, active, speaking }
      },
    },
    'group-relay-replies': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        const room = rt.roomOf(body.sessionId) ?? rt.roomOf(rt.pastOwners.get(body.sessionId)?.roomId)
        if (room !== undefined && typeof rt.ledger?.openAsync === 'function') await rt.ledger.openAsync(`group-${room.id}`)
        return rt.groupRelayReplies(body.sessionId, body.preview)
      },
    },
    'create-room': {
      handler: async ({ body }) => {
        await rt.load()
        const room = await rt.createRoom({
          members: Array.isArray(body.members) ? body.members : [],
          name: body.name,
          avatar: body.avatar,
          section: body.section,
          sectionId: body.sectionId,
          ...(typeof body.admin === 'string' ? { admin: body.admin } : {}),
        })
        if (body.greet === true) await rt.greetRoom(room.id).catch(error => rt.warn('ds-bot: greeting in %s failed: %s', room.name, error))
        return room
      },
    },
    'update-room': {
      handler: async ({ body }) => {
        await rt.load()
        const { room, changes } = await rt.updateRoom(body.id, {
          name: body.name,
          avatar: body.avatar,
          notice: body.notice,
          mode: body.mode,
          admin: body.admin,
          members: Array.isArray(body.members) ? body.members : undefined,
          add: Array.isArray(body.add) ? body.add : undefined,
          remove: Array.isArray(body.remove) ? body.remove : undefined,
          workDir: body.workDir,
          extraDirs: body.extraDirs,
          permission: body.permission,
          section: body.section,
          sectionId: body.sectionId,
        })
        return { room: ch.view().rooms.find(entry => entry.id === room.id), changes }
      },
    },
    'delete-room': {
      handler: async ({ body }) => {
        await rt.load()
        await rt.deleteRoom(body.id)
        return ch.view()
      },
    },
    // The user ticks, removes, or clears completed shared to-dos in the group's
    // details; members read and change the same list with the group_todo tool.
    'room-todo': {
      handler: async ({ body }) => {
        await rt.load()
        const room = rt.roomOf(String(body.roomId ?? ''))
        if (room === undefined) throw ch.fail('Unknown group chat', 'room/not-found')
        if (body.action === 'clear') {
          const removed = await rt.clearDoneRoomTodos(room.id)
          return { removed: removed.length, todos: room.todos ?? [] }
        }
        if (body.action === 'remove') {
          const item = await rt.removeRoomTodo(room.id, String(body.id ?? ''))
          return { item, todos: room.todos ?? [] }
        }
        const item = await rt.setRoomTodoDone(room.id, String(body.id ?? ''), typeof body.done === 'boolean' ? body.done : undefined)
        return { item, todos: room.todos ?? [] }
      },
    },
  }
}

export function goalTaskRoutes(rt, ch) {
  return {
    'goal-draft': {
      handler: async ({ body }) => {
        await rt.load()
        const result = await rt.goalDraft(String(body.roomId ?? ''), body.text)
        if (result.error !== undefined) throw ch.fail(result.error, result.code ?? 'bot/refused')
        return ch.view()
      },
    },
    'goal-control': {
      handler: async ({ body }) => {
        await rt.load()
        const result = await rt.goalControl(String(body.roomId ?? ''), body)
        if (result.error !== undefined) throw ch.fail(result.error, result.code ?? 'bot/refused')
        return ch.view()
      },
    },
    // The task board's two panel actions. A note the user adds is kept on the task
    // and posted into the group as the user's own message that calls its owner, so
    // the Bot acts on it where the work runs, as if the user had typed it there.
    'task-note': {
      handler: async ({ body }) => {
        await rt.load()
        const roomId = String(body.roomId ?? '')
        const result = rt.taskNote(roomId, String(body.id ?? ''), body.text)
        if (result.error !== undefined) throw ch.fail(result.error, 'bot/refused')
        const bot = rt.botOf(result.task.botId)
        const room = rt.roomOf(roomId)
        await rt.save()
        if (bot !== undefined && room?.members.includes(bot.id)) {
          await rt.sendUser({
            sessionId: roomId,
            content: [{ type: 'text', text: `@${bot.name} ${result.task.notes.at(-1).text}` }],
          })
        }
        return ch.view()
      },
    },
    'task-cancel': {
      handler: async ({ body }) => {
        await rt.load()
        const result = rt.taskCancel(String(body.roomId ?? ''), String(body.id ?? ''))
        if (result.error !== undefined) throw ch.fail(result.error, 'bot/refused')
        await rt.save()
        return ch.view()
      },
    },
  }
}

export function folderRoutes(rt) {
  const folderAction = (endpoint) => async ({ body, signal }) => {
    await rt.load()
    return await rt.folderEndpoint(endpoint, body, signal)
  }
  return {
    folders: { handler: folderAction('folders') },
    'folder-pick': { handler: folderAction('folder-pick') },
    'folder-list': { handler: folderAction('folder-list') },
    'folder-mkdir': { handler: folderAction('folder-mkdir') },
    'team-workspace': {
      handler: async ({ body }) => {
        await rt.load()
        return { team: await rt.setTeamWorkspace(String(body.path ?? '')) }
      },
    },
  }
}

export function agentRoutes(rt, ch) {
  return {
    'add-agent': {
      handler: async ({ body }) => {
        await rt.load()
        return await rt.addAgent(body.agentPreset)
      },
    },
    'agent-chat': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        return await rt.agentPage(String(body.agentId ?? ''), body.cursor ?? undefined, body.steps === true)
      },
    },
    'agent-session': {
      handler: async ({ body }) => {
        await rt.load()
        return { sessionId: await rt.createAgentSession(body.agentId, body.workspaceId, body.agentPreset, body.workDir) }
      },
    },
    'agent-adopt': {
      handler: async ({ body }) => {
        await rt.load()
        return { sessionId: await rt.adoptAgentSession(body.agentId, body.sessionId) }
      },
    },
    'agent-archive': {
      handler: async ({ body }) => {
        await rt.load()
        await rt.archiveAgentSession(body.agentId, body.sessionId)
        return true
      },
    },
    'agent-rename': {
      handler: async ({ body }) => {
        await rt.load()
        await rt.renameAgentSession(body.agentId, body.sessionId, body.title)
        return true
      },
    },
    'session-fork': {
      handler: async ({ body }) => {
        await rt.load()
        return await rt.forkAgentSession(
          String(body.sessionId ?? ''), Number.isSafeInteger(body.atSeq) ? { atSeq: body.atSeq } : {},
        )
      },
    },
    'remove-agent': {
      handler: async ({ body }) => {
        await rt.load()
        await rt.removeAgent(body.agentId)
        return ch.view()
      },
    },
  }
}

export function sectionRoutes(rt, ch) {
  const { state } = rt
  return {
    'section-save': {
      handler: async ({ body }) => {
        await rt.load()
        const saved = await rt.saveSection(body)
        if (body.withRevision !== true) return saved
        // Read the current section and revision together: a concurrent save may have won.
        const section = state.sections?.find(entry => entry.id === saved.id)
        return { section: section ? { ...section } : null, revision: state.revision }
      },
    },
    'section-order': {
      handler: async ({ body }) => {
        await rt.load()
        await rt.reorderSections(body.ids)
        return ch.view()
      },
    },
    'section-delete': {
      handler: async ({ body }) => {
        await rt.load()
        await rt.deleteSection(body.id)
        return ch.view()
      },
    },
  }
}
