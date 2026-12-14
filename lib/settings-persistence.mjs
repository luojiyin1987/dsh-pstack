import { createHash } from 'node:crypto'
import { normalizeConfig } from './settings.mjs'

const ordered = value => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])])) : value

/** Hash the effective config, including legacy/unknown fields a client must not erase. */
export const configRevision = config => createHash('sha256').update(JSON.stringify(ordered(config ?? {}))).digest('hex')

export function readConfiguration(ctx, settings) {
  const entry = ctx.fiber.entry
  const row = ctx.get('configEditor')?.configuration?.().find(row => row.entry === entry)
  const raw = entry.options ? entry.options.config ?? {} : row ? { ...row.inherited, ...row.override } : settings
  return { raw, revision: configRevision(raw), config: normalizeConfig({ ...raw,
    aliases: Array.isArray(raw.aliases) ? raw.aliases.join(',') : raw.aliases }) }
}

/** Compare inside ConfigEditor.edit: the host holds profile/home file locks here. */
export async function saveConfiguration(editor, entry, revision, patch) {
  let saved
  await editor.edit(entry, current => {
    if (configRevision(current) !== revision) {
      const error = new Error('设置已被其他页面或进程修改。草稿已保留，请重新读取后再保存。')
      error.status = 409
      throw error
    }
    saved = { ...current, ...patch }
    for (const key of ['models', 'efforts', 'pools', 'cliPaths']) {
      if (patch[key]) saved[key] = { ...(current[key] ?? {}), ...patch[key] }
    }
    return saved
  })
  return { revision: configRevision(saved) }
}
