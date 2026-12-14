import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, resolve, relative, sep, isAbsolute } from 'node:path'
import { execFileSync } from 'node:child_process'

const inside = (root, path) => { const rel = relative(root, path); return rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep) }

/** File-tool evidence is independent of other agents' lifetimes. An opaque
 * shell/patch or a concurrent writer to the same file still prevents proof.
 */
export function createFileAttribution(cwd, decisionLog, getRoute, onProof) {
  let root
  try { root = realpathSync(cwd) } catch { /* An unavailable workspace yields no file proof. */ }
  const records = new Map()
  const target = (path, actorCwd) => {
    if (!root) return null
    try {
      const absolute = resolve(actorCwd ?? cwd, path)
      let parent = absolute
      while (true) { try { realpathSync(parent); break } catch (error) { if (error.code !== 'ENOENT') return null; parent = dirname(parent) } }
      const canonical = resolve(realpathSync(parent), relative(parent, absolute))
      if (!inside(root, canonical)) return null
      const rel = relative(root, canonical).split(sep).join('/')
      if (rel === decisionLog || rel.split('/').some(part => ['.git', '.pstack', 'node_modules', '.venv', 'venv', '__pycache__'].includes(part))) return null
      return canonical
    } catch { return null }
  }
  const snapshot = path => {
    try {
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32 * 1024 * 1024) return null
      if (!inside(root, realpathSync(path))) return null
      return createHash('sha256').update(String(stat.mode) + '\0').update(readFileSync(path)).digest('hex')
    } catch (error) { return error.code === 'ENOENT' ? 'missing' : null }
  }
  const eligible = path => {
    try { execFileSync('git', ['check-ignore', '--no-index', '-q', '--', relative(root, path)], { cwd, stdio: 'ignore', timeout: 3000 }); return false }
    catch (error) { return error.status === 1 || error.status === 128 || error.code === 'ENOENT' }
  }
  const flush = actor => {
    for (const record of records.values()) {
      if (record.actor !== actor || !record.done || !record.success || record.conflict || record.emitted) continue
      const route = record.route || getRoute(actor)
      if (!route) continue
      for (const proof of record.proofs ?? []) onProof({ ...proof, actor, route, tool: record.name, callId: record.callId, runId: record.runId ?? null })
      record.emitted = true
    }
  }
  return {
    begin({ callId, actor, name, args = {}, actorCwd, runId }) {
      const identified = callId !== undefined
      const id = identified ? `${actor}:${callId}` : Symbol('unidentified-mutator')
      if (records.has(id)) return records.get(id)
      const path = args?.file_path ?? args?.path
      const known = identified && /^(write|edit|write_file|edit_file)$/.test(name) && typeof path === 'string'
      const canonical = known ? target(path, actorCwd) : null
      const record = { id, callId, actor, runId, name, known, paths: canonical ? [canonical] : [], route: getRoute(actor), conflict: false, done: false }
      record.before = new Map(record.paths.map(file => [file, snapshot(file)]))
      for (const peer of records.values()) {
        if (!peer.done && (!peer.known || !known || peer.paths.some(file => record.paths.includes(file)))) peer.conflict = record.conflict = true
      }
      records.set(id, record)
      if (records.size > 4096) { const oldest = [...records.values()].find(item => item.done); if (oldest) records.delete(oldest.id) }
      return record
    },
    finish(record, success) {
      if (!record || record.done) return record
      record.done = true; record.success = success
      record.proofs = []
      for (const path of record.paths) {
        const beforeHash = record.before.get(path), afterHash = snapshot(path)
        if (beforeHash && afterHash && beforeHash !== afterHash && eligible(path)) record.proofs.push({ path: relative(root, path).split(sep).join('/'), beforeHash, afterHash })
      }
      flush(record.actor)
      return record
    },
    result(actor, callId, success) { return this.finish(records.get(`${actor}:${callId}`), success) },
    flush,
  }
}
