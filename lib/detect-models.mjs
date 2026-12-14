/**
 * Reads which model routes and credentials this machine has configured, so the
 * settings page can offer them instead of asking a human to run a command.
 *
 * Sources, all of them ordinary files the Host already owns:
 *   - `~/.dsh/settings.yaml` and its `.imported` sibling: the default agent model
 *     and the subagent model list.
 *   - `~/.dsh/profiles/<profile>/settings.yaml`: the same keys when a profile
 *     keeps its own copy.
 *   - `~/.dsh/.credentials.yaml`: record names only. Only credential names are returned.
 *
 * Parsing is deliberately narrow: these files hold a handful of known keys, and
 * a real YAML parser would add a dependency for no benefit here.
 */

import { existsSync, readFileSync, accessSync, statSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

function readIfPresent(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

/** `provider: x` / `model: y` pairs under any `- provider:` list item. */
function routesFrom(text) {
  const routes = []
  const pairs = text.matchAll(/provider:\s*([\w.-]+)\s*\n\s*model:\s*([\w.-]+)/g)
  for (const [, provider, model] of pairs) routes.push(`${provider}/${model}`)
  const defaultMatch = /agent-default-model:\s*\n\s*provider:\s*([\w.-]+)\s*\n\s*model:\s*([\w.-]+)/.exec(text)
  if (defaultMatch !== null) routes.push(`${defaultMatch[1]}/${defaultMatch[2]}`)
  return routes
}

/**
 * Credential names in the file. The file is read locally;
 * only matched names leave this function.
 */
function keysFrom(text) {
  const keys = []
  for (const [, name] of text.matchAll(/^ {1,4}([A-Z][A-Z0-9_]{2,}):/gm)) keys.push(name)
  return keys
}

/**
 * Local command-line coding agents DSH is configured to drive over ACP.
 *
 * They are not model routes: a role feeds `subagent(model=...)`, which needs a
 * provider adapter. The card shows them anyway, labelled, because "which CLIs do
 * I have" is the other half of what a human wants to see here.
 *
 * @param {{ home?: string, profile?: string }} options
 * @returns {{ id: string, command: string, args: string[], enabled: boolean, available: boolean, path?: string }[]}
 */
export function detectLocalClis(options = {}) {
  const overrides = options.overrides ?? {}
  const home = options.home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const profile = options.profile ?? process.env.DSH_PROFILE ?? 'desktop'
  const files = [
    join(home, 'settings.yaml'),
    join(home, 'settings.yaml.imported'),
    join(home, 'profiles', profile, 'settings.yaml'),
  ]

  const found = new Map()
  for (const path of files) {
    const text = readIfPresent(path)
    if (text === '') continue
    // `- id: x` followed by `command: y` under the acp backends list.
    for (const match of text.matchAll(/- id:\s*([\w.-]+)\s*\n\s*(?:enabled:\s*(\w+)\s*\n\s*)?command:\s*([\w./-]+)/g)) {
      const [, id, enabled, command] = match
      if (found.has(id)) continue
      const override = typeof overrides[id] === 'string' ? overrides[id].trim() : ''
      const resolved = override === '' ? resolveCommand(command) : resolveCommand(override)
      found.set(id, {
        id,
        command,
        args: ['acp'],
        enabled: enabled === undefined ? true : enabled !== 'false',
        ...resolved,
        ...(override === '' ? {} : { override }),
      })
    }
  }
  return [...found.values()]
}

/**
 * Binaries worth offering even when nothing configured them: the agent CLIs a
 * person is likely to have installed. Each name maps to the ids it can answer
 * to, so `agent` and `cursor-agent` are one entry.
 */
const KNOWN = [
  ['codex', ['codex']],
  ['cursor-agent', ['cursor']],
  ['agent', ['cursor']],
  ['kimi', ['kimi']],
  ['claude', ['claude']],
  ['gemini', ['gemini']],
  ['opencode', ['opencode']],
  ['aider', ['aider']],
]

/** Directories to look in beyond PATH, for binaries shipped inside an app. */
const APP_HINTS = [
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin',
  '/Applications/Cursor.app/Contents/Resources/app/bin',
  '/opt/homebrew/bin',
  '/usr/local/bin',
]

/**
 * Every known agent CLI that resolves on this machine.
 * @returns {{ id: string, command: string, path: string, available: true, source: 'scan' }[]}
 */
export function scanLocalClis() {
  const dirs = [...(process.env.PATH ?? '').split(':').filter((dir) => dir !== ''), ...APP_HINTS]
  const seen = new Map()
  for (const [command, ids] of KNOWN) {
    const found = dirs.map((dir) => join(dir, command)).find((candidate) => existsSync(candidate))
    if (found === undefined) continue
    for (const id of ids) {
      if (seen.has(id)) continue
      seen.set(id, { id, command, path: found, available: true, source: 'scan' })
    }
  }
  return [...seen.values()]
}

/** Where a command would resolve on this process's PATH. */
function resolveCommand(command) {
  if (command.includes('/')) {
    return existsSync(command) ? { available: true, path: command } : { available: false }
  }
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (dir === '') continue
    const candidate = join(dir, command)
    if (existsSync(candidate)) return { available: true, path: candidate }
  }
  return { available: false }
}

export function resolveCli(settings, id) {
  const extra = String(settings.extraClis ?? '').split('\n').find(line => line.split('=')[0].trim() === id)
  const override = settings.cliPaths?.[id]?.trim()
  const local = detectLocalClis().find(cli => cli.id === id)
  const scanned = scanLocalClis().find(cli => cli.id === id)
  const command = override || (extra ? extra.slice(extra.indexOf('=') + 1).trim() : '') || local?.path || scanned?.path || id
  const resolved = resolveCommand(command)
  try {
    if (!resolved.path) throw new Error('not found')
    accessSync(resolved.path, constants.X_OK)
    if (!statSync(resolved.path).isFile()) throw new Error('not a file')
    return { id, path: resolved.path, available: true }
  } catch { return { id, path: resolved.path ?? command, available: false } }
}

/**
 * @param {{ home?: string, profile?: string }} options
 * @returns {{ routes: string[], keys: string[], sources: string[] }}
 */
export function detectModels(options = {}) {
  const home = options.home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const profile = options.profile ?? process.env.DSH_PROFILE ?? 'desktop'

  const candidates = [
    join(home, 'settings.yaml'),
    join(home, 'settings.yaml.imported'),
    join(home, 'profiles', profile, 'settings.yaml'),
  ]

  const routes = new Set()
  const sources = []
  for (const path of candidates) {
    const text = readIfPresent(path)
    if (text === '') continue
    sources.push(path)
    for (const route of routesFrom(text)) routes.add(route)
  }

  const credentials = readIfPresent(join(home, '.credentials.yaml'))
  const keys = credentials === '' ? [] : [...new Set(keysFrom(credentials))]

  return { routes: [...routes].sort(), keys, sources }
}

/** Configuration identity is separate from current executable health. */
export function configuredCliIds(settings) {
  const ids = new Set([...detectLocalClis(), ...scanLocalClis()].map(cli => cli.id))
  for (const [id, path] of Object.entries(settings.cliPaths ?? {})) {
    if (/^[a-z0-9][a-z0-9-]*$/.test(id) && typeof path === 'string' && path.trim()) ids.add(id)
  }
  for (const line of String(settings.extraClis ?? '').split('\n')) {
    const [rawId, ...rest] = line.split('='), id = rawId.trim()
    if (/^[a-z0-9][a-z0-9-]*$/.test(id) && rest.join('=').trim()) ids.add(id)
  }
  return [...ids]
}

export function mergedClis(settings) {
  const byId = new Map()
  for (const cli of detectLocalClis({ overrides: settings.cliPaths })) {
    byId.set(cli.id, { ...cli, source: 'acp' })
  }
  for (const line of String(settings.extraClis ?? '').split('\n')) {
    const [rawId, ...rest] = line.split('=')
    const id = (rawId ?? '').trim()
    const path = rest.join('=').trim()
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || path === '' || byId.has(id)) continue
    byId.set(id, { id, command: path, path, available: existsSync(path), source: 'extra' })
  }
  for (const cli of scanLocalClis()) {
    if (!byId.has(cli.id)) byId.set(cli.id, cli)
  }
  for (const [id, path] of Object.entries(settings.cliPaths ?? {})) {
    if (path) byId.set(id, { ...byId.get(id), id, command: path, ...resolveCli(settings, id), source: 'override' })
  }
  // A CLI that is not on this machine does not exist as far as this card is
  // concerned. It never reaches the payload, so nothing downstream has to hide
  // it; installing it, or adding a path, is what brings it into being.
  return [...byId.values()]
    .filter((cli) => cli.available === true)
    .sort((a, b) => a.id.localeCompare(b.id))
}
