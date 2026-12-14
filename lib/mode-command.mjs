import { randomUUID } from 'node:crypto'

export function waitForIdle(agent, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort)
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve().then(() => agent.whenIdle()).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort))
  })
}

export function latestMode(session, modeName = 'pstack', aliases = []) {
  const source = session.deriveMessages().findLast(message =>
    message.source?.kind === 'skill-invocation'
      && [modeName, `${modeName}-off`, ...aliases].includes(message.source.name))?.source
  return source === undefined ? undefined : source.name === `${modeName}-off` ? source.name : modeName
}

export function modeIsActive(session, settings = {}) {
  const mode = latestMode(session, 'pstack', settings.aliases)
  return mode === 'pstack' || (mode === undefined && settings.collaboration === 'always')
}

export function appendModeInstruction(session, name, text) {
  session.append('user/message', {
    id: randomUUID(), role: 'user',
    source: { kind: 'skill-invocation', name, form: 'instructions' },
    content: [{ type: 'text', text }],
  }, { surfaceOp: 'append' })
}

/** Each command owns its deduplication, cancellation and teardown lifetime. */
export function registerModeCommand(ctx, { execute, usage, ...definition }) {
  const commands = ctx.get('commands')
  if (typeof commands?.register !== 'function') return false
  const active = new Map()
  const shutdown = new AbortController()
  const dispose = commands.register({
    ...definition,
    handler(invocation) {
      if (invocation.rawInput.trim() !== '') return Promise.resolve({ kind: 'error', text: usage })
      const pending = active.get(invocation.agent)
      if (pending !== undefined) return pending
      const signal = AbortSignal.any([invocation.signal, shutdown.signal])
      const operation = execute(invocation, signal)
      active.set(invocation.agent, operation)
      const retire = () => { active.delete(invocation.agent) }
      void operation.then(retire, retire)
      return operation
    },
  })
  ctx.effect(() => async () => {
    dispose()
    shutdown.abort(new Error('pstack plugin unloaded'))
    await Promise.allSettled(active.values())
  })
  return true
}
