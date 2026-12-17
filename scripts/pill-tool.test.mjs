import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { registerPillTool } from '../lib/pill-tool.mjs'

const workspace = () => mkdtemp(join(tmpdir(), 'pstack-pill-tool-'))

function pillTool(cwd) {
  const session = { id: 'session-pill', header: { cwd } }
  const agent = { session }
  let definition
  const ctx = {
    get(name) {
      if (name === 'workingDirectory') return { get: () => cwd }
      if (name === 'tools') {
        return {
          register(tool) {
            definition = tool
            return () => {}
          },
          include(contribution) {
            const found = contribution.getAll(agent)
            if (found[0]) definition = found[0]
            return () => {}
          },
        }
      }
      return undefined
    },
  }
  const registered = registerPillTool(ctx)
  return { agent, registered, get definition() { return definition } }
}

test('registerPillTool registers pstack_pill and skips hosts without a tools service', () => {
  const f = pillTool('/tmp/anywhere')
  assert.equal(typeof f.registered, 'function')
  assert.equal(f.definition.name, 'pstack_pill')
  assert.equal(typeof f.definition.execute, 'function')
  assert.equal(registerPillTool({ get: () => undefined }), false)
})

test('the pill tool persists a command action with a generated id', async () => {
  const cwd = await workspace()
  try {
    const f = pillTool(cwd)
    const result = await f.definition.execute(
      { label: 'build', kind: 'command', command: 'npm run build' },
      { agent: f.agent, signal: new AbortController().signal },
    )
    assert.equal(result.ok, true)
    assert.equal(result.kind, 'command')
    assert.equal(result.file, 'pstack.actions.json')
    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    assert.equal(doc.actions.length, 1)
    assert.equal(doc.actions[0].label, 'build')
    assert.equal(doc.actions[0].command, 'npm run build')
    assert.equal(doc.actions[0].confirm, false)
    assert.match(doc.actions[0].id, /^pill-[0-9a-z]+-[0-9a-f]{8}$/)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('the pill tool persists a prompt action and explicit confirmation', async () => {
  const cwd = await workspace()
  try {
    const f = pillTool(cwd)
    const result = await f.definition.execute(
      { label: '解释改动', kind: 'prompt', prompt: '用三句话解释当前改动', confirm: true },
      { agent: f.agent, signal: new AbortController().signal },
    )
    assert.equal(result.kind, 'prompt')
    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    assert.equal(doc.actions[0].kind, 'prompt')
    assert.equal(doc.actions[0].prompt, '用三句话解释当前改动')
    assert.equal(doc.actions[0].confirm, true)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('the pill tool preserves existing actions and uses the .pstack fallback', async () => {
  const cwd = await workspace()
  try {
    await mkdir(join(cwd, '.pstack'))
    await writeFile(join(cwd, '.pstack', 'actions.json'), JSON.stringify([
      { id: 'existing', label: '已有', command: 'echo existing', confirm: false },
    ]))
    const f = pillTool(cwd)
    const result = await f.definition.execute(
      { label: 'test', kind: 'command', command: 'npm test' },
      { agent: f.agent, signal: new AbortController().signal },
    )
    assert.equal(result.file, '.pstack/actions.json')
    const doc = JSON.parse(await readFile(join(cwd, '.pstack', 'actions.json'), 'utf8'))
    assert.deepEqual(doc.map(action => action.id), ['existing', doc[1].id])
    assert.equal(doc[1].command, 'npm test')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('the pill tool reports invalid existing JSON without overwriting it', async () => {
  const cwd = await workspace()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), '{ not valid json')
    const f = pillTool(cwd)
    await assert.rejects(
      f.definition.execute(
        { label: 'build', kind: 'command', command: 'npm run build' },
        { agent: f.agent, signal: new AbortController().signal },
      ),
      /JSON/,
    )
    assert.equal(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'), '{ not valid json')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('the pill tool updates an existing label in place, preserving its id and unrelated fields', async () => {
  const cwd = await workspace()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify({ actions: [
      { id: 'existing', label: 'build', description: '构建描述', command: 'npm run build', confirm: true },
    ] }))
    const f = pillTool(cwd)
    const result = await f.definition.execute(
      { label: 'build', kind: 'prompt', prompt: '现在改为提示词', confirm: false },
      { agent: f.agent, signal: new AbortController().signal },
    )
    assert.equal(result.id, 'existing')
    assert.equal(result.kind, 'prompt')
    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    assert.equal(doc.actions.length, 1)
    const action = doc.actions[0]
    assert.equal(action.id, 'existing')
    assert.equal(action.label, 'build')
    assert.equal(action.kind, 'prompt')
    assert.equal(action.prompt, '现在改为提示词')
    assert.equal(action.confirm, false)
    assert.equal(action.description, '构建描述')
    assert.equal('command' in action, false)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('the pill tool keeps a single entry when the same label is persisted twice', async () => {
  const cwd = await workspace()
  try {
    const f = pillTool(cwd)
    const first = await f.definition.execute(
      { label: 'build', kind: 'command', command: 'npm run build' },
      { agent: f.agent, signal: new AbortController().signal },
    )
    const second = await f.definition.execute(
      { label: 'build', kind: 'command', command: 'npm run build:prod' },
      { agent: f.agent, signal: new AbortController().signal },
    )
    assert.equal(first.id, second.id)
    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    assert.equal(doc.actions.length, 1)
    assert.equal(doc.actions[0].command, 'npm run build:prod')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('replacing an existing label does not fail at the action cap, but new labels still do', async () => {
  const cwd = await workspace()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify({ actions:
      Array.from({ length: 8 }, (_, index) => ({ id: `a${index}`, label: `label-${index}`, command: `echo ${index}`, confirm: false })),
    }))
    const f = pillTool(cwd)
    const result = await f.definition.execute(
      { label: 'label-3', kind: 'command', command: 'echo updated' },
      { agent: f.agent, signal: new AbortController().signal },
    )
    assert.equal(result.id, 'a3')
    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    assert.equal(doc.actions.length, 8)
    assert.equal(doc.actions[3].command, 'echo updated')
    await assert.rejects(
      f.definition.execute(
        { label: 'brand-new', kind: 'command', command: 'echo new' },
        { agent: f.agent, signal: new AbortController().signal },
      ),
      /上限 8/,
    )
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('pstack_pill exposes the scope parameter and defaults to workspace', async () => {
  const cwd = await workspace()
  try {
    const f = pillTool(cwd)
    assert.deepEqual(f.definition.parameters.properties.scope, { type: 'string', enum: ['workspace', 'global'] })
    const result = await f.definition.execute(
      { label: 'build', kind: 'command', command: 'npm run build' },
      { agent: f.agent, signal: new AbortController().signal },
    )
    assert.equal(result.scope, 'workspace')
    assert.equal(result.file, 'pstack.actions.json')
    assert.match(result.id, /^pill-/)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('pstack_pill persists a global action with a non-colliding id and scope marker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pstack-pill-global-'))
  const file = join(dir, 'actions.json')
  const previous = process.env.PSTACK_GLOBAL_ACTIONS
  process.env.PSTACK_GLOBAL_ACTIONS = file
  try {
    const f = pillTool('/tmp/anywhere')
    const result = await f.definition.execute(
      { label: 'test', kind: 'command', command: 'npm test', scope: 'global' },
      { agent: f.agent, signal: new AbortController().signal },
    )
    assert.equal(result.ok, true)
    assert.equal(result.scope, 'global')
    assert.equal(result.file, file)
    assert.match(result.id, /^gpill-/)
    const doc = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(doc.actions.length, 1)
    assert.equal(doc.actions[0].id, result.id)
    assert.equal(doc.actions[0].command, 'npm test')
  } finally {
    process.env.PSTACK_GLOBAL_ACTIONS = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('pstack_pill writes global and workspace pills to separate files', async () => {
  const cwd = await workspace()
  const dir = await mkdtemp(join(tmpdir(), 'pstack-pill-split-'))
  const file = join(dir, 'actions.json')
  const previous = process.env.PSTACK_GLOBAL_ACTIONS
  process.env.PSTACK_GLOBAL_ACTIONS = file
  try {
    const f = pillTool(cwd)
    const global = await f.definition.execute(
      { label: 'shared', kind: 'command', command: 'npm run shared', scope: 'global' },
      { agent: f.agent, signal: new AbortController().signal },
    )
    const local = await f.definition.execute(
      { label: 'local', kind: 'command', command: 'npm run local' },
      { agent: f.agent, signal: new AbortController().signal },
    )
    assert.equal(global.file, file)
    assert.equal(local.file, 'pstack.actions.json')
    const globalDoc = JSON.parse(await readFile(file, 'utf8'))
    const localDoc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    assert.deepEqual(globalDoc.actions.map((action) => action.id), [global.id])
    assert.deepEqual(localDoc.actions.map((action) => action.id), [local.id])
  } finally {
    process.env.PSTACK_GLOBAL_ACTIONS = previous
    await rm(dir, { recursive: true, force: true })
    await rm(cwd, { recursive: true, force: true })
  }
})
