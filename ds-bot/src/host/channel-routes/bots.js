// Bot lifecycle, work/turn control, appearance, and avatar library channel routes.

export function botRoutes(rt, ch) {
  return {
    'create-bot': {
      handler: async ({ body }) => {
        await rt.bootstrap()
        return await rt.createBot({
          name: body.name,
          role: body.role,
          color: body.color,
          instructions: body.instructions,
          duty: body.duty,
          brief: body.brief,
          avatar: body.avatar,
          model: body.model,
          effort: body.effort,
          workDir: body.workDir,
          extraDirs: body.extraDirs,
          agentPreset: body.agentPreset,
          workMode: body.workMode,
          workerModel: body.workerModel,
          section: body.section,
          sectionId: body.sectionId,
        })
      },
    },
    'update-bot': {
      handler: async ({ body }) => {
        await rt.load()
        return await rt.updateBot(body.id, body)
      },
    },
    'set-all-work-mode': {
      handler: async ({ body }) => {
        await rt.load()
        return await rt.setAllWorkMode(body.workMode, { changeWorkMode: body.changeWorkMode === true })
      },
    },
    'duplicate-bot': {
      handler: async ({ body }) => {
        await rt.load()
        return await rt.duplicateBot(body.id)
      },
    },
    'delete-bot': {
      handler: async ({ body }) => {
        await rt.load()
        await rt.deleteBot(body.id)
        return ch.view()
      },
    },
    'private-release': {
      handler: async ({ body }) => {
        await rt.load()
        await rt.releaseArchive(String(body.id ?? ''))
        return ch.view()
      },
    },
    'set-main': {
      handler: async ({ body }) => {
        await rt.load()
        await rt.setMain(body.id, body.main !== false, {
          primary: body.primary === true,
          replace: typeof body.replace === 'string' ? body.replace : undefined,
        })
        return ch.view()
      },
    },
    'set-flags': {
      handler: async ({ body }) => {
        await rt.load()
        return await rt.setFlags(body.id, body)
      },
    },
    'stop-chat': {
      handler: async ({ body }) => await rt.stopChat(String(body.botId ?? '')),
    },
    'bot-move-to-background': {
      handler: () => {
        throw ch.fail('Moving a live turn to a background task has been retired. Queue your message or delegate to another Bot.', 'bot/unsupported')
      },
    },
    'bot-steer-queue': {
      handler: async ({ body }) => {
        await rt.load()
        const sessionId = typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : undefined
        const botId = sessionId === undefined ? undefined : rt.chatOwners.get(sessionId)
        if (sessionId === undefined || botId === undefined
          || (typeof rt.chatOf === 'function' && rt.chatOf(botId) !== sessionId)
          || rt.groupOwners.has(sessionId) || rt.taskOwners?.has(sessionId)) {
          throw ch.fail('Unknown Bot session', 'bot/not-found')
        }
        const ids = Array.isArray(body.ids) ? body.ids.filter(id => typeof id === 'string' && id !== '') : undefined
        return rt.steerQueued?.(sessionId, ids) ?? { steered: 0 }
      },
    },
    'bot-stop-task': {
      handler: () => {
        throw ch.fail('Per-Bot background task sessions were retired (#2808).', 'bot/unsupported')
      },
    },
    'bot-task-send': {
      handler: () => {
        throw ch.fail('Per-Bot background task sessions were retired (#2808).', 'bot/unsupported')
      },
    },
    'bot-task-read': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        const bot = rt.botOf(String(body.botId ?? ''))
        if (bot === undefined) throw ch.fail('Unknown Bot', 'bot/not-found')
        return await rt.taskPage(bot.id, String(body.taskId ?? ''), body.cursor, body.steps === true)
      },
    },
  }
}

export function workRoutes(rt, ch) {
  return {
    // Give up one wait for a hand-off that will not come back: only that sub-work
    // closes, with an explicit result for the work above it.
    'abandon-work': {
      handler: async ({ body }) => {
        await rt.load()
        if (rt.abandonWork?.(String(body.id ?? '')) !== true) throw ch.fail('That wait is no longer open', 'bot/stale')
        return true
      },
    },
    'resume-work': {
      handler: async ({ body }) => {
        await rt.load()
        if (typeof body.id !== 'string' || body.id.trim() === '' || await rt.resumePausedWork?.(body.id.trim()) !== true) {
          throw ch.fail('That paused work is no longer open', 'bot/stale')
        }
        return true
      },
    },
    'cancel-work': {
      handler: async ({ body }) => {
        await rt.load()
        if (typeof body.id !== 'string' || body.id.trim() === '' || await rt.cancelWorkByUser?.(body.id.trim(), typeof body.reason === 'string' && body.reason.trim() !== '' ? body.reason.trim() : undefined) !== true) {
          throw ch.fail('That work is no longer open', 'bot/stale')
        }
        return true
      },
    },
    'resume-room-pause': {
      handler: async ({ body }) => {
        await rt.load()
        if (typeof body.roomId !== 'string' || body.roomId.trim() === '' || await rt.resumeRoomPause?.(body.roomId.trim()) !== true) {
          throw ch.fail('That group is not paused', 'bot/stale')
        }
        return true
      },
    },
    // The repair card's Retry, once the user fixed what failed the Bot's turn.
    resume: {
      handler: async ({ body }) => {
        await rt.load()
        if (rt.readOnly?.() !== undefined) throw ch.fail(rt.readOnly(), 'bot/read-only')
        const bot = rt.botOf(String(body.botId ?? ''))
        if (bot === undefined) throw ch.fail('Unknown Bot', 'bot/not-found')
        await rt.resumeBot(bot, {
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
          roomId: typeof body.roomId === 'string' ? body.roomId : undefined,
        })
        return true
      },
    },
    // Start a fresh part: recovery after overflow/block/repeated failures, or manual `/new-part`.
    'new-part': {
      handler: async ({ body }) => {
        await rt.load()
        const botId = String(body.botId ?? '')
        const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() !== '' ? body.sessionId.trim() : undefined
        return await rt.recoverNewPart(botId, sessionId, {
          manual: body?.manual === true,
          clean: body?.clean === true,
        })
      },
    },
    // Recovery when a Bot's foreground Session is gone from the Session library (#1929).
    'recover-session': {
      handler: async ({ body }) => {
        await rt.load()
        const botId = String(body.botId ?? '')
        return await rt.recoverMissingSession(botId)
      },
    },
    'approval-answer': {
      readOnly: true,
      handler: async ({ body, remote }) => {
        if (body.choice === 'always') {
          if (remote) throw ch.fail('Always allow is available on the computer', 'bot/refused')
          const readOnly = rt.readOnly()
          if (readOnly !== undefined) throw ch.fail(readOnly, 'bot/read-only')
        }
        await rt.answerApproval(body.id, body.choice)
        return true
      },
    },
    // Stopping parks the active goal synchronously at stop entry (inside stopMemberWork /
    // stopRoomWork) so partial failures still park it, while post-stop messages are never overwritten.
    'stop-member-work': {
      handler: async ({ body }) => await rt.stopMemberWork(String(body.roomId ?? ''), String(body.botId ?? '')),
    },
    'stop-room-work': {
      handler: async ({ body }) => await rt.stopRoomWork(String(body.roomId ?? '')),
    },
    'stop-agent': {
      handler: async ({ body }) => await rt.stopAgent(
        String(body.agentId ?? ''),
        typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : undefined,
      ),
    },
    'stop-subagent': {
      handler: async ({ body }) => await rt.stopSubagent(
        String(body.sessionId ?? ''),
        typeof body.parentSessionId === 'string' && body.parentSessionId !== '' ? body.parentSessionId : undefined,
      ),
    },
  }
}

export function appearanceRoutes(rt) {
  return {
    // Background pictures and a chat's own background (appearance.js).
    'background-add': {
      handler: async ({ body }) => {
        await rt.load()
        return await rt.backgroundAdd(body.image)
      },
    },
    'background-picture': {
      readOnly: true,
      handler: async ({ body }) => await rt.backgroundPicture(body.id),
    },
    'set-chat-background': {
      handler: async ({ body }) => {
        await rt.load()
        return await rt.setChatBackground(body)
      },
    },
  }
}

export function avatarRoutes(rt) {
  return {
    // The avatar library: photos the user imported once, kept beside the team.
    'avatar-library': {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        return await rt.avatarLibraryView({ offset: body.offset, limit: body.limit })
      },
    },
    'avatar-import': {
      handler: async ({ body }) => {
        await rt.load()
        return await rt.avatarLibraryImport(Array.isArray(body.items) ? body.items : [])
      },
    },
    'avatar-delete': {
      handler: async ({ body }) => {
        await rt.load()
        return await rt.avatarLibraryDelete(String(body.id ?? ''))
      },
    },
  }
}
