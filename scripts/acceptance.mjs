#!/usr/bin/env node
/** Real DSH Web + browser journey. No provider credentials, inference, or user profile writes. */
import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const run = promisify(execFile), root = fileURLToPath(new URL('../', import.meta.url))
const cdpUrl = process.env.PSTACK_BROWSER_CDP
if (!cdpUrl) throw new Error('Set PSTACK_BROWSER_CDP to a local CDP browser endpoint; see docs/ACCEPTANCE.md')
const endpoint = new URL(cdpUrl)
if (!['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) throw new Error('Acceptance CDP must be local')
const hostRoot = process.env.DSH_HOST_MODULE_ROOT ?? '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai'
const executable = process.env.DSH_TEST_EXECUTABLE ?? (hostRoot.includes('app.asar') ? '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness' : process.execPath)
const cli = join(hostRoot, 'dsh/lib/bin.js')
const home = await mkdtemp(join(tmpdir(), 'pstack-acceptance-'))
const output = resolve(process.env.PSTACK_ACCEPTANCE_OUTPUT ?? join(root, 'artifacts/acceptance', new Date().toISOString().replaceAll(':', '-')))
await mkdir(output, { recursive: true })
const env = { ...process.env, DSH_HOME: home, PSTACK_ACCEPTANCE_HOME: home, DSH_HOST_MODULE_ROOT: hostRoot,
  ...(hostRoot.includes('app.asar') ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }
const report = { date: new Date().toISOString(), plugin: JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version,
  scope: 'Real DSH Web, real plugin Client/HTTP/ConfigEditor and sandbox; deterministic child backend in native pipeline tests. No live LLM quality/cost test.', cases: [] }
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(fn, timeout = 25000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) { const value = await fn(); if (value) return value; await pause(150) }
  throw new Error('Acceptance wait timed out')
}
async function connect(url) {
  const ws = new WebSocket(url), pending = new Map(); let id = 0
  const listeners = new Map()
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    if (message.id) {
      const waiter = pending.get(message.id)
      if (!waiter) return
      pending.delete(message.id); clearTimeout(waiter.timeout)
      message.error ? waiter.reject(new Error(JSON.stringify(message.error))) : waiter.resolve(message.result)
    } else listeners.get(message.method)?.(message.params)
  })
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }) })
  return { on: (name, fn) => listeners.set(name, fn), close: () => ws.close(),
    call(method, params = {}) { return new Promise((resolve, reject) => {
      const key = ++id, timeout = setTimeout(() => { pending.delete(key); reject(new Error(`CDP timeout: ${method}`)) }, 30000)
      pending.set(key, { resolve, reject, timeout }); ws.send(JSON.stringify({ id: key, method, params }))
    }) } }
}
let host, browser, page, contextId, hostLog = '', acceptDialog = true
const record = name => { report.cases.push({ name, status: 'PASS' }); console.log(`PASS ${name}`) }
try {
  await run(executable, [cli, 'web', '--help'], { env, timeout: 30000 })
  const profile = join(home, 'profiles/web'), pkg = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'))
  const packageName = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).name
  pkg.dependencies[packageName] = `file:${root}`; pkg.dsh.profile.bundles.push(packageName)
  await writeFile(join(profile, 'package.json'), JSON.stringify(pkg, null, 2))
  const link = join(profile, 'node_modules', packageName)
  await mkdir(resolve(link, '..'), { recursive: true }); await symlink(root, link, process.platform === 'win32' ? 'junction' : 'dir')
  const overlay = join(home, 'acceptance.patch.yml')
  await writeFile(overlay, JSON.stringify([{ insert: [
    { id: 'pstack-acceptance-probe', name: join(root, 'scripts/acceptance-probe.mjs') },
    { id: 'pstack-todo-acceptance-probe', name: join(root, 'scripts/todo-acceptance-probe.mjs') },
  ] }]))
  host = spawn(executable, [cli, 'web', '--patch', overlay, '--host', '127.0.0.1', '--port', '0', '--no-open'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const stream of [host.stdout, host.stderr]) stream.on('data', chunk => { hostLog += String(chunk) })
  const url = await until(() => {
    if (host.exitCode !== null) throw new Error('Isolated DSH exited; inspect host.log')
    return hostLog.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/)?.[0]
  })
  const version = await fetch(new URL('/json/version', cdpUrl)).then(r => r.json())
  browser = await connect(version.webSocketDebuggerUrl)
  contextId = (await browser.call('Target.createBrowserContext')).browserContextId
  const targetId = (await browser.call('Target.createTarget', { url: 'about:blank', browserContextId: contextId })).targetId
  const target = await until(async () => (await fetch(new URL('/json/list', cdpUrl)).then(r => r.json())).find(target => target.id === targetId))
  page = await connect(target.webSocketDebuggerUrl)
  page.on('Page.javascriptDialogOpening', () => { void page.call('Page.handleJavaScriptDialog', { accept: acceptDialog }) })
  await page.call('Page.enable')
  await page.call('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1050, deviceScaleFactor: 1, mobile: false })
  const evaluate = async expression => {
    const value = await page.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (value.exceptionDetails) throw new Error(value.exceptionDetails.exception?.description ?? value.exceptionDetails.text)
    return value.result.value
  }
  const click = text => evaluate(`(()=>{const b=[...document.querySelectorAll('button')].find(e=>e.textContent.trim()===${JSON.stringify(text)});if(!b)throw new Error('Button missing');b.click();return true})()`)
  const field = 'document.querySelector("select[aria-label=每阶段人数上限]")'
  const concurrency = 'document.querySelector("select[aria-label=并行工作会话上限]")'
  const saved = () => until(() => evaluate(`[...document.querySelectorAll('.pstack-settings div')].some(e => !e.children.length && e.textContent.trim() === '已保存')`))
  const setCount = value => evaluate(`(()=>{const s=${field};s.value=${JSON.stringify(String(value))};s.dispatchEvent(new Event('change',{bubbles:true}));return true})()`)
  await page.call('Page.navigate', { url })
  await until(() => evaluate(`!!document.querySelector('button[aria-label="插件"]')`))
  await until(async () => {
    await evaluate(`(()=>{const next=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='继续');if(next)next.click();else if(document.body.innerText.includes('开始使用'))document.querySelector('button[aria-label="关闭"]')?.click();return true})()`)
    return evaluate(`![...document.querySelectorAll('[role="dialog"]')].some(e=>e.textContent.includes('预览版说明')||e.textContent.includes('开始使用'))`)
  })
  await evaluate(`document.querySelector('button[aria-label="插件"]').click()`)
  await until(() => evaluate(`!!document.querySelector('button[aria-label="查看 DSH pstack"]')`))
  await evaluate(`document.querySelector('button[aria-label="查看 DSH pstack"]').click()`)
  await until(() => evaluate(`!!${field}`))
  record('Installed plugin detail exposes the real settings page')
  const timeoutField = 'document.querySelector("input[aria-label=评审超时秒数]")'
  assert.equal(await evaluate(`${timeoutField}.value`), '600')
  await evaluate(`(()=>{const e=${timeoutField};Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'900');e.dispatchEvent(new Event('input',{bubbles:true}));return true})()`)
  const autoAuthorizationField = 'document.querySelector("input[aria-label=自动授权子模型]")'
  assert.equal(await evaluate(`${autoAuthorizationField}.checked`), true)
  const auth = await evaluate(`(async()=>{const r=await fetch('/api/pstack-acceptance/authorization',{method:'POST'});const x=await r.json();if(!r.ok)throw new Error(x.error);return x})()`)
  assert.equal(auth.result.status, 'authorized', JSON.stringify(auth))
  assert.equal(auth.enabled, true)
  assert.deepEqual(auth.allowedModels, [{ provider: 'preserved', model: 'existing' }, { provider: 'openai', model: 'acceptance-coder' }, { provider: 'vendor', model: 'acceptance-review' }])
  assert.deepEqual(auth.defaultModel, { provider: 'preserved', model: 'default' })
  assert.equal(auth.effective.routes.includes('openai/acceptance-coder'), true)
  for (const key of ['optOutUntouched', 'persistedRevisionChanged', 'repeatedWriteSkipped']) assert.equal(auth[key], true, JSON.stringify(auth))
  report.authorization = auth
  record('Default model authorization writes through real SettingsForms and ConfigEditor, preserves existing routes/default and updates live native permissions')
  assert.equal(await evaluate(`${concurrency}.value`), '0')
  await setCount(2)
  await until(() => evaluate(`!!localStorage.getItem('dsh-pstack:settings-draft:v1')`))
  await click('保存设置')
  await saved()
  assert.equal(await evaluate(`(async()=> (await fetch('/api/dsh-pstack/config').then(r=>r.json())).config.discussionAgents)()`), 2)
  assert.equal(await evaluate(`(async()=> (await fetch('/api/dsh-pstack/config').then(r=>r.json())).config.verificationTimeoutSeconds)()`), 900)
  assert.equal(await evaluate(`(async()=> (await fetch('/api/dsh-pstack/config').then(r=>r.json())).config.taskConcurrency)()`), 0)
  record('Independent participant and unlimited session settings save through the real ConfigEditor')
  await setCount(3)
  const other = await evaluate(`(async()=>{const current=await fetch('/api/dsh-pstack/config').then(r=>r.json());return (await fetch('/api/dsh-pstack/config',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({revision:current.revision,discussionAgents:4})})).status})()`)
  assert.equal(other, 200)
  await click('保存设置')
  await until(() => evaluate(`!!document.querySelector('[role="alert"]')?.textContent.includes('草稿已保留')`))
  assert.equal(await evaluate(`${field}.value`), '3')
  assert.equal(await evaluate(`(async()=> (await fetch('/api/dsh-pstack/config').then(r=>r.json())).config.discussionAgents)()`), 4)
  record('Concurrent writer produces a conflict without overwriting server or draft')
  await evaluate('window.__pstackAcceptanceReload = true')
  await page.call('Page.reload')
  await until(() => evaluate(`window.__pstackAcceptanceReload !== true && document.readyState === 'complete' && !!document.querySelector('button[aria-label="插件"]')`))
  await evaluate(`(()=>{if(document.body.innerText.includes('开始使用'))document.querySelector('button[aria-label="关闭"]')?.click();if(!document.querySelector('select[aria-label="每阶段人数上限"]'))document.querySelector('button[aria-label="插件"]').click();return true})()`)
  await until(() => evaluate(`!!document.querySelector('button[aria-label="查看 DSH pstack"]') || !!${field}`))
  if (!await evaluate(`!!${field}`)) await evaluate(`document.querySelector('button[aria-label="查看 DSH pstack"]').click()`)
  await until(() => evaluate(`!!${field} && document.body.innerText.includes('已恢复草稿')`))
  assert.equal(await evaluate(`${field}.value`), '3')
  record('Reload restores the unsaved draft and warns about server changes')
  acceptDialog = false; await click('重新读取'); assert.equal(await evaluate(`${field}.value`), '3')
  acceptDialog = true; await click('重新读取')
  await until(() => evaluate(`!!${field} && ${field}.value==='4'`))
  record('Discard requires confirmation and reloads the latest server version')
  const isolation = await evaluate(`(async()=>{const r=await fetch('/api/pstack-acceptance/research',{method:'POST'});const x=await r.json();if(!r.ok)throw new Error(x.error);return x})()`)
  for (const key of ['fsDenied', 'readSucceeded', 'shellDenied', 'escalationDenied', 'delegationDenied']) assert.equal(isolation[key], true, key)
  assert.equal(isolation.fsWriteExists, false); assert.equal(isolation.shellWriteExists, false)
  report.isolation = isolation
  record('Real research preset permits reads and denies fs/shell writes, escalation and delegation')
  // Check the real UI/HTTP/save path with an isolated offline startup fixture.
  // This never invokes an authenticated reviewer or changes its user profile.
  const reviewerPath = join(home, 'offline-codex')
  await writeFile(reviewerPath, '#!/bin/sh\n[ "$1" = "--version" ] && [ "$#" = "1" ]\n')
  await chmod(reviewerPath, 0o755)
  await evaluate(`(()=>{const s=[...document.querySelectorAll('summary')].find(e=>e.textContent==='本地 CLI 路径');if(!s.parentElement.open)s.click();return true})()`)
  const input = (label, value) => evaluate(`(()=>{const e=document.querySelector('input[aria-label=${JSON.stringify(label)}]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('input',{bubbles:true}));return true})()`)
  const addReviewer = async path => { await input('CLI 名称', 'codex'); await input('CLI 路径', path); await click('添加') }
  const codexOption = `document.querySelector('select[aria-label="评审 CLI"] option[value="codex"]')`
  await addReviewer(reviewerPath + '.missing')
  await until(() => evaluate(`!!${codexOption}?.textContent.includes('不可用')`))
  assert.equal(await evaluate(`${codexOption}.disabled`), true)
  assert.equal(await evaluate(`(()=>{const add=document.querySelector('input[aria-label="CLI 名称"]'),remove=document.querySelector('button[aria-label="移除 codex"]');return !!(remove.compareDocumentPosition(add)&Node.DOCUMENT_POSITION_FOLLOWING)})()`), true)
  record('New unavailable CLI is disabled and the add row stays below custom entries')
  await addReviewer(reviewerPath)
  await until(() => evaluate(`!!${codexOption} && !${codexOption}.disabled`))
  assert.equal(await evaluate(`document.querySelectorAll('button[aria-label="移除 codex"]').length`), 1)
  await evaluate(`(()=>{const s=document.querySelector('select[aria-label="评审 CLI"]');s.value='codex';s.dispatchEvent(new Event('change',{bubbles:true}));return true})()`)
  await click('保存设置')
  await saved()
  const reviewerConfig = await evaluate(`(async()=> (await fetch('/api/dsh-pstack/config').then(r=>r.json())).config)()`)
  assert.equal(reviewerConfig.verificationCli, 'codex')
  assert.equal(reviewerConfig.cliPaths.codex, reviewerPath)
  assert.equal(reviewerConfig.discussionAgents, 4)
  await click('重新读取')
  await until(() => evaluate(`!!${codexOption} && !${codexOption}.disabled && document.querySelector('select[aria-label="评审 CLI"]').value==='codex'`))
  record('A repaired custom Codex is immediately selectable as reviewer and survives save/reload without losing other settings')
  // Persisting a configured identity must not depend on filesystem health at
  // save time. Actual review/probing still refuses an unavailable executable.
  await rm(reviewerPath)
  const noExecutable = await evaluate(`(async()=> (await fetch('/api/dsh-pstack/cli-check',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:'codex',path:${JSON.stringify(reviewerPath)}})}).then(r=>r.json())).cli)()`)
  assert.equal(noExecutable.available, false)
  await setCount(5)
  await click('保存设置')
  await saved()
  const selectedOnly = await evaluate(`(async()=>{const current=await fetch('/api/dsh-pstack/config').then(r=>r.json());const r=await fetch('/api/dsh-pstack/config',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({revision:current.revision,verificationCli:'codex'})});return {status:r.status,body:await r.json()}})()`)
  assert.equal(selectedOnly.status, 200, JSON.stringify(selectedOnly))
  await writeFile(reviewerPath, '#!/bin/sh\n[ "$1" = "--version" ] && [ "$#" = "1" ]\n'); await chmod(reviewerPath, 0o755)
  await click('重新读取')
  await until(() => evaluate(`!!${codexOption} && !${codexOption}.disabled && ${field}.value==='5'`))
  record('A configured reviewer saves through full and partial updates even when its executable becomes unavailable; health still reports unavailable')
  await evaluate(`(()=>{const s=[...document.querySelectorAll('summary')].find(e=>e.textContent==='本地 CLI 路径');if(!s.parentElement.open)s.click();return true})()`)
  await evaluate(`document.querySelector('.pstack-settings').scrollIntoView()`)
  const clip = await evaluate(`(()=>{const r=document.querySelector('.pstack-settings').getBoundingClientRect();return {x:r.left+scrollX,y:r.top+scrollY,width:r.width,height:r.height,scale:1}})()`)
  const shot = await page.call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip })
  await writeFile(join(output, 'settings.png'), Buffer.from(shot.data, 'base64'))
  const todoAction = action => evaluate(`(async()=>{const r=await fetch('/api/pstack-acceptance/todo',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:${JSON.stringify(action)}})});const value=await r.json();if(!r.ok)throw new Error(value.error);return value})()`)
  const created = await todoAction('create')
  assert.equal(created.todos.filter(item => item.status === 'in_progress').length, 1)
  assert.equal(created.todos.filter(item => item.status === 'pending').length, 7)
  const ended = await todoAction('end')
  assert.equal(ended.todos.filter(item => item.status === 'in_progress').length, 0)
  assert.equal(ended.todos.filter(item => item.status === 'pending').length, 8)
  // The sidebar may paint an empty tree before its groups. Wait for the
  // requested row or its group, without collapsing an already visible row.
  const openFixture = async title => {
    const previous = await evaluate('performance.timeOrigin')
    await page.call('Page.reload')
    const leaf = text => `[...document.querySelectorAll('*')].find(e=>!e.children.length && e.textContent===${JSON.stringify(text)})`
    const row = leaf(title), group = leaf('未分组')
    await until(() => evaluate(`performance.timeOrigin !== ${previous} && !!(${row} || ${group})`))
    await evaluate(`(()=>{const group=${group}; if (!(${row}) && group?.closest('[aria-expanded]')?.getAttribute('aria-expanded') !== 'true') group?.click();return true})()`)
    await until(() => evaluate(`!!(${row})`))
    await evaluate(`(${row}).click()`)
  }
  await openFixture('PSTACK todo lifecycle acceptance')
  await until(() => evaluate(`document.querySelector('[data-pstack-todo-plan]')?.innerText.includes('本轮已结束 · 8 项计划未完成')`))
  assert.equal(await evaluate(`document.querySelectorAll('[data-testid="todo-panel"]').length`), 1)
  await evaluate(`document.querySelector('[data-pstack-todo-header]').click()`)
  assert.equal(await evaluate(`document.querySelectorAll('[data-pstack-todo-plan] [data-status="in_progress"]').length`), 0)
  assert.equal(await evaluate(`document.querySelectorAll('[data-pstack-todo-plan] li').length`), 8)
  await writeFile(join(output, 'todo-paused.png'), Buffer.from((await page.call('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
  const completed = await todoAction('complete')
  assert.equal(completed.todos.filter(item => item.status !== 'completed').length, 0)
  await until(() => evaluate(`document.querySelector('[data-pstack-todo-plan]')?.innerText.includes('8 已完成')`))
  assert.equal(await evaluate(`document.querySelectorAll('[data-pstack-todo-plan] [data-status="pending"], [data-pstack-todo-plan] [data-status="in_progress"]').length`), 0)
  report.todos = { created, ended, completed }
  await writeFile(join(output, 'todo-completed.png'), Buffer.from((await page.call('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
  record('Native todo_write 1 active + 7 pending ends as 8 retained unfinished plans, accurate idle UI, then manual completion yields zero active/pending')
  const trigger = 'document.querySelector("[data-pstack-mode-trigger]")'
  const toggle = 'document.querySelector("[data-pstack-mode-menu] [role=switch]")'
  const center = 'document.querySelector("[aria-label=任务中心]")'
  const stopAll = 'document.querySelector("[data-pstack-stop-all]")'
  await until(() => evaluate(`!!${trigger}`))
  assert.equal(await evaluate(`!!${stopAll}`), false)
  await evaluate(`${trigger}.click()`)
  await until(() => evaluate(`${toggle}?.disabled === false`))
  assert.equal(await evaluate(`${toggle}.getAttribute("aria-checked")`), 'false')
  await evaluate(`${toggle}.click()`)
  await until(() => evaluate(`${center}?.innerText.includes("任务与审批中心")`))
  assert.equal(await evaluate(`${center}.closest('[role=dialog]').getBoundingClientRect().width`), 430)
  const goals = await evaluate(`(async()=>{const r=await fetch('/api/dsh-pstack/goals?session=${created.id}'); return r.json()})()`)
  assert.deepEqual(goals, { goals: [] })
  assert.equal(await evaluate(`!!${stopAll}`), false)
  await writeFile(join(output, 'full-center.png'), Buffer.from((await page.call('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
  await evaluate(`${toggle}.click()`)
  await until(() => evaluate(`!${center} && !${stopAll} && ${toggle}?.getAttribute("aria-checked") === 'false'`))
  record('The native composer opens the Full task center, reads the authenticated goal store and returns to Standard')
  const restored = await todoAction('restore-full')
  await openFixture('PSTACK Full acceptance')
  await until(() => evaluate(`document.body.innerText.includes('允许此任务开启 /pstack 吗？')`))
  assert.equal(await evaluate(`!!${center}`), false)
  await writeFile(join(output, 'full-approval.png'), Buffer.from((await page.call('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
  await click('允许开启 /pstack')
  await until(() => evaluate(`!!${trigger} && !document.body.innerText.includes('允许此任务开启 /pstack 吗？')`))
  await evaluate(`${trigger}.click()`)
  await until(() => evaluate(`${center}?.innerText.includes('standard')`))
  const restoredGoal = await evaluate(`(async()=> (await fetch('/api/dsh-pstack/goals?session=${restored.id}').then(r=>r.json())).goals[0])()`)
  assert.equal(restoredGoal.approvals[0].actor, 'user')
  assert.equal(restoredGoal.tasks[0].mode, 'standard')
  assert.equal(restoredGoal.tasks[0].paused, true)
  record('A restored Lite upgrade is approved through the native DSH card without starting paused work')
  assert.equal(await evaluate(`/停止全部后台需求|StopAll/.test(${center}.innerText)`), false)
  await evaluate(`${trigger}.click()`)
  await until(() => evaluate(`!${center} && ${trigger}?.innerText.includes('后台 1') && ${stopAll}?.disabled === false`))
  const dialog = 'document.querySelector(\'[role="dialog"][aria-label="暂停全部任务？"]\')'
  const requestPause = async () => {
    await click('StopAll')
    await until(() => evaluate(`${dialog}?.innerText.includes('全部未完成任务')`))
  }
  await requestPause()
  await click('确认全部暂停')
  await until(() => evaluate(`!${dialog} && ${stopAll}?.disabled === false`))
  await evaluate(`${trigger}.click()`)
  await until(() => evaluate(`${center}?.innerText.includes('已暂停')`))
  await click('取消整个需求')
  await until(() => evaluate(`${trigger}?.innerText.includes('后台 0') && !${stopAll}`))
  record('StopAll stays available for paused work and disappears when all tasks end')
  const running = await todoAction('running-full')
  await openFixture('PSTACK StopAll acceptance')
  await until(() => evaluate(`!${center} && ${stopAll}?.disabled === false`))
  assert.equal(await evaluate('document.querySelectorAll("[data-pstack-stop-all]").length'), 1)
  await writeFile(join(output, 'full-stop-all.png'), Buffer.from((await page.call('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
  const previousControl = await evaluate(`(() => {
    const rect = ${stopAll}.getBoundingClientRect()
    return [...document.querySelectorAll('button')].map(b => {
      const r = b.getBoundingClientRect()
      return { label: b.getAttribute('aria-label'), gap: rect.left - r.right,
        aligned: r.top < rect.bottom && r.bottom > rect.top && r.width > 0 }
    }).filter(b => b.aligned && b.gap >= 0).sort((a,b) => a.gap - b.gap)[0]
  })()`)
  assert.match(previousControl?.label ?? '', /发送|Send/i, 'StopAll should be directly after Send')
  await requestPause()
  const confirmButton = `[...${dialog}.querySelectorAll('button')].find(b => b.textContent.trim() === '确认全部暂停')`
  assert.equal(await evaluate(`getComputedStyle(${confirmButton}).backgroundColor`), 'rgb(197, 48, 48)')
  await writeFile(join(output, 'full-pause-confirm.png'), Buffer.from((await page.call('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
  await evaluate(`[...${dialog}.querySelectorAll('button')].find(b => b.textContent.trim() === '取消').click()`)
  await until(() => evaluate(`!${dialog} && ${stopAll}?.disabled === false`))
  await requestPause()
  await evaluate(`${dialog}.querySelector('[aria-label="关闭"]').click()`)
  await until(() => evaluate(`!${dialog} && ${stopAll}?.disabled === false`))
  const afterReject = await evaluate(`(async()=> (await fetch('/api/dsh-pstack/goals?session=${running.id}').then(r=>r.json())).goals[0])()`)
  assert.deepEqual(afterReject.tasks.map(t => t.status), ['running', 'running'])
  record('Cancelling or closing the DSH pause dialog leaves both workers running')
  await requestPause()
  await click('确认全部暂停')
  await until(() => evaluate(`!${dialog} && ${stopAll}?.disabled === false`))
  const afterStop = await evaluate(`(async()=> (await fetch('/api/dsh-pstack/goals?session=${running.id}').then(r=>r.json())).goals[0])()`)
  assert.notEqual(afterStop.status, 'cancelled')
  assert.deepEqual(afterStop.tasks.map(t => [t.status, t.paused]), [['parked', true], ['parked', true]])
  record('StopAll sits after Send and pauses both workers only after red button confirmation')
  const native = await run(executable, ['--test', 'scripts/delegation.test.mjs', 'scripts/task-scope.test.mjs', 'scripts/todo-lifecycle.test.mjs'], { cwd: root, env, timeout: 30000 })
  await writeFile(join(output, 'native-pipeline.log'), native.stdout + native.stderr)
  record('Installed native pipeline verifies binding, quota, human confirmation and task exit with deterministic children')
  report.status = 'PASS'
} catch (error) {
  report.status = 'FAIL'; report.error = error.message; process.exitCode = 1
  console.error(error.stack)
  if (page) await page.call('Page.captureScreenshot', { format: 'png' })
    .then(shot => writeFile(join(output, 'failure.png'), Buffer.from(shot.data, 'base64'))).catch(() => {})
}
finally {
  if (browser && contextId) await browser.call('Target.disposeBrowserContext', { browserContextId: contextId }).catch(() => {})
  page?.close(); browser?.close()
  if (host && host.exitCode === null) { host.kill('SIGTERM'); await Promise.race([new Promise(resolve => host.once('exit', resolve)), pause(5000)]); if (host.exitCode === null) host.kill('SIGKILL') }
  await writeFile(join(output, 'host.log'), hostLog.replace(/token=[^\s]+/g, 'token=[REDACTED]'))
  await writeFile(join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n')
  await rm(home, { recursive: true, force: true })
  console.log(`Acceptance ${report.status}: ${output}`)
}
