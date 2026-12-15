#!/usr/bin/env node
/** Bundle the original GIF for image loading without host API routing/auth. */
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'

const image = await readFile(new URL('../assets/avatar/lauren-tan-original.gif', import.meta.url))
assert.match(image.subarray(0, 6).toString(), /^GIF8[79]a$/)
const path = new URL('../client.js', import.meta.url), source = await readFile(path, 'utf8')
const pattern = /const AVATAR_ORIGINAL = '[^']*'/g
assert.equal([...source.matchAll(pattern)].length, 1, 'one original-avatar declaration must exist')
const updated = source.replace(pattern, `const AVATAR_ORIGINAL = 'data:image/gif;base64,${image.toString('base64')}'`)
if (updated !== source) await writeFile(path, updated)
console.log(`Original avatar bundled unchanged (${image.length} bytes)`)
