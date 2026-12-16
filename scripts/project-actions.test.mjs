import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  appendProjectAction,
  discoverProjectSkills,
  ProjectActionError,
  listProjectActions,
  parseProjectActions,
  readProjectActions,
  runProjectAction,
} from '../lib/project-actions.mjs'
import { registerConfigRoute } from '../lib/settings-route.mjs'
import { normalizeConfig } from '../lib/settings.mjs'

const workspace = () => mkdtemp(join(tmpdir(), 'pstack-actions-'))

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
