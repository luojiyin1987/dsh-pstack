import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

// Bundle trusted, static instructions directly into the kickoff. A worker
// should not spend two model turns asking the host for these same files.
const directory = new URL('../assets/', import.meta.url)
export const resourceBase = fileURLToPath(directory)
export const [entryInstructions, workerInstructions] = await Promise.all(
  ['entry.md', 'worker.md'].map(name => readFile(new URL(name, directory), 'utf8')),
)
