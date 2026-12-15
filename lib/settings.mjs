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

/** Which pool each multi-model job draws from, and the vendor rule it carries. */
const POOL_USE = [
  ['方案竞选', '一条强、一条中，且两者不同厂商'],
  ['交叉评审', '强池，且不是作者的厂商'],
  ['并行执行', '弱池，分片之间不必不同'],
  ['对抗评审', '中池，且不同厂商'],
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
  taskConcurrency: 4,
  exitCompactMinTokens: 8000,
}

export function normalizeConfig(config) {
  const merged = { ...DEFAULTS, ...(config ?? {}) }
  // `alias` was the single-name field before the aliases list existed.
  const rawAliases = typeof merged.aliases === 'string' ? merged.aliases : String(merged.alias ?? DEFAULTS.aliases)
  return {
    autoAuthorizeModels: merged.autoAuthorizeModels !== false,
    taskConcurrency: Number.isFinite(merged.taskConcurrency) ? Math.max(1, Math.min(8, Math.trunc(merged.taskConcurrency))) : 4,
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
  const lines = [
    '',
    '## Active settings',
    `- Multi-session task concurrency: ${settings.taskConcurrency ?? 4}. Task mode is opt-in through the conversation switch, off by default; each task uses an independent session and worktree. Tasks commit on their branch, never push, and leave integration to the coordinator.`,
    `- Automatic host child-model authorization: ${settings.autoAuthorizeModels !== false ? 'enabled; pstack uses the host settings API to enable selection and merge its validated native model routes. Check entry/preflight results for failures.' : 'disabled; use the host existing authorization without automatically changing it.'}`,
    '- Preferred delegation: when pstack_subagent is available, use it with binding, description, prompt and optional name/route/fallbackReason. It resolves preflight and starts one native child in one call. Default access=read-only is sandbox-enforced research/review; set access=workspace-write explicitly for implementation. It retains native authorization, approvals and stage guards. The manual preflight/native procedure below is for fallback or diagnosis, not an extra step before every pstack_subagent.',
    '',
    `- Command: \`/${MODE_SKILL}\` to enter, \`/${MODE_OFF_SKILL}\` to leave${settings.aliases.length === 0 ? '' : ` (also ${settings.aliases.map((a) => `\`/${a}\``).join(', ')})`}.`,
    `- Decision log: \`${settings.decisionLog}\`. One row per decision, append only.`,
  ]
  if (settings.verificationBar === 'strict') {
    lines.push('- Verification bar: strict. Never report a task complete without pasting the command output that proves it. A claim without output is reported as NOT VERIFIED.')
  } else {
    lines.push('- Verification bar: standard. State what you ran and what it showed.')
  }
  lines.push('- Auto-invoke: ' + (settings.autoInvoke ? 'on. This mode may be selected without the human typing it.' : 'off. The human starts it by name.'))
  lines.push(`- Discussion participant limit: ${settings.discussionAgents} per stage, including pending startups and nested delegation. Work/proposal stages default to this count; a separate review stage defaults to one. Supply phase and participants to pstack_collaboration when the stage needs fewer agents; never exceed the configured limit. Finish a stage before starting the next. Human confirmation: ${settings.humanConfirmation ? 'required. Finish the discussion to expose preference buttons, then wait. Only the user panel choice unlocks continuation.' : 'off; the main agent chooses from the evidence.'}`)
  lines.push('- Shared routing policy: read <resourceBase>/references/models.md. Resolve role/pool bindings with pstack_preflight and use resolved.invocation unchanged. Choose an eligible pool alternative with binding and route; a failed invocation needs an explicit public fallbackReason before substitution. No silent inheritance, guessed slugs or automatic refusal rephrasing.')
  lines.push('- Entry consent: current hosts retain their live model-selection settings without permission changes. On legacy hosts only, a committed `/pstack` or alias authorizes catalogue-verified configured native child routes when this top-level session has no recorded policy. Existing policies stay unchanged; CLI routes are excluded. Repeat the runtime entryAuthorization.message as one short public audit line on entry, including any issues; never invent a session authorization result from this settings preview.')
  lines.push('- Role bindings are assignments to carry out with native delegation, not automatic dispatch. Before coding, use pstack_subagent with the applicable coding binding and access=workspace-write; for manual delegation, resolve the coding role with pstack_preflight first. The implementation brief must permit scoped writes and name its tests. When the configured coding route differs from the parent model, the parent coordinates and must not implement the source changes itself; native file tools enforce this before execution. Shell mutation is still audited at closeout. Only deliberate inheritance, a matching parent route or a publicly recorded fallback permits parent implementation. Pass the returned invocation verbatim: provider and model together, reasoning_effort when specified; omit all three only for deliberate inheritance. Review the resulting diff. A read-only review or spawnVerified alone does not prove coding participation; closeout requires current-task write evidence for the coding route or a public fallbackReason. Provider refusals are branch failures: report the native error and do not automatically rephrase/retry.')
  lines.push(collaborationPanel
    ? '- Collaboration display: `pstack_collaboration` is available. Follow the panel protocol in Show the collaboration: start before spawning, finish after results and verification. The panel observes real child events.'
    : '- Collaboration display: live panels are unavailable in this host. Use attributed public progress and results in ordinary replies; never claim a live panel exists.')
  lines.push('- An explicit `/pstack-off` ends this discipline until the user explicitly re-enters, including under the always gate. Continue in the same agent; do not spawn a classifier or execution child for ordinary follow-ups. Afterwards each request stands on what it needs: one that names what it wants is answered from itself, one that points at earlier work is answered from the compacted summary rather than the full transcript.')
  if (settings.models !== undefined) {
    // Each route is named by its three parts, which is the shape a delegation
    // takes: a joined `provider/model` string hides whether the effort was
    // chosen or inherited, and hides when two routes were meant.
    const one = (route, effort) => {
      if (route === 'inherit') return 'inherit (the session model, no override)'
      if (route.startsWith('cli:')) return `local CLI \`${route.slice(4)}\``
      const cut = route.indexOf('/')
      if (cut === -1) return `\`${route}\``
      const suffix = effort === undefined || effort === '' ? '' : ` reasoningEffort=${effort}`
      return `provider=${route.slice(0, cut)} model=${route.slice(cut + 1)}${suffix}`
    }
    const chosen = ROLES.map(({ key, label }) => {
      const value = settings.models[key] ?? 'inherit'
      const parts = value.split(',').map((part) => part.trim()).filter((part) => part !== '')
      const effort = settings.efforts?.[key]
      const described = parts.length > 1
        ? parts.map((part) => one(part, '')).join(' + ')
        : one(value, effort)
      return `${label} [${key}] → ${described}`
    }).join('; ')
    lines.push(`- Roles: ${chosen}.`)
    lines.push('- Role settings are resolved by pstack_preflight under the shared routing policy; reading a packaged skill file does not supply the parent conversation settings.')
  }
  if (Object.keys(settings.additionalModels ?? {}).length) {
    lines.push(`- Additional configured model keys (preserved verbatim): ${JSON.stringify(settings.additionalModels)}. These are legacy or extra bindings, not new active role slots. Canonical roles/pools take precedence where explicitly set; never silently use an extra key to overwrite them. Explicit CLI assignments such as requirements or verification must be reported, not lost.`)
  }
  if (settings.collaboration === 'gated') {
    lines.push('- Collaboration gate: gated. Single-model until `/pstack` is declared in this session; once declared, the roles and pools above stay live for the rest of the conversation. Without a declaration, work as one model and do not fan out.')
  } else if (settings.collaboration === 'per-task') {
    lines.push('- Collaboration gate: per-task. You are in the mode because the request that opened this task declared `/pstack`. Apply the discipline to that task only. When you report it finished, the mode ends: the next request is handled as one model unless it declares `/pstack` again. Do not carry checklists, gates or delegation habits into the next task.')
  } else {
    lines.push('- Collaboration gate: open. The roles above may be used even before `/pstack` is declared.')
  }
  if (Array.isArray(health) && health.length > 0) {
    const described = health.map((row) => {
      if (!row.served) return `\`${row.route}\` catalogue=unavailable (${row.error})`
      const effort = row.efforts.length === 0
        ? 'no reasoning levels'
        : `${row.efforts.join(',')}${row.defaultEffort === '' ? '' : ` default=${row.defaultEffort}`}`
      return `\`${row.route}\` catalogue=available ${effort}`
    }).join('; ')
    lines.push(`- Global model catalogue only (NOT session spawn authorization): ${described}. This is metadata availability, not permission to delegate. Current authorization must come from pstack_preflight or list_subagent_models in the calling session. A blocked configured role is not permission to silently inherit the parent.`)
  }
  if (settings.pools !== undefined) {
    const described = POOLS.map(({ key, label }) => {
      const value = String(settings.pools[key] ?? '').trim()
      if (value === '') return `${label}池 → (empty, fall back to the session model)`
      return `${label}池 → ${value.split(',').map((entry) => {
        const trimmed = entry.trim()
        const at = trimmed.indexOf('@')
        if (at === -1) return `\`${trimmed}\``
        return `\`${trimmed.slice(0, at)}\` (reasoningEffort=${trimmed.slice(at + 1)})`
      }).join(', ')}`
    }).join('; ')
    lines.push(`- Model pools: ${described}.`)
    lines.push(`- Who draws from what: ${POOL_USE.map(([job, rule]) => `${job} takes ${rule}`).join('; ')}. Empty pool: deliberately inherit the session model. Nonempty pool: use the first route whose session authorization, model/effort metadata and execution mechanism are available. If every entry is blocked or unverified, report BLOCKED; never treat that as an empty pool or silently inherit. A successful preflight is not proof a spawn ran; report any runtime rejection.`)
  }
  const cliRoles = ROLES.filter(({ key }) => String(settings.models[key] ?? '').startsWith('cli:'))
  if (cliRoles.length > 0) {
    const names = cliRoles.map(({ key, label }) => {
      const cli = mergedClis(settings).find((c) => `cli:${c.id}` === settings.models[key])
      return `${label} → \`${cli?.id ?? String(settings.models[key]).slice(4)}\` (${cli?.path ?? 'not on PATH'})`
    }).join('; ')
    lines.push(`- Delegated to a local CLI: ${names}. Run that binary with its own non-interactive flags instead of \`subagent(model=…)\`; ask the human once if a flag is unclear.`)
  }
  if (settings.verificationCli !== '') {
    lines.push(`- Independent verification is required for code delivery: call pstack_verify with the configured \`${settings.verificationCli}\` reviewer, then pstack_closeout. CLI exit zero alone is not PASS. Failed, missing, stale or issue-bearing review means NOT VERIFIED; name the reviewer and evidence. Process independence does not prove a different model vendor.`)
  }
  if (DETECTED.routes.length > 0) {
    lines.push(`- Routes this host reports: ${DETECTED.routes.map((r) => `\`${r}\``).join(', ')}. Keys configured: ${DETECTED.keys.join(', ') || 'none'}.`)
  }
  lines.push('')
  return lines.join('\n')
}
