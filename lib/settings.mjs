import { detectModels, detectLocalClis, mergedClis } from './detect-models.mjs'

export const MODE_SKILL = 'pstack'
export const MODE_OFF_SKILL = 'pstack-off'
export const DETECTED = detectModels()
export const LOCAL_CLIS = detectLocalClis()

export const ROLES = [
  { key: 'feature-refactoring', label: '开发重构', shape: 'single', upstream: 'feature, refactoring' },
  { key: 'bug-fix', label: '缺陷修复', shape: 'single', upstream: 'bug-fix' },
  { key: 'perf-issue', label: '性能优化', shape: 'single', upstream: 'perf-issue' },
  { key: 'hillclimb', label: '持续优化', shape: 'single', upstream: 'hillclimb' },
  { key: 'judgment-and-prose', label: '评审撰文', shape: 'single', upstream: 'judgment and prose' },
]

/**
 * The multi-model jobs used to be roles. They are not the same kind of thing: a
 * role names one model, a multi-model job names a capability tier and lets the
 * pool supply the members. Three tiers cover every job, and the mapping from job
 * to tier is fixed rather than configurable - that is the part a human should not
 * have to keep consistent.
 */
export const POOLS = [
  { key: 'strong', label: '强', hint: '错了代价高：开发重构、性能优化、评审撰文' },
  { key: 'medium', label: '中', hint: '要推理但范围窄：缺陷修复、对抗评审' },
  { key: 'weak', label: '弱', hint: '反复跑的活：持续优化、并行执行' },
]

/** Keys a profile written before this change may still carry, and where they land. */
export const LEGACY_ROLES = {
  code: 'feature-refactoring',
  judgment: 'judgment-and-prose',
  verification: 'interrogate-reviewers',
  requirements: 'judgment-and-prose',
  fanout: 'swarm-workers',
}

/** Retired multi-model roles, and the pool their stored routes move into. */
export const LEGACY_POOLS = {
  'arena-runners': 'strong',
  'arena-cross-judge': 'strong',
  'swarm-workers': 'weak',
  'interrogate-reviewers': 'medium',
}

export const DEFAULTS = {
  autoAuthorizeModels: true,
  runLedger: true,
  aliases: '',
  autoInvoke: false,
  decisionLog: 'decisions.tsv',
  verificationBar: 'standard',
  verificationCli: '',
  verificationTimeoutSeconds: 600,
  verificationEvidenceCharacters: 24000,
  verificationMaxCommands: 4,
  verificationReuse: 'reuse',
  extraClis: '',
  pools: { strong: '', medium: '', weak: '' },
  efforts: {},
  collaboration: 'gated',
  humanConfirmation: false,
  discussionAgents: 3,
  taskConcurrency: 0,
  exitCompactMinTokens: 8000,
}

export function normalizeConfig(config) {
  const merged = { ...DEFAULTS, ...(config ?? {}) }
  // `alias` was the single-name field before the aliases list existed.
  const rawAliases = typeof merged.aliases === 'string' ? merged.aliases : String(merged.alias ?? DEFAULTS.aliases)
  return {
    autoAuthorizeModels: merged.autoAuthorizeModels !== false,
    runLedger: merged.runLedger !== false,
    taskConcurrency: merged.taskConcurrency === 0 ? 0 : Number.isFinite(merged.taskConcurrency) ? Math.max(1, Math.min(8, Math.trunc(merged.taskConcurrency))) : 0,
    verificationReuse: merged.verificationReuse === 'off' ? 'off' : 'reuse',
    verificationMaxCommands: Number.isInteger(merged.verificationMaxCommands) && merged.verificationMaxCommands >= 1 && merged.verificationMaxCommands <= 100 ? merged.verificationMaxCommands : 4,
    verificationEvidenceCharacters: Number.isInteger(merged.verificationEvidenceCharacters) && merged.verificationEvidenceCharacters > 0 && merged.verificationEvidenceCharacters <= 240000 ? merged.verificationEvidenceCharacters : 24000,
    verificationTimeoutSeconds: Number.isInteger(merged.verificationTimeoutSeconds) && merged.verificationTimeoutSeconds >= 30 && merged.verificationTimeoutSeconds <= 1800
      ? merged.verificationTimeoutSeconds : DEFAULTS.verificationTimeoutSeconds,
    additionalModels: Object.fromEntries(Object.entries(merged.models ?? {})
      .filter(([key, value]) => !ROLES.some(role => role.key === key) && typeof value === 'string')),
    exitCompactMinTokens: Number.isFinite(merged.exitCompactMinTokens) && merged.exitCompactMinTokens >= 0
      ? Math.floor(merged.exitCompactMinTokens) : DEFAULTS.exitCompactMinTokens,
    aliases: rawAliases
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name !== '' && name !== MODE_SKILL),
    autoInvoke: merged.autoInvoke === true,
    decisionLog: typeof merged.decisionLog === 'string' && merged.decisionLog.trim() !== ''
      ? merged.decisionLog.trim()
      : DEFAULTS.decisionLog,
    verificationBar: merged.verificationBar === 'strict' ? 'strict' : 'standard',
    cliPaths: Object.fromEntries(Object.entries(merged.cliPaths ?? {})
      .filter(([id, value]) => /^[a-z0-9][a-z0-9-]*$/.test(id) && typeof value === 'string')
      .map(([id, value]) => [id, value.trim()])),
    extraClis: typeof merged.extraClis === 'string' ? merged.extraClis : '',
    pools: Object.fromEntries(
      POOLS.map(({ key }) => {
        const written = Object.prototype.hasOwnProperty.call(merged.pools ?? {}, key)
        const own = merged.pools?.[key]
        const resolved = typeof own === 'string' ? own.trim() : ''
        // a written pool is the answer even when empty; emptying a pool must stick
        if (written) return [key, resolved]
        // a profile written while these were roles still holds real routes
        for (const [oldKey, pool] of Object.entries(LEGACY_POOLS)) {
          if (pool !== key) continue
          const legacy = merged.models?.[oldKey]
          if (typeof legacy === 'string' && legacy !== '' && legacy !== 'inherit') return [key, legacy]
        }
        // the retired review panel was a free-form member list; its members are
        // the medium tier by definition
        if (key === 'medium' && typeof merged.reviewPanel === 'string' && merged.reviewPanel.trim() !== '') {
          return [key, merged.reviewPanel.trim()]
        }
        return [key, '']
      }),
    ),
    collaboration: ['always', 'per-task'].includes(merged.collaboration) ? merged.collaboration : 'gated',
    humanConfirmation: merged.humanConfirmation === true,
    discussionAgents: Number.isInteger(merged.discussionAgents) && merged.discussionAgents >= 1 && merged.discussionAgents <= 5 ? merged.discussionAgents : 3,
    efforts: Object.fromEntries(
      ROLES.map(({ key }) => {
        const value = merged.efforts?.[key]
        return [key, typeof value === 'string' ? value.trim() : '']
      }),
    ),
    verificationCli: config?.verificationCli === undefined && String(merged.models?.verification ?? '').startsWith('cli:')
      ? merged.models.verification.slice(4).trim()
      : typeof merged.verificationCli === 'string' ? merged.verificationCli.trim()
      : '',
    models: Object.fromEntries(
      ROLES.map(({ key }) => {
        const written = Object.prototype.hasOwnProperty.call(merged.models ?? {}, key)
        if (written) {
          const value = merged.models[key]
          return [key, typeof value === 'string' && value !== '' ? value : 'inherit']
        }
        // Never written under this key: an older profile may hold the same intent
        // under a retired name, and that value fills the role once.
        for (const [oldKey, target] of Object.entries(LEGACY_ROLES)) {
          if (target !== key) continue
          const legacy = merged.models?.[oldKey]
          if (typeof legacy === 'string' && legacy !== '' && legacy !== 'inherit') return [key, legacy]
        }
        return [key, 'inherit']
      }),
    ),
  }
}

export function renderSettings(settings, health, collaborationPanel = false) {
  const roles = Object.fromEntries(ROLES.map(({ key }) => {
    const route = settings.models[key] || 'inherit'
    const effort = settings.efforts[key]
    return [key, effort && !route.includes('@') && route !== 'inherit' && !route.startsWith('cli:') ? `${route}@${effort}` : route]
  }))
  const gates = {
    gated: 'Only after invocation, for this conversation.',
    'per-task': 'Only this task. Ordinary follow-ups need fresh invocation.',
    always: 'Active even before invocation.',
  }
  const lines = [
    '\n## Active settings',
    `/${MODE_SKILL}${settings.aliases.map(alias => ' /' + alias).join(' ')}. Auto-invoke ${settings.autoInvoke ? 'on' : 'off'}. Collaboration: ${gates[settings.collaboration]} /${MODE_OFF_SKILL} overrides all gates until explicit re-entry. Handle ordinary follow-ups yourself using the compacted summary as needed.`,
    `Append one row per decision to ${JSON.stringify(settings.decisionLog)}. Verification bar: ${settings.verificationBar}.`,
    settings.verificationBar === 'strict' && 'Without pasted command output report NOT VERIFIED.',
    `Shared sessions opt-in, concurrency ${settings.taskConcurrency || 'unlimited'}. Discussion participant limit: ${settings.discussionAgents} per stage including pending and nested. Work defaults to limit, review to one.`,
    collaborationPanel ? 'pstack_collaboration available.' : 'Host live panels are unavailable. Report inline.',
    settings.humanConfirmation ? 'Human confirmation required. Finish, expose buttons and wait for user selection before continuing.' : 'Choose by evidence.',
    `Host model auto-authorization ${settings.autoAuthorizeModels ? 'enabled' : 'disabled'}. Report actual entry audit and issues. Session preflight controls access.`,
    `Roles (provider/model@effort): ${JSON.stringify(roles)}`,
    `Pools: ${JSON.stringify(settings.pools)}`,
    'Arena strong + medium across vendors. Cross-review strong outside author vendor. Swarm weak. Adversaries medium across vendors.',
  ]
  if (Object.keys(settings.additionalModels).length) {
    lines.push(`Extra bindings (canonical settings win, report CLI assignments): ${JSON.stringify(settings.additionalModels)}`)
  }
  if (health?.length) {
    lines.push('Catalogue only, NOT session spawn authorization. Efforts and defaults or errors:',
      ...health.map(row => JSON.stringify(row.served ? [row.route, row.efforts, row.defaultEffort] : [row.route, row.error])))
  }
  const ids = [...new Set(Object.values(roles).filter(route => route.startsWith('cli:')).map(route => route.slice(4)))]
  if (ids.length) {
    const clis = mergedClis(settings)
    lines.push('CLI roles run separately with noninteractive flags. Ask once if unclear.',
      ...ids.map(id => `${id}: ${clis.find(cli => cli.id === id)?.path ?? 'not on PATH'}`))
  }
  if (settings.verificationCli) {
    lines.push(`Code requires pstack_verify (${settings.verificationCli}) before pstack_closeout. Exit zero alone cannot prove PASS or vendor independence.`)
  }
  return lines.filter(Boolean).join('\n') + '\n'
}
