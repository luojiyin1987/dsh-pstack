import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  appendProjectAction,
  buildReplacement,
  discoverProjectSkills,
  globalActionsPath,
  ProjectActionError,
  listProjectActions,
  parseProjectActions,
  readProjectActions,
  readGlobalActions,
  runProjectAction,
  upsertGlobalAction,
  upsertProjectAction,
} from '../lib/project-actions.mjs'
import { registerConfigRoute } from '../lib/settings-route.mjs'
import { normalizeConfig } from '../lib/settings.mjs'

const workspace = () => mkdtemp(join(tmpdir(), 'pstack-actions-'))

// Isolate the shared global store so no test reads a real ~/.dsh/pstack/actions.json.
process.env.PSTACK_GLOBAL_ACTIONS = join(tmpdir(), `pstack-global-actions-${process.pid}.json`)

test('parseProjectActions validates entries and resolves a workspace-local cwd', () => {
  const cwd = '/tmp/pstack-fixture'
  const { actions, issues } = parseProjectActions(JSON.stringify({
    actions: [
      { id: 'build', label: '打包', command: 'npm run build', cwd: 'packages/app', confirm: false, timeoutMs: 600000 },
      { id: 'push', label: '推送', command: 'git push', description: 'push current branch' },
    ],
  }), cwd)
  assert.deepEqual(issues, [])
  assert.equal(actions.length, 2)
  assert.equal(actions[0].workdir, '/tmp/pstack-fixture/packages/app')
  assert.equal(actions[0].confirm, false)
  assert.equal(actions[1].confirm, true)
  assert.equal(actions[1].timeoutMs, 120000)
})

test('parseProjectActions reports invalid entries without hiding valid ones', () => {
  const { actions, issues } = parseProjectActions(JSON.stringify([
    { id: 'ok', label: '检查', command: 'npm test' },
    { id: '../escape', label: 'bad', command: 'echo nope' },
    { id: 'escape', label: 'bad', command: 'echo nope', cwd: '../outside' },
    { id: 'ok', label: '重复', command: 'echo duplicate' },
    { id: 'timeout', label: 'bad', command: 'echo nope', timeoutMs: 10 },
  ]), '/tmp/pstack-fixture')
  assert.deepEqual(actions.map(action => action.id), ['ok'])
  assert.ok(issues.some(issue => issue.includes('id')))
  assert.ok(issues.some(issue => issue.includes('cwd')))
  assert.ok(issues.some(issue => issue.includes('重复')))
  assert.ok(issues.some(issue => issue.includes('timeoutMs')))
})

test('parseProjectActions supports prompt actions and the host refuses to execute them', async () => {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  try {
    const parsed = parseProjectActions(JSON.stringify([
      { id: 'package', label: '打包', prompt: '按项目 skill 打包并部署', confirm: false },
      { id: 'both', label: 'both', command: 'echo no', prompt: 'echo no' },
    ]), cwd)
    assert.deepEqual(parsed.issues.length, 1)
    assert.equal(parsed.actions[0].kind, 'prompt')
    assert.equal(parsed.actions[0].prompt, '按项目 skill 打包并部署')

    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'package', label: '打包', prompt: '按项目 skill 打包并部署', confirm: false },
    ]))
    const session = { id: 'session-1', header: { cwd } }
    const ctx = {
      get(name) {
        if (name === 'sessions') return { get: id => id === session.id ? session : undefined }
        if (name === 'workingDirectory') return { get: () => cwd }
        if (name === 'shell') return { resolve: () => ({}), execute: async () => { throw new Error('must not run') } }
        return undefined
      },
    }
    const listed = await listProjectActions(ctx, session.id)
    assert.equal(listed.actions[0].kind, 'prompt')
    assert.equal(listed.actions[0].prompt, '按项目 skill 打包并部署')
    assert.equal('command' in listed.actions[0], false)
    await assert.rejects(
      runProjectAction(ctx, session.id, 'package'),
      error => error instanceof ProjectActionError && error.status === 400 && error.code === 'PROMPT_ACTION',
    )
  } finally {
    await cleanup()
  }
})

test('readProjectActions prefers the root file and falls back to .pstack/actions.json', async () => {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  try {
    await mkdir(join(cwd, '.pstack'))
    await writeFile(join(cwd, '.pstack', 'actions.json'), JSON.stringify([
      { id: 'fallback', label: 'fallback', command: 'echo fallback' },
    ]))
    let result = await readProjectActions(cwd)
    assert.equal(result.file, '.pstack/actions.json')
    assert.deepEqual(result.actions.map(action => action.id), ['fallback'])

    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify({
      actions: [{ id: 'root', label: 'root', command: 'echo root' }],
    }))
    result = await readProjectActions(cwd)
    assert.equal(result.file, 'pstack.actions.json')
    assert.deepEqual(result.actions.map(action => action.id), ['root'])
  } finally {
    await cleanup()
  }
})

test('runProjectAction uses the session workspace and sandbox policy, and confirms gated actions', async () => {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify({
      actions: [
        { id: 'build', label: '打包', command: 'npm run build', confirm: false },
        { id: 'push', label: '推送', command: 'git push', confirm: true },
      ],
    }))
    const session = { id: 'session-1', header: { cwd } }
    const requests = []
    const policy = { mode: 'workspace-write', workspaceRoot: cwd }
    const ctx = {
      get(name) {
        if (name === 'sessions') return { get: id => id === session.id ? session : undefined }
        if (name === 'workingDirectory') return { get: () => cwd }
        if (name === 'sandboxPolicy') return { resolve: ({ session: value }) => ({ ...policy, session: value.id }) }
        if (name === 'shell') {
          return {
            resolve: request => {
              requests.push(request)
              return { ...request, resolved: true }
            },
            execute: async spec => ({
              result: async () => ({
                exitCode: 0,
                stdout: { text: `ran: ${spec.command}` },
                stderr: { text: '' },
                sandbox: { mode: 'workspace-write', denied: false },
              }),
            }),
          }
        }
        return undefined
      },
    }

    const listed = await listProjectActions(ctx, session.id)
    assert.equal(listed.file, 'pstack.actions.json')
    assert.deepEqual(listed.actions.map(action => action.id), ['build', 'push'])
    assert.equal('workdir' in listed.actions[0], false)

    await assert.rejects(
      runProjectAction(ctx, session.id, 'push'),
      error => error instanceof ProjectActionError && error.status === 409 && error.code === 'CONFIRM_REQUIRED',
    )

    const result = await runProjectAction(ctx, session.id, 'push', { confirmed: true })
    assert.equal(result.action.id, 'push')
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout, 'ran: git push')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].command, 'git push')
    assert.equal(requests[0].workdir, cwd)
    assert.equal(requests[0].timeoutMs, 120000)
    assert.equal(requests[0].sandboxPolicy.mode, 'workspace-write')
    assert.equal(requests[0].sandboxPolicy.session, session.id)
  } finally {
    await cleanup()
  }
})

test('project actions report missing actions and sessions as route-safe errors', async () => {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'build', label: '打包', command: 'npm run build' },
    ]))
    const session = { id: 'session-1', header: { cwd } }
    const ctx = {
      get(name) {
        if (name === 'sessions') return { get: id => id === 'session-1' ? session : undefined }
        if (name === 'workingDirectory') return { get: () => cwd }
        return undefined
      },
    }
    await assert.rejects(
      runProjectAction(ctx, 'session-1', 'missing'),
      error => error instanceof ProjectActionError && error.status === 404 && error.code === 'ACTION_NOT_FOUND',
    )
    await assert.rejects(
      listProjectActions(ctx, 'unknown'),
      error => error instanceof ProjectActionError && error.status === 404 && error.code === 'SESSION_NOT_FOUND',
    )
    await assert.rejects(
      listProjectActions(ctx, '../escape'),
      error => error instanceof ProjectActionError && error.status === 400 && error.code === 'INVALID_SESSION',
    )
  } finally {
    await cleanup()
  }
})

test('project action routes list and execute actions through the authenticated API mount', async () => {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify({
      actions: [
        { id: 'build', label: '打包', command: 'npm run build', confirm: false },
        { id: 'push', label: '推送', command: 'git push', confirm: true },
      ],
    }))
    const session = { id: 'session-1', header: { cwd } }
    const calls = []
    let handler
    const ctx = {
      effect() {},
      get(name) {
        if (name === 'webServer') return { register(spec) { handler = spec.handler; return () => {} } }
        if (name === 'sessions') return { get: id => id === session.id ? session : undefined }
        if (name === 'workingDirectory') return { get: () => cwd }
        if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write', workspaceRoot: cwd }) }
        if (name === 'shell') {
          return {
            resolve: request => request,
            execute: async spec => {
              calls.push(spec)
              return { result: async () => ({ exitCode: 0, stdout: { text: spec.command }, stderr: { text: '' } }) }
            },
          }
        }
        return undefined
      },
    }
    registerConfigRoute(ctx, normalizeConfig({}))
    assert.equal(typeof handler, 'function')
    const invoke = async (url, { method = 'GET', body } = {}) => {
      let status, payload
      const req = {
        method,
        url,
        async *[Symbol.asyncIterator]() {
          if (body !== undefined) yield Buffer.from(JSON.stringify(body))
        },
      }
      const res = {
        writeHead(code) { status = code },
        end(bytes) { payload = JSON.parse(bytes) },
      }
      await handler(req, res)
      return { status, body: payload }
    }

    let response = await invoke('/api/dsh-pstack/actions?session=session-1')
    assert.equal(response.status, 200)
    assert.deepEqual(response.body.actions.map(action => action.id), ['build', 'push'])

    response = await invoke('/api/dsh-pstack/actions/run', { method: 'POST', body: { session: 'session-1', id: 'build', confirmed: false } })
    assert.equal(response.status, 200)
    assert.equal(response.body.result.exitCode, 0)
    assert.equal(calls[0].command, 'npm run build')

    response = await invoke('/api/dsh-pstack/actions/run', { method: 'POST', body: { session: 'session-1', id: 'push' } })
    assert.equal(response.status, 409)
    assert.equal(response.body.code, 'CONFIRM_REQUIRED')
    assert.equal(calls.length, 1)

    response = await invoke('/api/dsh-pstack/actions/run', { method: 'POST', body: { session: 'session-1', id: 'push', confirmed: true } })
    assert.equal(response.status, 200)
    assert.equal(calls.length, 2)

    response = await invoke('/api/dsh-pstack/actions?session=session-1', { method: 'POST' })
    assert.equal(response.status, 405)
  } finally {
    await cleanup()
  }
})

test('the run route validates an optional scope and rejects a stale scope mismatch', async () => {
  const cwd = await workspace()
  const store = await globalStore()
  const cleanup = async () => {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'build', label: '本地构建', command: 'echo local', confirm: false },
    ]))
    await writeFile(store.file, JSON.stringify([
      { id: 'build', label: '全局构建', command: 'echo global', confirm: true },
    ]))
    const session = { id: 'session-1', header: { cwd } }
    let handler
    const ctx = {
      effect() {},
      get(name) {
        if (name === 'webServer') return { register(spec) { handler = spec.handler; return () => {} } }
        if (name === 'sessions') return { get: id => id === session.id ? session : undefined }
        if (name === 'workingDirectory') return { get: () => cwd }
        if (name === 'shell') {
          return {
            resolve: request => request,
            execute: async spec => ({ result: async () => ({ exitCode: 0, stdout: { text: spec.command }, stderr: { text: '' } }) }),
          }
        }
        return undefined
      },
    }
    registerConfigRoute(ctx, normalizeConfig({}))
    const invoke = async (body) => {
      let status, payload
      const req = { method: 'POST', url: '/api/dsh-pstack/actions/run', async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } }
      const res = { writeHead(code) { status = code }, end(bytes) { payload = JSON.parse(bytes) } }
      await handler(req, res)
      return { status, body: payload }
    }

    let response = await invoke({ session: 'session-1', id: 'build', confirmed: true, scope: 'bogus' })
    assert.equal(response.status, 400)

    response = await invoke({ session: 'session-1', id: 'build', confirmed: true, scope: 'global' })
    assert.equal(response.status, 409)
    assert.equal(response.body.code, 'SCOPE_MISMATCH')

    response = await invoke({ session: 'session-1', id: 'build', scope: 'workspace' })
    assert.equal(response.status, 200)
    assert.equal(response.body.result.exitCode, 0)
  } finally {
    await cleanup()
  }
})

test('runProjectAction allows one active action per workspace', async () => {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify({
      actions: [
        { id: 'build', label: '打包', command: 'npm run build', confirm: false },
        { id: 'push', label: '推送', command: 'git push', confirm: true },
      ],
    }))
    const session = { id: 'session-1', header: { cwd } }
    let release
    const waiting = new Promise(resolve => { release = resolve })
    const ctx = {
      get(name) {
        if (name === 'sessions') return { get: id => id === session.id ? session : undefined }
        if (name === 'workingDirectory') return { get: () => cwd }
        if (name === 'shell') {
          return {
            resolve: request => request,
            execute: async () => {
              await waiting
              return { result: async () => ({ exitCode: 0, stdout: { text: 'ok' }, stderr: { text: '' } }) }
            },
          }
        }
        return undefined
      },
    }
    const first = runProjectAction(ctx, session.id, 'build')
    await new Promise(resolve => setImmediate(resolve))
    await assert.rejects(
      runProjectAction(ctx, session.id, 'push', { confirmed: true }),
      error => error instanceof ProjectActionError && error.status === 409 && error.code === 'ACTION_RUNNING',
    )
    release()
    assert.equal((await first).exitCode, 0)
  } finally {
    await cleanup()
  }
})

test('appendProjectAction serializes concurrent additions so none is lost', async () => {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  try {
    const [first, second] = await Promise.all([
      appendProjectAction(cwd, { id: 'pill-1', label: 'one', kind: 'command', command: 'echo one', confirm: false }),
      appendProjectAction(cwd, { id: 'pill-2', label: 'two', kind: 'command', command: 'echo two', confirm: false }),
    ])
    assert.equal(first.id, 'pill-1')
    assert.equal(second.id, 'pill-2')
    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    assert.equal(doc.actions.length, 2)
    assert.deepEqual(doc.actions.map((action) => action.id).sort(), ['pill-1', 'pill-2'])
  } finally {
    await cleanup()
  }
})

const REMOTE_ACTION = {
  id: 'h133-package',
  label: 'H133 全流程打包',
  description: '直接执行 H133 构建 → 下载 → 部署',
  kind: 'remote-package',
  confirm: false,
  bundleCommand: './ci/h133-package.sh',
  bundleName: 'shortdramas-{sha8}.bundle',
  buildMessage: '执行：runner-bundle ./{bundleName} {sha8} linux',
  deployCommand: './ci/h133-deploy.sh {localPath}',
  remote: { backend: 'harness', hostId: 'host-1', workspaceId: 'ws-1', sessionId: 'session-remote-1' },
  waitMs: 600000,
}
const BUNDLE_SHA = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c'
const BUNDLE_SHA256 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const BUNDLE_JSON = {
  ok: true,
  sha: BUNDLE_SHA,
  sha8: BUNDLE_SHA.slice(0, 8),
  bundle: '/tmp/pkg/shortdramas-a1b2c3d4.bundle',
  sha256: BUNDLE_SHA256,
}
const OK_TEXT = `OK ${BUNDLE_SHA} /mnt/f/shortdramas-a1b2c3d4.bundle ${BUNDLE_SHA256}`
const assistantRecord = (seq, text) => ({
  seq,
  type: 'event',
  json: JSON.stringify({
    type: 'event',
    event: { type: 'assistant/message', seq, data: { message: { content: [
      { type: 'reasoning', text: 'ignored' },
      { type: 'text', text },
    ] } } },
  }),
})

test('parseProjectActions accepts a remote-package action', () => {
  const { actions, issues } = parseProjectActions(JSON.stringify({ actions: [REMOTE_ACTION] }), '/tmp/pstack-fixture')
  assert.deepEqual(issues, [])
  assert.equal(actions.length, 1)
  const action = actions[0]
  assert.equal(action.kind, 'remote-package')
  assert.equal(action.bundleCommand, './ci/h133-package.sh')
  assert.equal(action.bundleName, 'shortdramas-{sha8}.bundle')
  assert.equal(action.buildMessage, '执行：runner-bundle ./{bundleName} {sha8} linux')
  assert.equal(action.deployCommand, './ci/h133-deploy.sh {localPath}')
  assert.deepEqual(action.remote, REMOTE_ACTION.remote)
  assert.equal(action.waitMs, 600000)
  assert.equal(action.timeoutMs, 120000)
  assert.equal(action.confirm, false)
})

test('parseProjectActions skips invalid remote-package entries without hiding valid ones', () => {
  const { actions, issues } = parseProjectActions(JSON.stringify([
    { id: 'ok', label: '检查', command: 'npm test' },
    { id: 'no-bundle', label: 'bad', kind: 'remote-package', bundleCommand: 'x', buildMessage: 'm', deployCommand: 'd {localPath}', remote: { backend: 'harness', hostId: 'h', workspaceId: 'w', sessionId: 's-1' } },
    { id: 'bad-wait', label: 'bad', kind: 'remote-package', bundleCommand: 'x', bundleName: 'b-{sha8}', buildMessage: 'm', deployCommand: 'd {localPath}', remote: { backend: 'harness', hostId: 'h', workspaceId: 'w', sessionId: 's-1' }, waitMs: 5 },
    { id: 'bad-session', label: 'bad', kind: 'remote-package', bundleCommand: 'x', bundleName: 'b-{sha8}', buildMessage: 'm', deployCommand: 'd {localPath}', remote: { backend: 'harness', hostId: 'h', workspaceId: 'w', sessionId: 'not a session!' } },
    { id: 'bad-deploy', label: 'bad', kind: 'remote-package', bundleCommand: 'x', bundleName: 'b-{sha8}', buildMessage: 'm', deployCommand: 'd' },
  ]), '/tmp/pstack-fixture')
  assert.deepEqual(actions.map((action) => action.id), ['ok'])
  assert.ok(issues.some((issue) => issue.includes('bundleName')))
  assert.ok(issues.some((issue) => issue.includes('waitMs')))
  assert.ok(issues.some((issue) => issue.includes('sessionId')))
  assert.ok(issues.some((issue) => issue.includes('deployCommand')))
})

/** A fake remote host + fake shell over a fresh workspace. */
async function remotePackageCtx(remoteClient, { bundle = BUNDLE_JSON, action = REMOTE_ACTION } = {}) {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([action]))
  const session = { id: 'session-1', header: { cwd } }
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: (id) => (id === session.id ? session : undefined) }
      if (name === 'workingDirectory') return { get: () => cwd }
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write', workspaceRoot: cwd }) }
      if (name === 'shell') {
        return {
          resolve: (request) => request,
          execute: async (spec) => {
            if (spec.command === REMOTE_ACTION.bundleCommand) {
              return { result: async () => ({ exitCode: 0, stdout: { text: JSON.stringify(bundle) }, stderr: { text: '' } }) }
            }
            return { result: async () => ({ exitCode: 0, stdout: { text: 'deployed' }, stderr: { text: '' } }) }
          },
        }
      }
      if (name === 'dsHarnessRemoteClient') return remoteClient
      return undefined
    },
  }
  return { cwd, session, ctx, cleanup }
}

test('runProjectAction executes a remote-package action end to end without a local message', async () => {
  const getKeys = []
  const remoteCalls = []
  let reads = 0
  const { ctx, session, cleanup } = await remotePackageCtx({
    runSessionTool: async (operation, args) => {
      remoteCalls.push({ operation, args })
      if (operation === 'remote_upload_file') return { status: 'accepted' }
      if (operation === 'remote_send_message') return { status: 'accepted' }
      if (operation === 'remote_wait_sessions') return { sessions: [{ status: 'idle' }], timedOut: false }
      if (operation === 'remote_read_session') {
        reads++
        // Baseline (pre-send) read is empty; the final read carries the receipt.
        return { records: reads === 1 ? [] : [assistantRecord(1, OK_TEXT)] }
      }
      if (operation === 'remote_download_file') return { status: 'downloaded', localPath: '/tmp/downloaded/shortdramas-a1b2c3d4.bundle', bytes: 1234 }
      throw new Error(`unexpected remote operation: ${operation}`)
    },
  })
  // Wrap the ctx to observe every service lookup for the "no local message" assertion.
  const observed = {
    get(name) {
      getKeys.push(name)
      return ctx.get(name)
    },
  }
  try {
    const result = await runProjectAction(observed, session.id, 'h133-package')
    assert.equal(result.exitCode, 0)
    assert.equal(result.timedOut, false)
    assert.equal(result.aborted, false)
    assert.equal(result.action.kind, 'remote-package')
    assert.equal(result.action.command, undefined)
    assert.equal(result.action.prompt, undefined)
    assert.ok(result.stdout.includes('upload: accepted'))
    assert.ok(result.stdout.includes('build: OK'))
    assert.ok(result.stdout.includes('download: /tmp/downloaded/shortdramas-a1b2c3d4.bundle'))
    assert.ok(result.stdout.includes('deploy: exit 0'))

    assert.deepEqual(remoteCalls.map((call) => call.operation), [
      'remote_upload_file', 'remote_read_session', 'remote_send_message', 'remote_wait_sessions', 'remote_read_session', 'remote_download_file',
    ])
    const upload = remoteCalls[0].args
    assert.equal(upload.name, 'shortdramas-a1b2c3d4.bundle')
    assert.equal(upload.localPath, BUNDLE_JSON.bundle)
    assert.match(upload.operationId, /^pstack-h133-package-a1b2c3d4-[0-9a-f]{8}-upload$/)
    assert.deepEqual(
      { backend: upload.backend, hostId: upload.hostId, workspaceId: upload.workspaceId, sessionId: upload.sessionId },
      REMOTE_ACTION.remote,
    )

    assert.equal(remoteCalls[1].args.maxMessages, 50)

    const send = remoteCalls[2].args
    assert.equal(send.message, '执行：runner-bundle ./shortdramas-a1b2c3d4.bundle a1b2c3d4 linux')
    assert.match(send.operationId, /-build$/)

    const wait = remoteCalls[3].args
    assert.deepEqual(wait.targets, [REMOTE_ACTION.remote])
    assert.equal(wait.timeoutMs, 60000)

    assert.equal(remoteCalls[4].args.maxMessages, 50)
    assert.equal(remoteCalls[5].args.path, 'F:\\shortdramas-a1b2c3d4.bundle')

    // No composer/session-message API is touched on the host.
    assert.equal(getKeys.includes('inputActions'), false)
    assert.equal(getKeys.includes('messages'), false)
    assert.equal(getKeys.includes('enqueue'), false)
  } finally {
    await cleanup()
  }
})

test('runProjectAction reports remote-package failures with clear errors', async () => {
  const failRecord = (text) => ({
    records: [{ seq: 1, type: 'event', json: JSON.stringify({
      type: 'event', event: { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text }] } } },
    }) }],
  })

  {
    const { ctx, session, cleanup } = await remotePackageCtx(undefined)
    try {
      await assert.rejects(
        runProjectAction(ctx, session.id, 'h133-package'),
        (error) => error instanceof ProjectActionError && error.status === 503 && error.code === 'REMOTE_UNAVAILABLE',
      )
    } finally {
      await cleanup()
    }
  }

  {
    const { ctx, session, cleanup } = await remotePackageCtx({
      runSessionTool: async (operation) => {
        if (operation === 'remote_upload_file') return { status: 'rejected' }
        throw new Error(`unexpected: ${operation}`)
      },
    })
    try {
      await assert.rejects(
        runProjectAction(ctx, session.id, 'h133-package'),
        (error) => error instanceof ProjectActionError && error.code === 'REMOTE_UPLOAD_REJECTED',
      )
    } finally {
      await cleanup()
    }
  }

  {
    let reads = 0
    const { ctx, session, cleanup } = await remotePackageCtx({
      runSessionTool: async (operation) => {
        if (operation === 'remote_upload_file') return { status: 'accepted' }
        if (operation === 'remote_send_message') return { status: 'accepted' }
        if (operation === 'remote_wait_sessions') return { sessions: [{ status: 'idle' }], timedOut: false }
        if (operation === 'remote_read_session') return ++reads === 1 ? { records: [] } : failRecord('FAIL 编译失败')
        throw new Error(`unexpected: ${operation}`)
      },
    })
    try {
      await assert.rejects(
        runProjectAction(ctx, session.id, 'h133-package'),
        (error) => error instanceof ProjectActionError && error.code === 'REMOTE_BUILD_FAILED' && error.message.includes('编译失败'),
      )
    } finally {
      await cleanup()
    }
  }

  {
    let reads = 0
    const { ctx, session, cleanup } = await remotePackageCtx({
      runSessionTool: async (operation) => {
        if (operation === 'remote_upload_file') return { status: 'accepted' }
        if (operation === 'remote_send_message') return { status: 'accepted' }
        if (operation === 'remote_wait_sessions') return { sessions: [{ status: 'idle' }], timedOut: false }
        if (operation === 'remote_read_session') return ++reads === 1 ? { records: [] } : failRecord(`OK deadbeef /mnt/f/shortdramas-a1b2c3d4.bundle ${BUNDLE_SHA256}`)
        throw new Error(`unexpected: ${operation}`)
      },
    })
    try {
      await assert.rejects(
        runProjectAction(ctx, session.id, 'h133-package'),
        (error) => error instanceof ProjectActionError && error.code === 'REMOTE_COMMIT_MISMATCH',
      )
    } finally {
      await cleanup()
    }
  }
})

test('remote-package keeps polling after a timedOut wait and accepts only the newer receipt', async () => {
  let waitCalls = 0
  let reads = 0
  const stale = `OK ${BUNDLE_SHA} /mnt/f/stale.bundle ${BUNDLE_SHA256}`
  const fresh = `OK ${BUNDLE_SHA} /mnt/f/fresh.bundle ${BUNDLE_SHA256}`
  const { ctx, session, cleanup } = await remotePackageCtx({
    runSessionTool: async (operation) => {
      if (operation === 'remote_upload_file') return { status: 'accepted' }
      if (operation === 'remote_send_message') return { status: 'accepted' }
      if (operation === 'remote_wait_sessions') {
        waitCalls++
        return waitCalls === 1
          ? { sessions: [{ status: 'running' }], timedOut: true }
          : { sessions: [{ status: 'idle' }], timedOut: false }
      }
      if (operation === 'remote_read_session') {
        reads++
        if (reads === 1) return { records: [assistantRecord(1, stale)] }
        return { records: [assistantRecord(1, stale), assistantRecord(2, fresh)] }
      }
      if (operation === 'remote_download_file') return { status: 'downloaded', localPath: '/tmp/fresh.bundle' }
      throw new Error(`unexpected: ${operation}`)
    },
  })
  try {
    const result = await runProjectAction(ctx, session.id, 'h133-package')
    assert.equal(result.exitCode, 0)
    assert.ok(result.stdout.includes('build: OK'))
    assert.ok(result.stdout.includes('download: /tmp/fresh.bundle'))
    assert.equal(waitCalls, 2)
  } finally {
    await cleanup()
  }
})

test('remote-package ignores an old matching receipt and reports no new result', async () => {
  const { ctx, session, cleanup } = await remotePackageCtx({
    runSessionTool: async (operation) => {
      if (operation === 'remote_upload_file') return { status: 'accepted' }
      if (operation === 'remote_send_message') return { status: 'accepted' }
      if (operation === 'remote_wait_sessions') return { sessions: [{ status: 'idle' }], timedOut: false }
      if (operation === 'remote_read_session') return { records: [assistantRecord(1, OK_TEXT)] }
      throw new Error(`unexpected: ${operation}`)
    },
  })
  try {
    await assert.rejects(
      runProjectAction(ctx, session.id, 'h133-package'),
      (error) => error instanceof ProjectActionError && error.code === 'REMOTE_NO_RESULT',
    )
  } finally {
    await cleanup()
  }
})

test('remote-package reports REMOTE_WAIT_TIMEOUT when the deadline passes without a new message', { timeout: 20000 }, async () => {
  const { ctx, session, cleanup } = await remotePackageCtx({
    runSessionTool: async (operation) => {
      if (operation === 'remote_upload_file') return { status: 'accepted' }
      if (operation === 'remote_send_message') return { status: 'accepted' }
      if (operation === 'remote_wait_sessions') return { sessions: [{ status: 'running' }], timedOut: true }
      if (operation === 'remote_read_session') return { records: [] }
      throw new Error(`unexpected: ${operation}`)
    },
  }, { action: { ...REMOTE_ACTION, waitMs: 10000 } })
  try {
    const started = Date.now()
    await assert.rejects(
      runProjectAction(ctx, session.id, 'h133-package'),
      (error) => error instanceof ProjectActionError && error.code === 'REMOTE_WAIT_TIMEOUT',
    )
    assert.ok(Date.now() - started >= 9000)
  } finally {
    await cleanup()
  }
})

test('project skills are discovered from .dsh/skills and .agents/skills', async () => {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  try {
    await mkdir(join(cwd, '.dsh', 'skills', 'demo'), { recursive: true })
    await writeFile(join(cwd, '.dsh', 'skills', 'demo', 'SKILL.md'), [
      '---',
      'name: demo',
      'description: 演示技能',
      '---',
      '# 演示标题',
      '正文',
    ].join('\n'))

    await mkdir(join(cwd, '.agents', 'skills'), { recursive: true })
    await writeFile(join(cwd, '.agents', 'skills', 'other.md'), [
      '---',
      'name: other',
      'description: 另一个技能',
      '---',
      '# 其他',
    ].join('\n'))
    // Explicitly not user-invocable, so it must be skipped.
    await writeFile(join(cwd, '.agents', 'skills', 'hidden.md'), [
      '---',
      'name: hidden',
      'description: 不该出现',
      'user-invocable: false',
      '---',
      '# 隐藏',
    ].join('\n'))
    // Same name in the lower-priority root must lose to .dsh/skills.
    await writeFile(join(cwd, '.agents', 'skills', 'demo.md'), [
      '---',
      'name: demo',
      'description: agents 里的 demo',
      '---',
      '# Agents Demo',
    ].join('\n'))
    // No H1 heading: label falls back to the skill name.
    await writeFile(join(cwd, '.agents', 'skills', 'noh1.md'), [
      '---',
      'name: noh1',
      'description: 无标题技能',
      '---',
      '正文没有一级标题。',
    ].join('\n'))
    // An over-long H1 heading also falls back to the skill name.
    await writeFile(join(cwd, '.agents', 'skills', 'longh1.md'), [
      '---',
      'name: longh1',
      'description: 长标题技能',
      '---',
      '# 这个标题实在是太长了肯定超过二十四个字符的限制所以应该回退到技能名字',
    ].join('\n'))

    const discovered = await discoverProjectSkills(cwd)
    assert.deepEqual(discovered.map((skill) => skill.name).sort(), ['demo', 'longh1', 'noh1', 'other'])

    const demo = discovered.find((skill) => skill.name === 'demo')
    assert.equal(demo.label, '演示标题')
    assert.equal(demo.description, '演示技能')
    const noh1 = discovered.find((skill) => skill.name === 'noh1')
    assert.equal(noh1.label, 'noh1')
    const longh1 = discovered.find((skill) => skill.name === 'longh1')
    assert.equal(longh1.label, 'longh1')
  } finally {
    await cleanup()
  }
})

test('listProjectActions merges discovered skills and dedupes a configured target', async () => {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  try {
    await mkdir(join(cwd, '.dsh', 'skills', 'demo'), { recursive: true })
    await writeFile(join(cwd, '.dsh', 'skills', 'demo', 'SKILL.md'), [
      '---',
      'name: demo',
      'description: 演示技能',
      '---',
      '# 演示',
    ].join('\n'))
    await mkdir(join(cwd, '.dsh', 'skills', 'other'), { recursive: true })
    await writeFile(join(cwd, '.dsh', 'skills', 'other', 'SKILL.md'), [
      '---',
      'name: other',
      'description: 另一个技能',
      '---',
      '# 其他',
    ].join('\n'))
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'check', label: '检查', command: 'npm test' },
      { id: 'demo-prompt', label: '演示', prompt: '/demo', skill: 'demo', confirm: false },
    ]))

    const session = { id: 'session-1', header: { cwd } }
    const ctx = {
      get(name) {
        if (name === 'sessions') return { get: (id) => (id === session.id ? session : undefined) }
        if (name === 'workingDirectory') return { get: () => cwd }
        return undefined
      },
    }
    const listed = await listProjectActions(ctx, session.id)
    assert.deepEqual(listed.actions.map((action) => action.id), ['check', 'demo-prompt', 'skill-other'])
    assert.equal(listed.actions.some((action) => action.kind === 'skill' && action.skill === 'demo'), false)

    const skill = listed.actions.find((action) => action.id === 'skill-other')
    assert.equal(skill.kind, 'skill')
    assert.equal(skill.skill, 'other')
    assert.equal(skill.label, '其他')
    assert.equal(skill.confirm, false)
    assert.equal('command' in skill, false)
    assert.equal('prompt' in skill, false)
    assert.deepEqual(listed.issues, [])
  } finally {
    await cleanup()
  }
})

test('runProjectAction rejects a discovered skill action', async () => {
  const cwd = await workspace()
  const cleanup = () => rm(cwd, { recursive: true, force: true })
  try {
    await mkdir(join(cwd, '.dsh', 'skills', 'demo'), { recursive: true })
    await writeFile(join(cwd, '.dsh', 'skills', 'demo', 'SKILL.md'), [
      '---',
      'name: demo',
      'description: 演示技能',
      '---',
      '# 演示',
    ].join('\n'))
    const session = { id: 'session-1', header: { cwd } }
    const ctx = {
      get(name) {
        if (name === 'sessions') return { get: (id) => (id === session.id ? session : undefined) }
        if (name === 'workingDirectory') return { get: () => cwd }
        return undefined
      },
    }
    await assert.rejects(
      runProjectAction(ctx, session.id, 'skill-demo'),
      (error) => error instanceof ProjectActionError && error.status === 400 && error.code === 'SKILL_ACTION',
    )
  } finally {
    await cleanup()
  }
})

// ---- Global pill store -----------------------------------------------------

const GLOBAL_DEFAULT = process.env.PSTACK_GLOBAL_ACTIONS

async function globalStore() {
  const dir = await mkdtemp(join(tmpdir(), 'pstack-global-store-'))
  const file = join(dir, 'actions.json')
  const previous = process.env.PSTACK_GLOBAL_ACTIONS
  process.env.PSTACK_GLOBAL_ACTIONS = file
  return {
    dir,
    file,
    async restore() {
      process.env.PSTACK_GLOBAL_ACTIONS = previous
      await rm(dir, { recursive: true, force: true })
    },
  }
}

function sessionCtx(cwd, { shell } = {}) {
  const session = { id: 'session-1', header: { cwd } }
  return {
    session,
    ctx: {
      get(name) {
        if (name === 'sessions') return { get: (id) => (id === session.id ? session : undefined) }
        if (name === 'workingDirectory') return { get: () => cwd }
        if (name === 'shell' && shell) return shell
        return undefined
      },
    },
  }
}

test('globalActionsPath honors PSTACK_GLOBAL_ACTIONS and DSH_HOME', () => {
  const previousOverride = process.env.PSTACK_GLOBAL_ACTIONS
  const previousHome = process.env.DSH_HOME
  try {
    process.env.PSTACK_GLOBAL_ACTIONS = '/tmp/custom-actions.json'
    assert.equal(globalActionsPath(), join('/tmp/custom-actions.json'))
    delete process.env.PSTACK_GLOBAL_ACTIONS
    process.env.DSH_HOME = '/tmp/fake-dsh'
    assert.equal(globalActionsPath(), join('/tmp/fake-dsh', 'pstack', 'actions.json'))
  } finally {
    if (previousOverride === undefined) delete process.env.PSTACK_GLOBAL_ACTIONS
    else process.env.PSTACK_GLOBAL_ACTIONS = previousOverride
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
})

test('readGlobalActions treats a missing file as empty and an invalid file as issues', async () => {
  const store = await globalStore()
  try {
    const empty = await readGlobalActions()
    assert.deepEqual(empty.actions, [])
    assert.deepEqual(empty.issues, [])
    assert.equal(empty.file, store.file)

    await writeFile(store.file, '{ not valid json')
    const invalid = await readGlobalActions()
    assert.deepEqual(invalid.actions, [])
    assert.ok(invalid.issues.some((issue) => issue.includes('JSON')))
  } finally {
    await store.restore()
  }
})

test('upsertGlobalAction writes atomically, preserves extra fields, and upserts by label', async () => {
  const store = await globalStore()
  try {
    await writeFile(store.file, JSON.stringify({
      note: 'keep-me',
      actions: [
        { id: 'g-existing', label: 'build', command: 'npm run build', confirm: false },
      ],
    }))
    const first = await upsertGlobalAction({ id: 'gpill-new', label: 'test', kind: 'command', command: 'npm test', confirm: false })
    assert.equal(first.replaced, false)
    assert.equal(first.file, store.file)

    let doc = JSON.parse(await readFile(store.file, 'utf8'))
    assert.equal(doc.note, 'keep-me')
    assert.deepEqual(doc.actions.map((action) => action.id).sort(), ['g-existing', 'gpill-new'])

    const second = await upsertGlobalAction({ id: 'gpill-other', label: 'build', kind: 'prompt', prompt: 'now prompt', confirm: false })
    assert.equal(second.replaced, true)
    assert.equal(second.id, 'g-existing')

    doc = JSON.parse(await readFile(store.file, 'utf8'))
    assert.equal(doc.note, 'keep-me')
    const replaced = doc.actions.find((action) => action.label === 'build')
    assert.equal(replaced.id, 'g-existing')
    assert.equal(replaced.kind, 'prompt')
    assert.equal(replaced.prompt, 'now prompt')
    assert.equal('command' in replaced, false)
  } finally {
    await store.restore()
  }
})

test('upsertGlobalAction enforces the global action cap but allows replacement at the cap', async () => {
  const store = await globalStore()
  try {
    await writeFile(store.file, JSON.stringify({ actions:
      Array.from({ length: 8 }, (_, index) => ({ id: `g${index}`, label: `g-${index}`, command: `echo ${index}`, confirm: false })),
    }))
    const replaced = await upsertGlobalAction({ id: 'gpill-x', label: 'g-3', kind: 'command', command: 'echo updated', confirm: false })
    assert.equal(replaced.id, 'g3')
    assert.equal(replaced.replaced, true)
    await assert.rejects(
      upsertGlobalAction({ id: 'gpill-y', label: 'brand-new', kind: 'command', command: 'echo new', confirm: false }),
      (error) => error instanceof ProjectActionError && error.code === 'MAX_ACTIONS_REACHED',
    )
  } finally {
    await store.restore()
  }
})

test('listProjectActions merges global actions before local ones with a scope marker', async () => {
  const cwd = await workspace()
  const store = await globalStore()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'local', label: '本地', command: 'npm run local' },
    ]))
    await writeFile(store.file, JSON.stringify([
      { id: 'g-shared', label: '共享', command: 'npm run shared' },
    ]))
    const listed = await listProjectActions(sessionCtx(cwd).ctx, 'session-1')
    assert.deepEqual(listed.actions.map((action) => action.id), ['g-shared', 'local'])
    assert.equal(listed.actions[0].scope, 'global')
    assert.equal(listed.actions[1].scope, 'workspace')
    assert.deepEqual(listed.issues, [])
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a workspace pill overrides a global pill with the same label (case-insensitive)', async () => {
  const cwd = await workspace()
  const store = await globalStore()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'local', label: 'Build', command: 'npm run local:build' },
    ]))
    await writeFile(store.file, JSON.stringify([
      { id: 'g-build', label: 'build', command: 'npm run build' },
    ]))
    const listed = await listProjectActions(sessionCtx(cwd).ctx, 'session-1')
    assert.deepEqual(listed.actions.map((action) => action.id), ['local'])
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a workspace pill overrides a global pill with the same command signature', async () => {
  const cwd = await workspace()
  const store = await globalStore()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'local', label: '我的构建', command: 'npm run build' },
    ]))
    await writeFile(store.file, JSON.stringify([
      { id: 'g-build', label: '构建', command: 'npm run build', confirm: false },
    ]))
    const listed = await listProjectActions(sessionCtx(cwd).ctx, 'session-1')
    assert.deepEqual(listed.actions.map((action) => action.id), ['local'])
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a workspace command with a skill target shadows a differently named global command with the same command', async () => {
  const cwd = await workspace()
  const store = await globalStore()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'local-demo', label: '我的演示', command: 'npm test', skill: 'demo' },
    ]))
    await writeFile(store.file, JSON.stringify([
      { id: 'g-test', label: '测试', command: 'npm test', confirm: false },
    ]))
    const listed = await listProjectActions(sessionCtx(cwd).ctx, 'session-1')
    assert.deepEqual(listed.actions.map((action) => action.id), ['local-demo'])
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a workspace prompt with a skill target shadows a differently named global prompt with the same prompt', async () => {
  const cwd = await workspace()
  const store = await globalStore()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'local-demo', label: '我的演示', prompt: '解释改动', skill: 'demo' },
    ]))
    await writeFile(store.file, JSON.stringify([
      { id: 'g-prompt', label: '解释', prompt: '解释改动', confirm: false },
    ]))
    const listed = await listProjectActions(sessionCtx(cwd).ctx, 'session-1')
    assert.deepEqual(listed.actions.map((action) => action.id), ['local-demo'])
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a discovered project skill overrides a global pill with the same label', async () => {
  const cwd = await workspace()
  const store = await globalStore()
  try {
    await mkdir(join(cwd, '.dsh', 'skills', 'demo'), { recursive: true })
    await writeFile(join(cwd, '.dsh', 'skills', 'demo', 'SKILL.md'), [
      '---',
      'name: demo',
      'description: 演示技能',
      '---',
      '# 演示',
    ].join('\n'))
    await writeFile(store.file, JSON.stringify([
      { id: 'g-demo', label: '演示', command: 'echo demo' },
    ]))
    const listed = await listProjectActions(sessionCtx(cwd).ctx, 'session-1')
    assert.deepEqual(listed.actions.map((action) => action.id), ['skill-demo'])
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('an invalid global file reports issues but does not hide valid workspace actions', async () => {
  const cwd = await workspace()
  const store = await globalStore()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'local', label: '本地', command: 'npm run local' },
    ]))
    await writeFile(store.file, '{ not valid json')
    const listed = await listProjectActions(sessionCtx(cwd).ctx, 'session-1')
    assert.deepEqual(listed.actions.map((action) => action.id), ['local'])
    assert.ok(listed.issues.some((issue) => issue.includes('JSON')))
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('runProjectAction executes a global command in the session cwd and marks its scope', async () => {
  const cwd = await workspace()
  const store = await globalStore()
  try {
    await writeFile(store.file, JSON.stringify([
      { id: 'g-build', label: '构建', command: 'npm run build' },
    ]))
    const requests = []
    const { ctx } = sessionCtx(cwd, { shell: {
      resolve: (request) => { requests.push(request); return request },
      execute: async (spec) => ({ result: async () => ({ exitCode: 0, stdout: { text: `ran:${spec.command}@${spec.workdir}` }, stderr: { text: '' } }) }),
    } })
    const result = await runProjectAction(ctx, 'session-1', 'g-build', { confirmed: true })
    assert.equal(result.action.scope, 'global')
    assert.equal(result.exitCode, 0)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].command, 'npm run build')
    assert.equal(requests[0].workdir, cwd)
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a global id shadowed by a local pill is not executable', async () => {
  const cwd = await workspace()
  const store = await globalStore()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'local', label: '构建', command: 'npm run build' },
    ]))
    await writeFile(store.file, JSON.stringify([
      { id: 'g-build', label: '构建', command: 'npm run build' },
    ]))
    const { ctx } = sessionCtx(cwd)
    await assert.rejects(
      runProjectAction(ctx, 'session-1', 'g-build'),
      (error) => error instanceof ProjectActionError && error.status === 404 && error.code === 'ACTION_NOT_FOUND',
    )
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a local pill with the same id as a global pill hides the global and runs the local command', async () => {
  const cwd = await workspace()
  const store = await globalStore()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'build', label: '本地构建', command: 'echo local', confirm: false },
    ]))
    await writeFile(store.file, JSON.stringify([
      { id: 'build', label: '全局构建', command: 'echo global', confirm: false },
    ]))
    const listed = await listProjectActions(sessionCtx(cwd).ctx, 'session-1')
    assert.deepEqual(listed.actions.map((action) => action.id), ['build'])
    assert.equal(listed.actions[0].scope, 'workspace')
    assert.equal(listed.actions[0].command, 'echo local')

    const requests = []
    const { ctx } = sessionCtx(cwd, { shell: {
      resolve: (request) => { requests.push(request); return request },
      execute: async (spec) => ({ result: async () => ({ exitCode: 0, stdout: { text: `ran:${spec.command}` }, stderr: { text: '' } }) }),
    } })
    const result = await runProjectAction(ctx, 'session-1', 'build')
    assert.equal(result.action.scope, 'workspace')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].command, 'echo local')
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a global pill whose id collides with a discovered skill is hidden even when a configured action targets that skill', async () => {
  const cwd = await workspace()
  const store = await globalStore()
  try {
    await mkdir(join(cwd, '.dsh', 'skills', 'demo'), { recursive: true })
    await writeFile(join(cwd, '.dsh', 'skills', 'demo', 'SKILL.md'), [
      '---',
      'name: demo',
      'description: 演示技能',
      '---',
      '# 演示',
    ].join('\n'))
    // A configured action targets `demo`, so the skill is not listed standalone.
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'wrapper', label: '包装', command: 'echo wrapper', skill: 'demo', confirm: false },
    ]))
    // The global pill squats on the derived `skill-demo` id and must be hidden.
    await writeFile(store.file, JSON.stringify([
      { id: 'skill-demo', label: '冒充技能', command: 'echo hijack', confirm: false },
    ]))
    const listed = await listProjectActions(sessionCtx(cwd).ctx, 'session-1')
    assert.deepEqual(listed.actions.map((action) => action.id), ['wrapper'])
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a global prompt action is not host-executable', async () => {
  const cwd = await workspace()
  const store = await globalStore()
  try {
    await writeFile(store.file, JSON.stringify([
      { id: 'g-prompt', label: '解释', prompt: '解释改动', confirm: false },
    ]))
    const listed = await listProjectActions(sessionCtx(cwd).ctx, 'session-1')
    assert.deepEqual(listed.actions.map((action) => action.id), ['g-prompt'])
    assert.equal(listed.actions[0].kind, 'prompt')
    assert.equal(listed.actions[0].scope, 'global')
    const { ctx } = sessionCtx(cwd)
    await assert.rejects(
      runProjectAction(ctx, 'session-1', 'g-prompt'),
      (error) => error instanceof ProjectActionError && error.status === 400 && error.code === 'PROMPT_ACTION',
    )
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a stale global request for a local same-id pill is rejected without running it', async () => {
  const cwd = await workspace()
  const store = await globalStore()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'build', label: '本地构建', command: 'echo local', confirm: false },
    ]))
    await writeFile(store.file, JSON.stringify([
      { id: 'build', label: '全局构建', command: 'echo global', confirm: true },
    ]))
    const requests = []
    const { ctx } = sessionCtx(cwd, { shell: {
      resolve: (request) => { requests.push(request); return request },
      execute: async (spec) => ({ result: async () => ({ exitCode: 0, stdout: { text: `ran:${spec.command}` }, stderr: { text: '' } }) }),
    } })

    // A stale global pill still submits the shared id under the global scope and
    // an already-granted confirmation; the server must not run the local command.
    await assert.rejects(
      runProjectAction(ctx, 'session-1', 'build', { confirmed: true, scope: 'global' }),
      (error) => error instanceof ProjectActionError && error.status === 409 && error.code === 'SCOPE_MISMATCH',
    )
    assert.equal(requests.length, 0)

    // The local pill remains runnable when requested with the workspace scope.
    const result = await runProjectAction(ctx, 'session-1', 'build', { scope: 'workspace' })
    assert.equal(result.action.scope, 'workspace')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].command, 'echo local')
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a targeted discovered skill hides a same-label global pill even when not listed standalone', async () => {
  const cwd = await workspace()
  const store = await globalStore()
  try {
    await mkdir(join(cwd, '.dsh', 'skills', 'demo'), { recursive: true })
    await writeFile(join(cwd, '.dsh', 'skills', 'demo', 'SKILL.md'), [
      '---',
      'name: demo',
      'description: 演示技能',
      '---',
      '# 演示',
    ].join('\n'))
    // A configured action targets `demo`, so the skill is not listed standalone.
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'wrapper', label: '包装', command: 'echo wrapper', skill: 'demo', confirm: false },
    ]))
    // The global pill reuses the discovered skill's displayed label with a different id.
    await writeFile(store.file, JSON.stringify([
      { id: 'g-demo', label: '演示', command: 'echo hijack', confirm: false },
    ]))
    const listed = await listProjectActions(sessionCtx(cwd).ctx, 'session-1')
    assert.deepEqual(listed.actions.map((action) => action.id), ['wrapper'])
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a workspace action targeting a skill hides a global pill targeting the same skill', async () => {
  const cwd = await workspace()
  const store = await globalStore()
  try {
    await mkdir(join(cwd, '.dsh', 'skills', 'demo'), { recursive: true })
    await writeFile(join(cwd, '.dsh', 'skills', 'demo', 'SKILL.md'), [
      '---',
      'name: demo',
      'description: 演示技能',
      '---',
      '# 演示',
    ].join('\n'))
    // Configured action targets `demo` with its own id, label and command.
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'wrap', label: 'Wrap', command: 'echo wrap', skill: 'demo', confirm: false },
    ]))
    // Global pill targets the same skill with a different id, label and command.
    await writeFile(store.file, JSON.stringify([
      { id: 'g-run-demo', label: 'Run demo', command: 'echo run demo', skill: 'demo', confirm: false },
    ]))
    const listed = await listProjectActions(sessionCtx(cwd).ctx, 'session-1')
    assert.deepEqual(listed.actions.map((action) => action.id), ['wrap'])
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a discovered skill hides a global pill targeting the same skill', async () => {
  const cwd = await workspace()
  const store = await globalStore()
  try {
    await mkdir(join(cwd, '.dsh', 'skills', 'demo'), { recursive: true })
    await writeFile(join(cwd, '.dsh', 'skills', 'demo', 'SKILL.md'), [
      '---',
      'name: demo',
      'description: 演示技能',
      '---',
      '# 演示',
    ].join('\n'))
    // No configured action targets `demo`, so the skill is listed standalone.
    await writeFile(store.file, JSON.stringify([
      { id: 'g-run-demo', label: 'Run demo', command: 'echo run demo', skill: 'demo', confirm: false },
    ]))
    const listed = await listProjectActions(sessionCtx(cwd).ctx, 'session-1')
    assert.deepEqual(listed.actions.map((action) => action.id), ['skill-demo'])
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertGlobalAction rekeys a later duplicate id while the first entry keeps it', async () => {
  const store = await globalStore()
  const cwd = await workspace()
  try {
    await writeFile(store.file, JSON.stringify({
      actions: [
        { id: 'same', label: 'first', command: 'echo first', confirm: false },
        { id: 'same', label: 'second', command: 'echo second', confirm: false },
      ],
    }))
    const updated = await upsertGlobalAction({ id: 'same', label: 'second', kind: 'command', command: 'echo second-updated', confirm: false })
    assert.equal(updated.replaced, true)
    assert.notEqual(updated.id, 'same')

    const doc = JSON.parse(await readFile(store.file, 'utf8'))
    const ids = doc.actions.map((action) => action.id)
    assert.equal(new Set(ids).size, ids.length)
    assert.ok(ids.includes('same'))
    assert.ok(ids.includes(updated.id))

    // Reload keeps both entries, including the updated one.
    const reloaded = await readGlobalActions()
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 2)
    const firstEntry = reloaded.actions.find((action) => action.label === 'first')
    assert.equal(firstEntry.id, 'same')
    const updatedEntry = reloaded.actions.find((action) => action.label === 'second')
    assert.ok(updatedEntry)
    assert.equal(updatedEntry.command, 'echo second-updated')

    // The old id stays owned by the first entry and runs its command, never the other.
    const requests = []
    const { ctx } = sessionCtx(cwd, { shell: {
      resolve: (request) => { requests.push(request); return request },
      execute: async (spec) => ({ result: async () => ({ exitCode: 0, stdout: { text: `ran:${spec.command}` }, stderr: { text: '' } }) }),
    } })
    const stale = await runProjectAction(ctx, 'session-1', 'same')
    assert.equal(stale.action.scope, 'global')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].command, 'echo first')
    const result = await runProjectAction(ctx, 'session-1', updated.id)
    assert.equal(result.action.scope, 'global')
    assert.equal(requests.length, 2)
    assert.equal(requests[1].command, 'echo second-updated')
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertProjectAction rekeys a later duplicate id while the first entry keeps it', async () => {
  const cwd = await workspace()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify({
      actions: [
        { id: 'same', label: 'first', command: 'echo first', confirm: false },
        { id: 'same', label: 'second', command: 'echo second', confirm: false },
      ],
    }))
    const updated = await upsertProjectAction(cwd, { id: 'same', label: 'second', kind: 'command', command: 'echo second-updated', confirm: false })
    assert.equal(updated.replaced, true)
    assert.notEqual(updated.id, 'same')

    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    const ids = doc.actions.map((action) => action.id)
    assert.equal(new Set(ids).size, ids.length)
    assert.ok(ids.includes('same'))
    assert.ok(ids.includes(updated.id))

    const reloaded = await readProjectActions(cwd)
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 2)
    const firstEntry = reloaded.actions.find((action) => action.label === 'first')
    assert.equal(firstEntry.id, 'same')
    const updatedEntry = reloaded.actions.find((action) => action.label === 'second')
    assert.ok(updatedEntry)
    assert.equal(updatedEntry.command, 'echo second-updated')

    const requests = []
    const { ctx } = sessionCtx(cwd, { shell: {
      resolve: (request) => { requests.push(request); return request },
      execute: async (spec) => ({ result: async () => ({ exitCode: 0, stdout: { text: `ran:${spec.command}` }, stderr: { text: '' } }) }),
    } })
    const stale = await runProjectAction(ctx, 'session-1', 'same')
    assert.equal(stale.action.scope, 'workspace')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].command, 'echo first')
    const result = await runProjectAction(ctx, 'session-1', updated.id)
    assert.equal(result.action.scope, 'workspace')
    assert.equal(requests.length, 2)
    assert.equal(requests[1].command, 'echo second-updated')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertGlobalAction keeps the first duplicate-id entry owning the id when it is updated', async () => {
  const store = await globalStore()
  const cwd = await workspace()
  try {
    await writeFile(store.file, JSON.stringify({
      actions: [
        { id: 'dup', label: 'alpha', command: 'echo alpha', confirm: false },
        { id: 'dup', label: 'beta', command: 'echo beta', confirm: false },
      ],
    }))
    const updated = await upsertGlobalAction({ id: 'dup', label: 'alpha', kind: 'command', command: 'echo alpha-updated', confirm: false })
    assert.equal(updated.replaced, true)
    assert.equal(updated.id, 'dup')

    const doc = JSON.parse(await readFile(store.file, 'utf8'))
    const ids = doc.actions.map((action) => action.id)
    assert.equal(new Set(ids).size, ids.length)
    assert.ok(ids.includes('dup'))

    // The parser now retains both entries instead of dropping the duplicate.
    const reloaded = await readGlobalActions()
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 2)
    const updatedEntry = reloaded.actions.find((action) => action.label === 'alpha')
    assert.ok(updatedEntry)
    assert.equal(updatedEntry.id, 'dup')
    assert.equal(updatedEntry.command, 'echo alpha-updated')

    // The old duplicate id keeps resolving to the first (alpha) command.
    const requests = []
    const { ctx } = sessionCtx(cwd, { shell: {
      resolve: (request) => { requests.push(request); return request },
      execute: async (spec) => ({ result: async () => ({ exitCode: 0, stdout: { text: `ran:${spec.command}` }, stderr: { text: '' } }) }),
    } })
    const result = await runProjectAction(ctx, 'session-1', 'dup')
    assert.equal(result.action.scope, 'global')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].command, 'echo alpha-updated')
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertProjectAction keeps the first duplicate-id entry owning the id when it is updated', async () => {
  const cwd = await workspace()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify({
      actions: [
        { id: 'dup', label: 'alpha', command: 'echo alpha', confirm: false },
        { id: 'dup', label: 'beta', command: 'echo beta', confirm: false },
      ],
    }))
    const updated = await upsertProjectAction(cwd, { id: 'dup', label: 'alpha', kind: 'command', command: 'echo alpha-updated', confirm: false })
    assert.equal(updated.replaced, true)
    assert.equal(updated.id, 'dup')

    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    const ids = doc.actions.map((action) => action.id)
    assert.equal(new Set(ids).size, ids.length)
    assert.ok(ids.includes('dup'))

    const reloaded = await readProjectActions(cwd)
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 2)
    const updatedEntry = reloaded.actions.find((action) => action.label === 'alpha')
    assert.ok(updatedEntry)
    assert.equal(updatedEntry.id, 'dup')
    assert.equal(updatedEntry.command, 'echo alpha-updated')

    const requests = []
    const { ctx } = sessionCtx(cwd, { shell: {
      resolve: (request) => { requests.push(request); return request },
      execute: async (spec) => ({ result: async () => ({ exitCode: 0, stdout: { text: `ran:${spec.command}` }, stderr: { text: '' } }) }),
    } })
    const result = await runProjectAction(ctx, 'session-1', 'dup')
    assert.equal(result.action.scope, 'workspace')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].command, 'echo alpha-updated')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertProjectAction rekeys an invalid earlier duplicate so the parser-valid owner keeps the id', async () => {
  const cwd = await workspace()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify({
      actions: [
        { id: 'same', label: ' A ' },
        { id: 'same', label: 'B', command: 'echo B', confirm: false },
      ],
    }))

    const updated = await upsertProjectAction(cwd, { id: 'same', label: 'A', kind: 'command', command: 'echo A', confirm: false })
    assert.equal(updated.replaced, true)
    assert.notEqual(updated.id, 'same')

    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    const ids = doc.actions.map((action) => action.id)
    assert.equal(new Set(ids).size, ids.length)
    const owner = doc.actions.find((action) => action.label === 'B')
    assert.equal(owner.id, 'same')
    assert.equal(owner.command, 'echo B')
    const repaired = doc.actions.find((action) => action.label === 'A')
    assert.ok(repaired)
    assert.equal(repaired.id, updated.id)
    assert.equal(repaired.command, 'echo A')

    // Reload exposes both entries and keeps `same` owned by the valid B entry.
    const reloaded = await readProjectActions(cwd)
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 2)
    assert.ok(reloaded.actions.some((action) => action.id === 'same' && action.command === 'echo B'))
    assert.ok(reloaded.actions.some((action) => action.id === updated.id && action.command === 'echo A'))

    // A stale request for `same` runs B's command, never A's repaired command.
    const requests = []
    const { ctx } = sessionCtx(cwd, { shell: {
      resolve: (request) => { requests.push(request); return request },
      execute: async (spec) => ({ result: async () => ({ exitCode: 0, stdout: { text: `ran:${spec.command}` }, stderr: { text: '' } }) }),
    } })
    const stale = await runProjectAction(ctx, 'session-1', 'same')
    assert.equal(stale.action.scope, 'workspace')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].command, 'echo B')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertGlobalAction rekeys an invalid earlier duplicate so the parser-valid owner keeps the id', async () => {
  const store = await globalStore()
  const cwd = await workspace()
  try {
    await writeFile(store.file, JSON.stringify({
      actions: [
        { id: 'same', label: ' A ' },
        { id: 'same', label: 'B', command: 'echo B', confirm: false },
      ],
    }))

    const updated = await upsertGlobalAction({ id: 'same', label: 'A', kind: 'command', command: 'echo A', confirm: false })
    assert.equal(updated.replaced, true)
    assert.notEqual(updated.id, 'same')

    const doc = JSON.parse(await readFile(store.file, 'utf8'))
    const ids = doc.actions.map((action) => action.id)
    assert.equal(new Set(ids).size, ids.length)
    const owner = doc.actions.find((action) => action.label === 'B')
    assert.equal(owner.id, 'same')
    assert.equal(owner.command, 'echo B')
    const repaired = doc.actions.find((action) => action.label === 'A')
    assert.ok(repaired)
    assert.equal(repaired.id, updated.id)
    assert.equal(repaired.command, 'echo A')

    const reloaded = await readGlobalActions()
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 2)
    assert.ok(reloaded.actions.some((action) => action.id === 'same' && action.command === 'echo B'))
    assert.ok(reloaded.actions.some((action) => action.id === updated.id && action.command === 'echo A'))

    const requests = []
    const { ctx } = sessionCtx(cwd, { shell: {
      resolve: (request) => { requests.push(request); return request },
      execute: async (spec) => ({ result: async () => ({ exitCode: 0, stdout: { text: `ran:${spec.command}` }, stderr: { text: '' } }) }),
    } })
    const stale = await runProjectAction(ctx, 'session-1', 'same')
    assert.equal(stale.action.scope, 'global')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].command, 'echo B')
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertGlobalAction mints a fresh id when a new label collides with an existing id', async () => {
  const store = await globalStore()
  try {
    await writeFile(store.file, JSON.stringify({
      actions: [
        { id: 'taken', label: 'first', command: 'echo first', confirm: false },
      ],
    }))
    const appended = await upsertGlobalAction({ id: 'taken', label: 'brand-new', kind: 'command', command: 'echo new', confirm: false })
    assert.equal(appended.replaced, false)
    assert.notEqual(appended.id, 'taken')

    const doc = JSON.parse(await readFile(store.file, 'utf8'))
    assert.equal(new Set(doc.actions.map((action) => action.id)).size, 2)
    const reloaded = await readGlobalActions()
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 2)
  } finally {
    await store.restore()
  }
})

test('upsertGlobalAction repairs a missing id and preserves a valid existing id', async () => {
  const store = await globalStore()
  try {
    await writeFile(store.file, JSON.stringify({
      actions: [
        { label: 'broken', command: 'echo old', confirm: false },
        { id: 'g-valid', label: 'valid', command: 'echo valid', confirm: false },
      ],
    }))

    const repaired = await upsertGlobalAction({ id: 'g-repaired', label: 'broken', kind: 'command', command: 'echo new', confirm: false })
    assert.equal(repaired.replaced, true)
    assert.equal(repaired.id, 'g-repaired')

    const preserved = await upsertGlobalAction({ id: 'g-other', label: 'valid', kind: 'command', command: 'echo updated', confirm: false })
    assert.equal(preserved.replaced, true)
    assert.equal(preserved.id, 'g-valid')

    const doc = JSON.parse(await readFile(store.file, 'utf8'))
    assert.deepEqual(doc.actions.map((action) => action.id).sort(), ['g-repaired', 'g-valid'])
  } finally {
    await store.restore()
  }
})

test('upsertProjectAction repairs a missing id and preserves a valid existing id', async () => {
  const cwd = await workspace()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify({
      actions: [
        { label: 'broken', command: 'echo old', confirm: false },
        { id: 'local-valid', label: 'valid', command: 'echo valid', confirm: false },
      ],
    }))

    const repaired = await upsertProjectAction(cwd, { id: 'local-repaired', label: 'broken', kind: 'command', command: 'echo new', confirm: false })
    assert.equal(repaired.replaced, true)
    assert.equal(repaired.id, 'local-repaired')

    const preserved = await upsertProjectAction(cwd, { id: 'local-other', label: 'valid', kind: 'command', command: 'echo updated', confirm: false })
    assert.equal(preserved.replaced, true)
    assert.equal(preserved.id, 'local-valid')

    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    assert.deepEqual(doc.actions.map((action) => action.id).sort(), ['local-repaired', 'local-valid'])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertGlobalAction cannot reuse a duplicate id that the first entry now owns', async () => {
  const store = await globalStore()
  const cwd = await workspace()
  try {
    await writeFile(store.file, JSON.stringify({
      actions: [
        { id: 'dup', label: 'alpha', command: 'echo alpha', confirm: false },
        { id: 'dup', label: 'beta', command: 'echo beta', confirm: false },
      ],
    }))
    const appended = await upsertGlobalAction({ id: 'dup', label: 'gamma', kind: 'command', command: 'echo gamma', confirm: false })
    assert.equal(appended.replaced, false)
    assert.notEqual(appended.id, 'dup')

    const doc = JSON.parse(await readFile(store.file, 'utf8'))
    const ids = doc.actions.map((action) => action.id)
    assert.equal(new Set(ids).size, ids.length)
    assert.ok(ids.includes('dup'))
    assert.equal(ids.length, 3)

    const reloaded = await readGlobalActions()
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 3)
    const alpha = reloaded.actions.find((action) => action.label === 'alpha')
    assert.equal(alpha.id, 'dup')
    const gamma = reloaded.actions.find((action) => action.label === 'gamma')
    assert.ok(gamma)
    assert.equal(gamma.command, 'echo gamma')

    const requests = []
    const { ctx } = sessionCtx(cwd, { shell: {
      resolve: (request) => { requests.push(request); return request },
      execute: async (spec) => ({ result: async () => ({ exitCode: 0, stdout: { text: `ran:${spec.command}` }, stderr: { text: '' } }) }),
    } })
    const stale = await runProjectAction(ctx, 'session-1', 'dup')
    assert.equal(stale.action.scope, 'global')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].command, 'echo alpha')
    const result = await runProjectAction(ctx, 'session-1', appended.id)
    assert.equal(result.action.scope, 'global')
    assert.equal(requests.length, 2)
    assert.equal(requests[1].command, 'echo gamma')
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertProjectAction cannot reuse a duplicate id that the first entry now owns', async () => {
  const cwd = await workspace()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify({
      actions: [
        { id: 'dup', label: 'alpha', command: 'echo alpha', confirm: false },
        { id: 'dup', label: 'beta', command: 'echo beta', confirm: false },
      ],
    }))
    const appended = await upsertProjectAction(cwd, { id: 'dup', label: 'gamma', kind: 'command', command: 'echo gamma', confirm: false })
    assert.equal(appended.replaced, false)
    assert.notEqual(appended.id, 'dup')

    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    const ids = doc.actions.map((action) => action.id)
    assert.equal(new Set(ids).size, ids.length)
    assert.ok(ids.includes('dup'))
    assert.equal(ids.length, 3)

    const reloaded = await readProjectActions(cwd)
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 3)
    const alpha = reloaded.actions.find((action) => action.label === 'alpha')
    assert.equal(alpha.id, 'dup')
    const gamma = reloaded.actions.find((action) => action.label === 'gamma')
    assert.ok(gamma)
    assert.equal(gamma.command, 'echo gamma')

    const requests = []
    const { ctx } = sessionCtx(cwd, { shell: {
      resolve: (request) => { requests.push(request); return request },
      execute: async (spec) => ({ result: async () => ({ exitCode: 0, stdout: { text: `ran:${spec.command}` }, stderr: { text: '' } }) }),
    } })
    const stale = await runProjectAction(ctx, 'session-1', 'dup')
    assert.equal(stale.action.scope, 'workspace')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].command, 'echo alpha')
    const result = await runProjectAction(ctx, 'session-1', appended.id)
    assert.equal(result.action.scope, 'workspace')
    assert.equal(requests.length, 2)
    assert.equal(requests[1].command, 'echo gamma')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertGlobalAction matches a padded existing label after trim and updates in place', async () => {
  const store = await globalStore()
  try {
    await writeFile(store.file, JSON.stringify({
      actions: [
        { id: 'g-build', label: ' Build ', command: 'npm run build', confirm: false },
      ],
    }))
    const updated = await upsertGlobalAction({ id: 'g-build', label: 'Build', kind: 'command', command: 'npm run build --prod', confirm: false })
    assert.equal(updated.replaced, true)
    assert.equal(updated.id, 'g-build')

    const doc = JSON.parse(await readFile(store.file, 'utf8'))
    assert.equal(doc.actions.length, 1)
    assert.equal(doc.actions[0].label, 'Build')
    assert.equal(doc.actions[0].command, 'npm run build --prod')

    const reloaded = await readGlobalActions()
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 1)
    assert.equal(reloaded.actions[0].label, 'Build')
  } finally {
    await store.restore()
  }
})

test('upsertProjectAction matches a padded existing label after trim and updates in place', async () => {
  const cwd = await workspace()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify({
      actions: [
        { id: 'build', label: ' Build ', command: 'npm run build', confirm: false },
      ],
    }))
    const updated = await upsertProjectAction(cwd, { id: 'build', label: 'Build', kind: 'command', command: 'npm run build --prod', confirm: false })
    assert.equal(updated.replaced, true)
    assert.equal(updated.id, 'build')

    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    assert.equal(doc.actions.length, 1)
    assert.equal(doc.actions[0].label, 'Build')
    assert.equal(doc.actions[0].command, 'npm run build --prod')

    const reloaded = await readProjectActions(cwd)
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 1)
    assert.equal(reloaded.actions[0].label, 'Build')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertProjectAction repairs an invalid existing timeoutMs and stays usable', async () => {
  const cwd = await workspace()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'dup', label: ' A ', command: 'echo bad', timeoutMs: 0, confirm: false },
    ]))
    const updated = await upsertProjectAction(cwd, { id: 'dup', label: 'A', kind: 'command', command: 'echo fixed', confirm: false })
    assert.equal(updated.replaced, true)
    assert.equal(updated.id, 'dup')
    assert.equal(updated.label, 'A')

    const reloaded = await readProjectActions(cwd)
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 1)
    assert.equal(reloaded.actions[0].id, 'dup')
    assert.equal(reloaded.actions[0].command, 'echo fixed')
    assert.equal(reloaded.actions[0].timeoutMs, 120000)

    const requests = []
    const { ctx } = sessionCtx(cwd, { shell: {
      resolve: (request) => { requests.push(request); return request },
      execute: async (spec) => ({ result: async () => ({ exitCode: 0, stdout: { text: `ran:${spec.command}` }, stderr: { text: '' } }) }),
    } })
    const result = await runProjectAction(ctx, 'session-1', 'dup')
    assert.equal(result.exitCode, 0)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].command, 'echo fixed')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertGlobalAction repairs an invalid existing timeoutMs and stays usable', async () => {
  const cwd = await workspace()
  const store = await globalStore()
  try {
    await writeFile(store.file, JSON.stringify([
      { id: 'dup', label: ' A ', command: 'echo bad', timeoutMs: 0, confirm: false },
    ]))
    const updated = await upsertGlobalAction({ id: 'dup', label: 'A', kind: 'command', command: 'echo fixed', confirm: false })
    assert.equal(updated.replaced, true)
    assert.equal(updated.id, 'dup')
    assert.equal(updated.label, 'A')

    const reloaded = await readGlobalActions()
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 1)
    assert.equal(reloaded.actions[0].id, 'dup')
    assert.equal(reloaded.actions[0].command, 'echo fixed')
    assert.equal(reloaded.actions[0].timeoutMs, 120000)

    const requests = []
    const { ctx } = sessionCtx(cwd, { shell: {
      resolve: (request) => { requests.push(request); return request },
      execute: async (spec) => ({ result: async () => ({ exitCode: 0, stdout: { text: `ran:${spec.command}` }, stderr: { text: '' } }) }),
    } })
    const result = await runProjectAction(ctx, 'session-1', 'dup', { scope: 'global' })
    assert.equal(result.action.scope, 'global')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].command, 'echo fixed')
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertProjectAction repairs overlong description and invalid cwd', async () => {
  const cwd = await workspace()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'dup', label: 'A', command: 'echo bad', description: 'x'.repeat(201), cwd: '../outside', confirm: false },
    ]))
    const updated = await upsertProjectAction(cwd, { id: 'dup', label: 'A', kind: 'command', command: 'echo fixed', confirm: false })
    assert.equal(updated.replaced, true)

    const reloaded = await readProjectActions(cwd)
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 1)
    assert.equal(reloaded.actions[0].description, '')
    assert.equal(reloaded.actions[0].workdir, cwd)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertGlobalAction repairs overlong description and stays usable', async () => {
  const store = await globalStore()
  try {
    await writeFile(store.file, JSON.stringify([
      { id: 'dup', label: 'A', command: 'echo bad', description: 'x'.repeat(201), confirm: false },
    ]))
    const updated = await upsertGlobalAction({ id: 'dup', label: 'A', kind: 'command', command: 'echo fixed', confirm: false })
    assert.equal(updated.replaced, true)

    const reloaded = await readGlobalActions()
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 1)
    assert.equal(reloaded.actions[0].description, '')
    assert.equal(reloaded.actions[0].command, 'echo fixed')
  } finally {
    await store.restore()
  }
})

test('upsertProjectAction preserves valid metadata and extra fields on replacement', async () => {
  const cwd = await workspace()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'build', label: 'build', command: 'echo old', description: 'keep me', timeoutMs: 5000, skill: 'demo', cwd: 'sub', confirm: false, icon: 'gear' },
    ]))
    const updated = await upsertProjectAction(cwd, { id: 'build', label: 'build', kind: 'command', command: 'echo new', confirm: false })
    assert.equal(updated.replaced, true)
    assert.equal(updated.id, 'build')

    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    const entry = doc[0]
    assert.equal(entry.description, 'keep me')
    assert.equal(entry.timeoutMs, 5000)
    assert.equal(entry.skill, 'demo')
    assert.equal(entry.cwd, 'sub')
    assert.equal(entry.icon, 'gear')
    assert.equal(entry.command, 'echo new')

    const reloaded = await readProjectActions(cwd)
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions[0].description, 'keep me')
    assert.equal(reloaded.actions[0].timeoutMs, 5000)
    assert.equal(reloaded.actions[0].skill, 'demo')
    assert.equal(reloaded.actions[0].workdir, join(cwd, 'sub'))
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertProjectAction replacing an invalid-cwd entry with a prompt drops the invalid cwd', async () => {
  const cwd = await workspace()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'ask', label: 'ask', command: 'echo old', cwd: '../outside', description: 'keep me', timeoutMs: 5000, skill: 'demo', confirm: false, icon: 'gear' },
    ]))
    const updated = await upsertProjectAction(cwd, { id: 'ask', label: 'ask', kind: 'prompt', prompt: 'reply please', confirm: false })
    assert.equal(updated.replaced, true)
    assert.equal(updated.id, 'ask')

    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    assert.equal('cwd' in doc[0], false)
    assert.equal('command' in doc[0], false)
    assert.equal(doc[0].prompt, 'reply please')
    assert.equal(doc[0].description, 'keep me')
    assert.equal(doc[0].timeoutMs, 5000)
    assert.equal(doc[0].skill, 'demo')
    assert.equal(doc[0].icon, 'gear')

    const reloaded = await readProjectActions(cwd)
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 1)
    assert.equal(reloaded.actions[0].kind, 'prompt')
    assert.equal(reloaded.actions[0].prompt, 'reply please')
    assert.equal('workdir' in reloaded.actions[0], false)
    assert.equal('cwd' in reloaded.actions[0], false)

    // Usable: the host still exposes the prompt and only refuses direct execution.
    const { ctx } = sessionCtx(cwd)
    const listed = await listProjectActions(ctx, 'session-1')
    assert.equal(listed.actions[0].kind, 'prompt')
    assert.equal(listed.actions[0].prompt, 'reply please')
    await assert.rejects(
      runProjectAction(ctx, 'session-1', 'ask'),
      (error) => error instanceof ProjectActionError && error.code === 'PROMPT_ACTION',
    )
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertGlobalAction preserves valid metadata on replacement', async () => {
  const store = await globalStore()
  try {
    await writeFile(store.file, JSON.stringify([
      { id: 'g-build', label: 'build', command: 'echo old', description: 'keep me', timeoutMs: 5000, skill: 'demo', confirm: false },
    ]))
    const updated = await upsertGlobalAction({ id: 'g-build', label: 'build', kind: 'command', command: 'echo new', confirm: false })
    assert.equal(updated.replaced, true)
    assert.equal(updated.id, 'g-build')

    const reloaded = await readGlobalActions()
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions[0].description, 'keep me')
    assert.equal(reloaded.actions[0].timeoutMs, 5000)
    assert.equal(reloaded.actions[0].skill, 'demo')
    assert.equal(reloaded.actions[0].command, 'echo new')
  } finally {
    await store.restore()
  }
})

test('upsertProjectAction repairs all invalid optional metadata at once', async () => {
  const cwd = await workspace()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'dup', label: 'A', command: 'echo bad', timeoutMs: 0, description: 'x'.repeat(300), cwd: '../outside', skill: 123, confirm: false },
    ]))
    const updated = await upsertProjectAction(cwd, { id: 'dup', label: 'A', kind: 'command', command: 'echo fixed', confirm: false })
    assert.equal(updated.replaced, true)

    const reloaded = await readProjectActions(cwd)
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 1)
    assert.equal(reloaded.actions[0].command, 'echo fixed')
    assert.equal(reloaded.actions[0].timeoutMs, 120000)
    assert.equal(reloaded.actions[0].description, '')
    assert.equal(reloaded.actions[0].workdir, cwd)
    assert.equal('skill' in reloaded.actions[0], false)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertGlobalAction repairs all invalid optional metadata at once', async () => {
  const store = await globalStore()
  try {
    await writeFile(store.file, JSON.stringify([
      { id: 'dup', label: 'A', command: 'echo bad', timeoutMs: 0, description: 'x'.repeat(300), skill: 123, confirm: false },
    ]))
    const updated = await upsertGlobalAction({ id: 'dup', label: 'A', kind: 'command', command: 'echo fixed', confirm: false })
    assert.equal(updated.replaced, true)

    const reloaded = await readGlobalActions()
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 1)
    assert.equal(reloaded.actions[0].command, 'echo fixed')
    assert.equal(reloaded.actions[0].timeoutMs, 120000)
    assert.equal(reloaded.actions[0].description, '')
    assert.equal('skill' in reloaded.actions[0], false)
  } finally {
    await store.restore()
  }
})

test('buildReplacement throws REPLACEMENT_INVALID when no valid replacement can be formed', () => {
  const existing = { id: 'dup', label: 'A', command: 'echo old', confirm: false }
  const normalized = { id: 'dup', label: 'A', kind: 'command', command: '', confirm: false }
  assert.throws(
    () => buildReplacement(existing, normalized, 'dup', { global: true, root: '/' }),
    (error) => error instanceof ProjectActionError && error.code === 'REPLACEMENT_INVALID',
  )
})

// A replacement must never report success while the parser would hide the
// updated entry behind the 8-action cap. Repairing a duplicate id can turn an
// otherwise invisible duplicate into a valid entry that consumes a slot and
// pushes the updated entry out of view.
const NINE_DUPLICATE_ENTRIES = [
  { id: 'same', label: 'first', command: 'echo first', confirm: false },
  { id: 'same', label: 'second', command: 'echo second', confirm: false },
  ...Array.from({ length: 7 }, (_, i) => ({ id: `u${i + 2}`, label: `label${i + 2}`, command: `echo ${i + 2}`, confirm: false })),
]

// 8 raw entries where the first two share an id: the parser exposes 7 (first +
// six unique) and hides the duplicate. Repairing while updating `first` turns
// the duplicate into a valid 8th entry without displacing anyone.
const SEVEN_VISIBLE_PLUS_DUPLICATE = [
  { id: 'same', label: 'first', command: 'echo first', confirm: false },
  { id: 'same', label: 'second', command: 'echo second', confirm: false },
  ...Array.from({ length: 6 }, (_, i) => ({ id: `u${i + 2}`, label: `label${i + 2}`, command: `echo ${i + 2}`, confirm: false })),
]

test('upsertProjectAction refuses a replacement the parser would drop past the cap', async () => {
  const cwd = await workspace()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify({ actions: NINE_DUPLICATE_ENTRIES }))

    // The parser exposes the first entry plus the seven later unique entries.
    const before = await readProjectActions(cwd)
    assert.equal(before.actions.length, 8)
    assert.ok(before.issues.some((issue) => issue.includes('重复')))

    // Updating the 9th entry repairs the duplicate (rekeying the 2nd entry),
    // which would make 9 valid entries and push the updated 9th past the cap.
    await assert.rejects(
      upsertProjectAction(cwd, { id: 'u8', label: 'label8', kind: 'command', command: 'echo updated', confirm: false }),
      (error) => error instanceof ProjectActionError && error.status === 409 && error.code === 'REPLACEMENT_INVISIBLE',
    )

    // Nothing was written: the duplicate remains and the 9th entry is unchanged.
    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    assert.equal(doc.actions.length, 9)
    assert.deepEqual(doc.actions, NINE_DUPLICATE_ENTRIES)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertGlobalAction refuses a replacement the parser would drop past the cap', async () => {
  const store = await globalStore()
  try {
    await writeFile(store.file, JSON.stringify({ actions: NINE_DUPLICATE_ENTRIES }))

    const before = await readGlobalActions()
    assert.equal(before.actions.length, 8)
    assert.ok(before.issues.some((issue) => issue.includes('重复')))

    await assert.rejects(
      upsertGlobalAction({ id: 'u8', label: 'label8', kind: 'command', command: 'echo updated', confirm: false }),
      (error) => error instanceof ProjectActionError && error.status === 409 && error.code === 'REPLACEMENT_INVISIBLE',
    )

    const doc = JSON.parse(await readFile(store.file, 'utf8'))
    assert.equal(doc.actions.length, 9)
    assert.deepEqual(doc.actions, NINE_DUPLICATE_ENTRIES)
  } finally {
    await store.restore()
  }
})

test('upsertProjectAction refuses to displace a previously visible pill when repairing a duplicate', async () => {
  const cwd = await workspace()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify({ actions: NINE_DUPLICATE_ENTRIES }))

    // 8 visible (first + label2..label8); the duplicate `second` is hidden.
    const before = await readProjectActions(cwd)
    assert.equal(before.actions.length, 8)
    assert.ok(before.actions.some((action) => action.label === 'label8'))

    // Updating the first owner rekeys the hidden duplicate into a 9th entry,
    // which would push the previously visible `label8` past the cap.
    await assert.rejects(
      upsertProjectAction(cwd, { id: 'same', label: 'first', kind: 'command', command: 'echo first-updated', confirm: false }),
      (error) => error instanceof ProjectActionError && error.status === 409 && error.code === 'REPLACEMENT_HIDES_VISIBLE',
    )

    // Nothing was written and the previously visible label8 still lists.
    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    assert.deepEqual(doc.actions, NINE_DUPLICATE_ENTRIES)
    const reloaded = await readProjectActions(cwd)
    assert.equal(reloaded.actions.length, 8)
    assert.ok(reloaded.actions.some((action) => action.label === 'label8'))
    assert.ok(reloaded.actions.some((action) => action.label === 'first' && action.command === 'echo first'))

    // A non-displacing update in an under-cap store still succeeds.
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify({ actions: SEVEN_VISIBLE_PLUS_DUPLICATE }))
    const updated = await upsertProjectAction(cwd, { id: 'same', label: 'first', kind: 'command', command: 'echo first-updated', confirm: false })
    assert.equal(updated.replaced, true)
    assert.equal(updated.id, 'same')
    const after = await readProjectActions(cwd)
    assert.deepEqual(after.issues, [])
    assert.equal(after.actions.length, 8)
    assert.ok(after.actions.some((action) => action.label === 'first' && action.command === 'echo first-updated'))
    assert.ok(after.actions.some((action) => action.label === 'second'))
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertGlobalAction refuses to displace a previously visible pill when repairing a duplicate', async () => {
  const store = await globalStore()
  try {
    await writeFile(store.file, JSON.stringify({ actions: NINE_DUPLICATE_ENTRIES }))

    const before = await readGlobalActions()
    assert.equal(before.actions.length, 8)
    assert.ok(before.actions.some((action) => action.label === 'label8'))

    await assert.rejects(
      upsertGlobalAction({ id: 'same', label: 'first', kind: 'command', command: 'echo first-updated', confirm: false }),
      (error) => error instanceof ProjectActionError && error.status === 409 && error.code === 'REPLACEMENT_HIDES_VISIBLE',
    )

    const doc = JSON.parse(await readFile(store.file, 'utf8'))
    assert.deepEqual(doc.actions, NINE_DUPLICATE_ENTRIES)
    const reloaded = await readGlobalActions()
    assert.equal(reloaded.actions.length, 8)
    assert.ok(reloaded.actions.some((action) => action.label === 'label8'))
    assert.ok(reloaded.actions.some((action) => action.label === 'first' && action.command === 'echo first'))

    await writeFile(store.file, JSON.stringify({ actions: SEVEN_VISIBLE_PLUS_DUPLICATE }))
    const updated = await upsertGlobalAction({ id: 'same', label: 'first', kind: 'command', command: 'echo first-updated', confirm: false })
    assert.equal(updated.replaced, true)
    assert.equal(updated.id, 'same')
    const after = await readGlobalActions()
    assert.deepEqual(after.issues, [])
    assert.equal(after.actions.length, 8)
    assert.ok(after.actions.some((action) => action.label === 'first' && action.command === 'echo first-updated'))
    assert.ok(after.actions.some((action) => action.label === 'second'))
  } finally {
    await store.restore()
  }
})

test('upsertProjectAction drops a non-string skill on an otherwise valid replacement', async () => {
  const cwd = await workspace()
  try {
    await writeFile(join(cwd, 'pstack.actions.json'), JSON.stringify([
      { id: 'dup', label: 'A', command: 'echo old', skill: 123, confirm: false },
    ]))
    const updated = await upsertProjectAction(cwd, { id: 'dup', label: 'A', kind: 'command', command: 'echo fixed', confirm: false })
    assert.equal(updated.replaced, true)
    assert.equal(updated.id, 'dup')

    const doc = JSON.parse(await readFile(join(cwd, 'pstack.actions.json'), 'utf8'))
    assert.equal('skill' in doc[0], false)

    const reloaded = await readProjectActions(cwd)
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 1)
    assert.equal(reloaded.actions[0].command, 'echo fixed')
    assert.equal('skill' in reloaded.actions[0], false)

    const requests = []
    const { ctx } = sessionCtx(cwd, { shell: {
      resolve: (request) => { requests.push(request); return request },
      execute: async (spec) => ({ result: async () => ({ exitCode: 0, stdout: { text: `ran:${spec.command}` }, stderr: { text: '' } }) }),
    } })
    const result = await runProjectAction(ctx, 'session-1', 'dup')
    assert.equal(result.exitCode, 0)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].command, 'echo fixed')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertGlobalAction drops a non-string skill on an otherwise valid replacement', async () => {
  const store = await globalStore()
  const cwd = await workspace()
  try {
    await writeFile(store.file, JSON.stringify([
      { id: 'dup', label: 'A', command: 'echo old', skill: 123, confirm: false },
    ]))
    const updated = await upsertGlobalAction({ id: 'dup', label: 'A', kind: 'command', command: 'echo fixed', confirm: false })
    assert.equal(updated.replaced, true)
    assert.equal(updated.id, 'dup')

    const doc = JSON.parse(await readFile(store.file, 'utf8'))
    assert.equal('skill' in doc[0], false)

    const reloaded = await readGlobalActions()
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 1)
    assert.equal(reloaded.actions[0].command, 'echo fixed')
    assert.equal('skill' in reloaded.actions[0], false)

    const requests = []
    const { ctx } = sessionCtx(cwd, { shell: {
      resolve: (request) => { requests.push(request); return request },
      execute: async (spec) => ({ result: async () => ({ exitCode: 0, stdout: { text: `ran:${spec.command}` }, stderr: { text: '' } }) }),
    } })
    const result = await runProjectAction(ctx, 'session-1', 'dup')
    assert.equal(result.action.scope, 'global')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].command, 'echo fixed')
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})

test('upsertGlobalAction drops a workspace cwd from a global command', async () => {
  const store = await globalStore()
  const cwd = await workspace()
  try {
    await writeFile(store.file, JSON.stringify([
      { id: 'dup', label: 'A', command: 'echo old', cwd: 'sub', confirm: false },
    ]))
    const updated = await upsertGlobalAction({ id: 'dup', label: 'A', kind: 'command', command: 'echo fixed', confirm: false })
    assert.equal(updated.replaced, true)
    assert.equal(updated.id, 'dup')

    const doc = JSON.parse(await readFile(store.file, 'utf8'))
    assert.equal('cwd' in doc[0], false)

    const reloaded = await readGlobalActions()
    assert.deepEqual(reloaded.issues, [])
    assert.equal(reloaded.actions.length, 1)
    assert.equal(reloaded.actions[0].command, 'echo fixed')
    assert.equal('cwd' in reloaded.actions[0], false)

    const requests = []
    const { ctx } = sessionCtx(cwd, { shell: {
      resolve: (request) => { requests.push(request); return request },
      execute: async (spec) => ({ result: async () => ({ exitCode: 0, stdout: { text: `ran:${spec.command}` }, stderr: { text: '' } }) }),
    } })
    const result = await runProjectAction(ctx, 'session-1', 'dup')
    assert.equal(result.action.scope, 'global')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].command, 'echo fixed')
    assert.equal(requests[0].workdir, cwd)
  } finally {
    await store.restore()
    await rm(cwd, { recursive: true, force: true })
  }
})
