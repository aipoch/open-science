/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type -- Plain CommonJS for electron-builder's afterPack hook. */
const { readdir } = require('node:fs/promises')
const { join, relative } = require('node:path')
const asar = require('@electron/asar')

// The shared ONNX runtime is also used by non-speech features. Reject it only
// inside a Sherpa platform package, but reject Sherpa's own libraries anywhere.
const nativeExtension = /\.(?:node|dll|dylib|so(?:\.\d+)*)$/i
const sherpaName = /(?:^|\/)(?:lib)?sherpa[-_]onnx[._-][^/]*$/i
const platformPackage = /(?:^|\/)node_modules\/sherpa-onnx-(?:darwin|linux|win(?:32)?)-[^/]+\//i

module.exports = async function verifyDictationPayload(root, target) {
  function check(file, prefix = '') {
    const name = file.replaceAll('\\', '/').replace(/^\/+/, '')
    if (nativeExtension.test(name) && (sherpaName.test(name) || platformPackage.test(name)))
      throw new Error(`On-demand dictation engine found in ${target}: ${prefix}${name}`)
  }
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue
    const file = join(entry.parentPath, entry.name)
    const name = relative(root, file).replaceAll('\\', '/')
    check(name)
    if (entry.isFile() && /\.asar$/i.test(entry.name)) {
      let members
      asar.uncache(file)
      try {
        members = asar.listPackage(file)
      } catch (cause) {
        throw new Error(`Cannot inspect ${target} archive ${name}`, { cause })
      } finally {
        asar.uncache(file)
      }
      for (const member of members) check(member, `${name}:`)
    }
  }
}
