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
