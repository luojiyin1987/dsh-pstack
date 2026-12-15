import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

function installAnchors() {
  const anchors = new Set()
  const push = (path) => {
    if (typeof path === 'string' && path !== '') anchors.add(path)
  }
  push(process.env.DSH_INSTALL_DIR)
  push(process.env.DSH_HOST_MODULE_ROOT)
  // Desktop ships the CLI inside app.asar; the Host process has no DSH_INSTALL_DIR.
  if (process.resourcesPath) {
    push(join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
    push(join(process.resourcesPath, 'app', 'node_modules', '@deepseek-ai', 'dsh'))
  }
  return [...anchors]
}

export function hostModule(name) {
  const require = createRequire(import.meta.url)
  for (const anchor of installAnchors()) {
    try { return pathToFileURL(require.resolve(name, { paths: [anchor] })).href }
    catch { /* Try the next installation. */ }
  }
  return undefined
}
