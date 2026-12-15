/**
 * dsh-pstack: bundled skill provider.
 *
 * Registers every skill listed in `assets/registry.json`, which
 * `scripts/build-registry.mjs` generates from the bundled SKILL.md frontmatter.
 * The mode skill is registered under the configured command name, and its body
 * carries the active settings so the model reads them instead of guessing.
 *
 * @module dsh-pstack
 */

import { readFile } from 'node:fs/promises'
import { registerExitCommand } from './lib/exit-mode.mjs'
import {
  DEFAULTS, DETECTED, LOCAL_CLIS, ROLES, POOLS, LEGACY_ROLES, LEGACY_POOLS,
  MODE_SKILL, MODE_OFF_SKILL, normalizeConfig, renderSettings,
} from './lib/settings.mjs'
import { routeHealth } from './lib/model-catalog.mjs'
import { registerConfigRoute } from './lib/settings-route.mjs'
import { registerModeTracking } from './lib/mode-state.mjs'
import { registerCollaboration } from './lib/collaboration.mjs'
import { registerSessionRuntime } from './lib/session-runtime.mjs'
import { registerDelegation } from './lib/delegation.mjs'
import { registerWorkspaceTasks } from './lib/workspace-tasks.mjs'
import { scanLocalClis } from './lib/detect-models.mjs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PROVIDER_NAME = 'pstack'

/**
 * Rank of packaged skill providers, matching `BUNDLED_SKILL_RANK` in
 * `@deepseek-ai/dsh-skill`. Local roots (project 100/200, custom 300, user
 * 400/500) win a name collision, so a workspace copy can override this one.
 */
const BUNDLED_RANK = 600

const ASSETS_DIR = fileURLToPath(new URL('./assets/', import.meta.url))
const REGISTRY_FILE = new URL('./assets/registry.json', import.meta.url)

/**
 * Load the host's schemastery so the settings form is a native Config graph.
 * Packages shipped with dsh resolve from the installation, not from this
 * package, so the specifier is resolved from there rather than imported bare.
 * @returns the schema factory, or undefined when the host cannot supply it.
 */
function installAnchors() {
  const anchors = new Set()
  const push = (path) => {
    if (typeof path === 'string' && path !== '') anchors.add(path)
  }
  push(process.env.DSH_INSTALL_DIR)
  // Desktop ships the CLI inside app.asar; the Host process has no DSH_INSTALL_DIR.
  push(join(process.resourcesPath ?? '', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  push(join(process.resourcesPath ?? '', 'app', 'node_modules', '@deepseek-ai', 'dsh'))
  return [...anchors]
}

async function loadSchema() {
  const require = createRequire(import.meta.url)
  for (const anchor of installAnchors()) {
    try {
      const entry = require.resolve('@deepseek-ai/schemastery', { paths: [anchor] })
      const module = await import(pathToFileURL(entry).href)
      const factory = module.default ?? module
      if (typeof factory?.object === 'function') return factory
    } catch {
      // try the next anchor
    }
  }
  return undefined
}

const schema = await loadSchema()

/**
 * Plugin settings, rendered by the plugin settings page.
 * Every field changes what the provider serves; none is decorative.
 */
export const Config = schema === undefined
  ? undefined
  : schema.object({
    autoAuthorizeModels: schema.boolean().default(true)
      .description('自动开启宿主子代理选模，并将本插件配置的原生模型加入宿主授权列表；保留已有模型，影响宿主所有会话。关闭后不再自动同步。'),
    aliases: schema
      .string()
      .default(DEFAULTS.aliases)
      .description('备用指令名，逗号分隔，与 /pstack 等价。默认留空：只保留 /pstack。'),
    autoInvoke: schema
      .boolean()
      .default(DEFAULTS.autoInvoke)
      .description('允许模型自动触发该模式。开启后 /pstack 的说明会进入每轮模型 catalog，占用上下文。'),
    decisionLog: schema
      .string()
      .default(DEFAULTS.decisionLog)
      .description('决策日志路径。长任务与无人值守运行时，模式按这个路径写 decisions.tsv。'),
    collaboration: schema
      .union([schema.const('gated'), schema.const('always'), schema.const('per-task')])
      .default('gated')
      .description('多模型协作什么时候启用。gated：本次会话里声明过 /pstack 之后一直有效；per-task：只对声明它的那次任务有效，任务结束即回到普通行为；always：随时可协作。'),
    exitCompactMinTokens: schema.number().min(0).default(8000)
      .description('退出模式时触发原生压缩的历史 Token 门槛，不计系统提示。默认 8000；短对话不付摘要成本。'),
    humanConfirmation: schema.boolean().default(false).description('讨论结果由用户二次确认；在各方案底部显示选择按钮。'),
    taskConcurrency: schema.number().min(1).max(8).default(4).description('多会话任务并发数，整数 1–8；任务模式通过会话开关单独开启。'),
    discussionAgents: schema.number().min(1).max(5).default(3).description('每阶段参与 Agent 的人数上限，整数 1–5，默认 3；工作阶段默认使用上限，独立评审阶段默认 1。'),
    efforts: schema
      .object(
        Object.fromEntries(
          ROLES.map(({ key, label }) => [key, schema.string().default('').description(`${label} 的推理等级；留空跟随模型默认`)]),
        ),
      )
      .description('每个角色的推理等级。可选值来自模型的适配器；留空表示不指定。'),
    pools: schema
      .object(
        Object.fromEntries(
          POOLS.map((pool) => [
            pool.key,
            schema.string().default('').description(`${pool.label}档模型池，逗号分隔。${pool.hint}`),
          ]),
        ),
      )
      .description('多模型任务的模型池。角色只指定单个模型，需要多个模型的任务从这三档里取。'),
    extraClis: schema
      .string()
      .default('')
      .description('额外添加的本地 CLI，每行 `id=/绝对路径`。扫描到的和 ACP 配置里的不用写进来。'),
    cliPaths: schema
      .object(
        Object.fromEntries(
          [...new Set([...LOCAL_CLIS, ...scanLocalClis()].map(cli => cli.id))].map(id => [id, schema.string().default('').description(`${id} 的可执行文件路径；留空使用扫描或 ACP 路径`)]),
        ),
      )
      .description('本地 CLI（ACP 后端）的路径修正。填了就以它为准，用来补 PATH 里找不到的 codex / kimi。'),
    verificationCli: schema
      .string()
      .default('')
      .description('独立评审 CLI。当前执行适配器支持 codex；会运行只读评审并核对证据。留空不启用独立 CLI 验证，进程独立不代表厂商一定不同。'),
    verificationReuse: schema.union([schema.const('reuse'), schema.const('off')]).default('reuse').description('Reuse identical fingerprint-bound reviews with explicit degradation; off always runs a fresh reviewer.'),
    verificationMaxCommands: schema.number().min(1).max(100).default(4).description('Maximum commands the independent reviewer may run; at least 1 so a zero-budget rubber stamp is impossible.'),
    verificationEvidenceCharacters: schema.number().min(1).max(240000).default(24000).description('Hard character budget for local reviewer evidence.'),
    verificationTimeoutSeconds: schema.number().min(30).max(1800).default(600).description('独立 CLI 评审超时秒数，整数 30–1800，默认 600。超时保留诊断并保持未验证。'),
    models: schema
      .object(
        Object.fromEntries(
          ROLES.map(({ key, label, shape }) => [
            key,
            schema.string().default('inherit')
              .description(`${label}。${shape === 'list' ? '可逗号分隔多条路由。' : '只允许一条路由。'}可选：inherit 或 provider/model。`),
          ]),
          ...Object.keys({ ...LEGACY_ROLES, ...LEGACY_POOLS }).map((key) => [
            key,
            schema.string().default('inherit').description(`旧键；保留原值并说明迁移，目标为「${LEGACY_ROLES[key] ?? LEGACY_POOLS[key]}」。`),
          ]),
        ),
      )
      .description(
        DETECTED.routes.length === 0
          ? '这台机器上没有检测到模型路由，全部继承父会话。'
          : `检测到的模型路由：${DETECTED.routes.join('、')}。已配置的密钥：${DETECTED.keys.join('、') || '(无)'}。每个角色选一个，inherit 表示跟随父会话。`,
      ),
    verificationBar: schema
      .union([schema.const('standard'), schema.const('strict')])
      .default(DEFAULTS.verificationBar)
      .description('验证门槛。strict 要求每次声明完成前贴出命令输出，没有输出一律按未验证上报。'),
  })

/** @type {Map<string, object> | undefined} */
let registryCache = undefined

async function loadRegistry() {
  if (registryCache !== undefined) return registryCache
  const registry = JSON.parse(await readFile(REGISTRY_FILE, 'utf8'))
  registryCache = registry.entries
  return registryCache
}

function buildCandidates(entries, settings, nativeExit) {
  const byName = new Map()
  for (const entry of entries) {
    const isMode = entry.group === 'router' || entry.name === MODE_SKILL
    const name = isMode ? MODE_SKILL : entry.name
    const bodyPath = `${ASSETS_DIR}${entry.body}`
    byName.set(name, {
      name,
      description: entry.description,
      ...(entry.whenToUse === undefined ? {} : { whenToUse: entry.whenToUse }),
      invocation: {
        // Native exit owns its palette entry; skill-only hosts keep a fallback.
        modelInvocable: isMode ? settings.autoInvoke : entry.modelInvocable === true,
        userInvocable: isMode || (entry.name === MODE_OFF_SKILL && !nativeExit),
      },
      provider: PROVIDER_NAME,
      source: 'bundled',
      resourceBase: { kind: 'directory', path: entry.resourceBase === './' ? ASSETS_DIR : `${ASSETS_DIR}${entry.resourceBase}` },
      rank: BUNDLED_RANK,
      locator: { name, body: bodyPath, mode: isMode },
      path: bodyPath,
    })
  }

  const mode = byName.get(MODE_SKILL)
  if (mode !== undefined) {
    for (const alias of settings.aliases) {
      if (byName.has(alias)) continue
      byName.set(alias, { ...mode, name: alias, locator: { ...mode.locator, name: alias } })
    }
  }

  return byName
}

function createProvider(ctx, settings, nativeExit, collaboration, runtime) {
  let cachedNames = undefined

  async function candidates() {
    if (cachedNames !== undefined) return cachedNames
    cachedNames = buildCandidates(await loadRegistry(), settings, nativeExit)
    return cachedNames
  }

  return {
    name: PROVIDER_NAME,
    async list() {
      return [...(await candidates()).values()]
    },
    async get(candidate) {
      const known = (await candidates()).get(candidate.name)
      if (known === undefined || known.locator.body !== candidate.locator?.body) {
        throw new Error(`pstack does not serve a skill named ${String(candidate.name)}`)
      }
      const body = await readFile(known.locator.body, 'utf8')
      return {
        name: known.name,
        description: known.description,
        ...(known.whenToUse === undefined ? {} : { whenToUse: known.whenToUse }),
        invocation: known.invocation,
        provider: known.provider,
        source: known.source,
        resourceBase: known.resourceBase,
        path: known.path,
        content: known.locator.mode ? `${body}${renderSettings(settings, await routeHealth(ctx, settings), collaboration.enabled)}\nSession checks: ${runtime.enabled ? 'pstack_preflight, pstack_verify and pstack_closeout are available. Global catalogue metadata is not permission. Read the runtime session preflight before delegation.' : 'runtime checks unavailable; session authorization and independent verification are NOT VERIFIED.'}\n` : body,
      }
    },
  }
}

/** Cordis plugin name. */
export const name = 'skill-pstack'

/** Service required by the bundled provider. */
export const inject = ['skills']

/**
 * Register the bundled provider on `ctx.skills`.
 * @param ctx - Cordis context carrying the skill registry.
 * @param config - the settings declared by {@link Config}.
 */
export function apply(ctx, config) {
  const settings = normalizeConfig(config)
  const entryAuthorization = registerModeTracking(ctx, settings)
  const runtime = registerSessionRuntime(ctx, settings, entryAuthorization)
  const collaboration = registerCollaboration(ctx, { ...settings, runtime })
  registerDelegation(ctx, runtime)
  const tasks = registerWorkspaceTasks(ctx, settings, runtime)
  const nativeExit = registerExitCommand(ctx, settings)
  ctx.skills.registerProvider(() => createProvider(ctx, settings, nativeExit, collaboration, runtime))
  registerConfigRoute(ctx, settings, collaboration, runtime, tasks)
}
