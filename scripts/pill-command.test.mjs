import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { parsePillInput, registerPillCommand } from '../lib/pill-command.mjs'

const workspace = () => mkdtemp(join(tmpdir(), 'pstack-pill-'))

/** A fake ctx with a capturing commands service and a fixed working directory. */
function pillCtx(cwd) {
  const session = { id: 'session-pill', header: { cwd } }
  const agent = { session }
  const registered = []
  const ctx = {
    get(name) {
      if (name === 'commands') return { register(definition) { registered.push(definition); return () => {} } }
      if (name === 'workingDirectory') return { get: () => cwd }
      return undefined
    },
    effect: () => {},
  }
  registerPillCommand(ctx)
  const invoke = (rawInput) => registered[0].handler({ agent, rawInput, commandId: 'pill-1', signal: new AbortController().signal })
  return { session, agent, ctx, registered, invoke }
}

test('parsePillInput handles plain command, explicit -- and prompt :: syntax', () => {
  assert.deepEqual(parsePillInput('build npm run build'), { label: 'build', kind: 'command', payload: 'npm run build' })
  assert.deepEqual(parsePillInput('deploy site -- npm run deploy --prod'), { label: 'deploy site', kind: 'command', payload: 'npm run deploy --prod' })
  assert.deepEqual(parsePillInput('打包 部署 :: 使用项目打包 skill 并回报结果'), { label: '打包 部署', kind: 'prompt', payload: '使用项目打包 skill 并回报结果' })
  // `::` wins over `--`.
  assert.deepEqual(parsePillInput('a b :: c -- d'), { label: 'a b', kind: 'prompt', payload: 'c -- d' })
})

test('parsePillInput rejects empty input and a bare label with no payload', () => {
  assert.ok(parsePillInput('').error)
  assert.ok(parsePillInput('   ').error)
  assert.ok(parsePillInput('build').error)
  assert.match(parsePillInput('build').error, /用法/)
})

test('the pill handler persists a command action with confirm false and a generated id', async () => {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  try {
    const f = pillCtx(cwd)
    const result = await f.invoke('build npm run build')
    assert.equal(result.kind, 'success')
    assert.match(result.text, /build/)
    assert.match(result.text, /pstack\.actions\.json/)
    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    assert.equal(doc.actions.length, 1)
    const action = doc.actions[0]
    assert.equal(action.label, 'build')
    assert.equal(action.kind, 'command')
    assert.equal(action.command, 'npm run build')
    assert.equal(action.confirm, false)
    assert.match(action.id, /^pill-[0-9a-z]+-[0-9a-f]{8}$/)
    assert.equal('description' in action, false)
  } finally {
    await cleanup()
  }
})

test('the pill handler persists a prompt action with confirm false', async () => {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  try {
    const f = pillCtx(cwd)
    const result = await f.invoke('打包 部署 :: 使用项目打包 skill')
    assert.equal(result.kind, 'success')
    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    const action = doc.actions[0]
    assert.equal(action.label, '打包 部署')
    assert.equal(action.kind, 'prompt')
    assert.equal(action.prompt, '使用项目打包 skill')
    assert.equal(action.confirm, false)
    assert.equal('command' in action, false)
  } finally {
    await cleanup()
  }
})

test('the pill handler preserves existing entries, extra fields and the root-over-.pstack priority', async () => {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify({
      actions: [{ id: 'build', label: '打包', command: 'npm run build', confirm: false }],
      pinned: true,
      note: 'keep me',
    }, null, 2) + '\n')
    await mkdir(join(cwd, '.pstack'))
    await writeFile(join(cwd, '.pstack', 'actions.json'), JSON.stringify([
      { id: 'fallback', label: '回退', command: 'echo fallback', confirm: false },
    ]))
    const f = pillCtx(cwd)
    const result = await f.invoke('test npm test')
    assert.equal(result.kind, 'success')
    assert.match(result.text, /pstack\.actions\.json/)
    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    assert.equal(doc.pinned, true)
    assert.equal(doc.note, 'keep me')
    assert.deepEqual(doc.actions.map((action) => action.id), ['build', doc.actions[1].id])
    assert.equal(doc.actions[0].label, '打包')
    assert.equal(doc.actions[1].command, 'npm test')
    // The .pstack fallback is left untouched when the root file wins.
    const fallback = JSON.parse(await readFile(join(cwd, '.pstack', 'actions.json'), 'utf8'))
    assert.deepEqual(fallback.map((action) => action.id), ['fallback'])
  } finally {
    await cleanup()
  }
})

test('the pill handler updates the .pstack fallback only when it already exists', async () => {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  try {
    await mkdir(join(cwd, '.pstack'))
    await writeFile(join(cwd, '.pstack', 'actions.json'), JSON.stringify([
      { id: 'fallback', label: '回退', command: 'echo fallback', confirm: false },
    ]))
    const f = pillCtx(cwd)
    const result = await f.invoke('new echo new')
    assert.equal(result.kind, 'success')
    assert.match(result.text, /\.pstack\/actions\.json/)
    const fallback = JSON.parse(await readFile(join(cwd, '.pstack', 'actions.json'), 'utf8'))
    assert.deepEqual(fallback.map((action) => action.id), ['fallback', fallback[1].id])
    assert.equal(fallback[1].command, 'echo new')
    // No root file is created when a fallback already exists.
    await assert.rejects(readFile(join(cwd, 'pstack.actions.json'), 'utf8'), (error) => error.code === 'ENOENT')
  } finally {
    await cleanup()
  }
})

test('the pill handler leaves an invalid existing file untouched', async () => {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), '{ not valid json')
    const f = pillCtx(cwd)
    const result = await f.invoke('build npm run build')
    assert.equal(result.kind, 'error')
    assert.match(result.text, /JSON/)
    assert.equal(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'), '{ not valid json')
  } finally {
    await cleanup()
  }
})

test('the pill handler rejects a wrong-shaped document without overwriting it', async () => {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify({ entries: [] }))
    const f = pillCtx(cwd)
    const result = await f.invoke('build npm run build')
    assert.equal(result.kind, 'error')
    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    assert.deepEqual(doc, { entries: [] })
  } finally {
    await cleanup()
  }
})

test('the pill handler respects the max action limit', async () => {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  try {
    const actions = Array.from({ length: 8 }, (_, index) => ({ id: `a${index}`, label: `L${index}`, command: `echo ${index}`, confirm: false }))
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify({ actions }))
    const f = pillCtx(cwd)
    const result = await f.invoke('build npm run build')
    assert.equal(result.kind, 'error')
    assert.match(result.text, /上限/)
    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    assert.equal(doc.actions.length, 8)
  } finally {
    await cleanup()
  }
})

test('the pill handler reports an unavailable workspace without writing anything', async () => {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  try {
    const session = { id: 'session-pill' }
    const agent = { session }
    const registered = []
    const ctx = {
      get(name) {
        if (name === 'commands') return { register(definition) { registered.push(definition); return () => {} } }
        return undefined
      },
      effect: () => {},
    }
    registerPillCommand(ctx)
    const result = await registered[0].handler({ agent, rawInput: 'build npm run build', commandId: 'pill-1', signal: new AbortController().signal })
    assert.equal(result.kind, 'error')
    assert.match(result.text, /工作区/)
  } finally {
    await cleanup()
  }
})

test('registerPillCommand registers name "pill" and skips hosts without a commands service', () => {
  const f = pillCtx('/tmp/anywhere')
  assert.equal(f.registered.length, 1)
  const definition = f.registered[0]
  assert.equal(definition.name, 'pill')
  assert.equal(definition.definitionId, 'dsh-pstack/pill')
  assert.equal(typeof definition.handler, 'function')
  assert.ok(definition.description.length > 0)
  assert.ok(definition.input && definition.input.hint)
  assert.equal(registerPillCommand({ get: () => undefined, effect: () => {} }), false)
})
