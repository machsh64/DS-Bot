// The host entry DSH loads. It imports the host itself inside `apply`, so a host module
// that fails to load (a dependency the host resolves to another version, #1237) fails
// this entry's activation instead of its import. DSH leaves the browser half out for an
// entry that never imported; with DSH's own settings shell turned off by the bundle
// patch, nothing would then open Settings or switch back to the classic view. After a
// failed activation the browser half still loads: it says the Bot team did not start,
// and Settings and its Mode switch keep working.
export { name, inject } from './src/host/entry.js'

export async function apply(ctx, config = {}) {
  const host = await import('./index.js')
  // On unless switched off. A profile's own `bot` row replaces the whole config of the shipped
  // one, so a row that only sets `workspace` (the Docker image has one) says nothing about it.
  // `mode: off` is what the setting of a Bot calls it.
  const { enabled: enabledSetting, mode, ...options } = config.codeMode ?? {}
  const enabled = enabledSetting !== false && mode !== 'off'
  let codeMode
  let codeConfig
  let installBotCodeMode
  let failure
  // Code Mode needs packages that an older host lacks. It is on by default, so whoever runs
  // that host never asked for it: their Bots start without it and call tools directly.
  try {
    ;[codeMode, { installBotCodeMode }] = await Promise.all([
      import('./code-mode.js'),
      import('./src/host/bot-code-mode.js'),
    ])
    codeConfig = codeMode.Config(mode === undefined || mode === 'off' ? options : { ...options, mode })
  } catch (error) {
    failure = error
  }
  if (codeConfig !== undefined && typeof ctx.plugin === 'function') {
    const rt = host.apply(ctx, config)
    const pending = ctx.plugin({
      name: 'ds-bot-code-mode-scopes',
      inject: codeMode.inject,
      apply(child) {
        // DS Bot's Code Mode mounts a NativeToolRegistry root through DSH 0.4 `tools.setRoot()`
        // and serves its entries from `getAll()`/`get()`. An older host (0.2.2 `setExecutor()`
        // executor packages) lacks these, so nothing could be mounted.
        const missing = ['setRoot', 'getAll', 'get'].filter(name => typeof child.tools?.[name] !== 'function')
        if (missing.length > 0) {
          rt.warn('ds-bot: Code Mode is off, the tool registry of this DSH has no %s', missing.map(name => `${name}()`).join(', '))
          return
        }
        installBotCodeMode(rt, {
          ctx: child,
          plugin: codeMode,
          config: codeConfig,
          defaultEnabled: enabled,
        })
      },
    })
    await pending
    return
  }
  const rt = host.apply(ctx, config)
  // Said when it is switched off as well: a Bot with a mode of its own does not get it either.
  if (failure !== undefined) rt.warn('ds-bot: Code Mode is off, it could not load: %s', failure)
}
