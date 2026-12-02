// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { readdir } from 'node:fs/promises'

/**
 * Every `.mjs` module below `root`, as sorted POSIX-relative paths. The engine fingerprint and
 * the extractor's standalone evidence both hash exactly this list, so newly added or moved
 * helpers always change the fingerprint.
 * @param {string | URL} root
 * @returns {Promise<string[]>}
 */
export async function listResourceModules(root) {
  const entries = await readdir(root, { recursive: true })
  return entries
    .map((entry) => entry.split('\\').join('/'))
    .filter((entry) => entry.endsWith('.mjs'))
    .sort()
}
