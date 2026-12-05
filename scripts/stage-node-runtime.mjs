/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { isBuiltin } from 'node:module'
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { x as extractTar } from 'tar'
import { unzipSync } from 'fflate'
import { build } from 'esbuild'
import { fetch, EnvHttpProxyAgent } from 'undici'

const root = resolve(import.meta.dirname, '..')
export const nodeRuntime = JSON.parse(await readFile(join(root, 'build/node-runtime.json'), 'utf8'))
const archiveLimit = 100 * 1024 * 1024
const stagingVersion = 3
export const NODE_RUNTIME_DOWNLOAD_BACKOFF_MS = [5_000, 15_000]
const npmRequiredFiles = ['package.json', 'LICENSE', 'bin/npm-cli.js', 'bin/npx-cli.js']
const npmDirectory = 'node_modules/npm'
const cliBundle = 'cli-bundle.cjs'
const initTemplate = 'node_modules/init-package-json/lib/default-input.js'
const bundledEntries = {
  cli: 'lib/cli/entry.js',
  // The upstream npx launcher imports these definitions before forwarding to npm exec.
  definitions: 'node_modules/@npmcli/config/lib/definitions/index.js',
  prefix: 'bin/npm-prefix.js',
  gyp: 'node_modules/node-gyp/bin/node-gyp.js'
}

// npm starts its CLI through a runtime-computed path. Keep that loader and the public
// launchers intact, including their Unix shebangs and npx's npm_execpath handling.
const keepNpmScript = new Set([
  'index.js',
  'bin/npm-cli.js',
  'bin/npx-cli.js',
  'lib/cli.js',
  'lib/cli/validate-engines.js'
])

function npmBundleSource(name, source) {
  if (name === 'node_modules/node-gyp/lib/node-gyp.js') {
    // Give esbuild a bounded glob for the command table and its help text.
    source = source.replace(/require\('\.\/' \+ (command|c)\)/g, "require('./' + $1 + '.js')")
  } else if (name === 'node_modules/init-package-json/lib/init-package-json.js') {
    source = source.replace(
      "require.resolve('./default-input.js')",
      "require('node:path').join(__dirname, 'default-input.js')"
    )
  } else if (name === 'node_modules/fdir/dist/index.cjs') {
    // The following require already loads the bundled optional dependency in the same try block.
    source = source.replace('require.resolve("picomatch");', '')
  }
  if (/\b__dirname\b/.test(source)) {
    // Anchor disk reads to the installed bundle, including when another Node runs npm-cli.js.
    const directory = JSON.stringify(posix.dirname(name))
    source = source.replace(
      /^((?:#![^\n]*\n)?(?:\s*['"]use strict['"];?)?)/,
      (directive) => directive + `\nconst __dirname = npmAssetPath(${directory});\n`
    )
  }
  return source
}

async function bundleNpm(runtime) {
  const output = join(runtime, npmDirectory)
  const source = join(runtime, 'npm-source')
  await rename(output, source)
  const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
  if (manifest.version !== '10.9.9')
    throw new Error(`Review npm bundle inputs for npm ${manifest.version}.`)
  const options = {
    absWorkingDir: source,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    bundle: true,
    keepNames: true,
    tsconfigRaw: {},
    metafile: true,
    write: false
  }
  // Each loader returns the module's exports. In particular, cli() returns npm's
  // entry function; upstream validate-engines calls that function with process.
  const dispatch = Object.entries(bundledEntries)
    .map(([key, file]) => `exports.${key} = () => require(${JSON.stringify('./' + file)})`)
    .join('\n')
  const bundle = await build({
    ...options,
    stdin: { contents: dispatch, resolveDir: source, sourcefile: 'npm-entries.cjs' },
    outfile: join(output, cliBundle),
    external: ['node-gyp/bin/node-gyp.js'],
    banner: { js: "const npmAssetPath = (name) => require('node:path').join(__dirname, name);" },
    plugins: [
      {
        name: 'npm-runtime-paths',
        setup(builder) {
          builder.onLoad({ filter: /\.[cm]?js$/ }, async ({ path }) => ({
            contents: npmBundleSource(
              relative(source, path).split(sep).join('/'),
              await readFile(path, 'utf8')
            ),
            resolveDir: dirname(path)
          }))
        }
      }
    ]
  })
  // promzard reads this script from disk and evaluates it with the user's project context.
  const template = await build({
    ...options,
    entryPoints: [initTemplate],
    outfile: join(output, initTemplate)
  })
  for (const result of [bundle, template]) {
    const sourceRoot = `${source}${sep}`
    const outsideInputs = Object.keys(result.metafile.inputs).filter((name) => {
      if (!isAbsolute(name) && !name.startsWith('../') && !name.startsWith('..\\')) return false
      const input = resolve(name)
      return input !== source && !input.startsWith(sourceRoot)
    })
    if (outsideInputs.length)
      throw new Error('npm resolved a build input outside the verified Node archive.')
    for (const file of Object.values(result.metafile.outputs)) {
      for (const item of file.imports) {
        if (
          !isBuiltin(item.path) &&
          !(item.kind === 'require-resolve' && item.path === 'node-gyp/bin/node-gyp.js')
        )
          throw new Error(`Unbundled npm dependency: ${item.path}`)
      }
    }
    for (const file of result.outputFiles) {
      await mkdir(dirname(file.path), { recursive: true })
      await writeFile(file.path, file.contents)
    }
  }
  const notices = []
  for (const entry of await readdir(source, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    const key = relative(source, path).split(sep).join('/')
    if (/^(licen[cs]e|notice|copying)([.-].*)?$/i.test(posix.basename(key))) {
      notices.push(key + '\n\n' + (await readFile(path, 'utf8')))
      if (key !== 'LICENSE') continue
    }
    if (/\.[cm]?js$/.test(key) && !keepNpmScript.has(key)) continue
    await mkdir(dirname(join(output, key)), { recursive: true })
    // Both trees are in the same private staging directory. Moving retained files
    // preserves their archive modes, including the POSIX npm and npx launchers.
    await rename(path, join(output, key))
  }
  await writeFile(
    join(output, 'THIRD-PARTY-NOTICES.txt'),
    notices.sort().join('\n\n----------\n\n')
  )
  for (const [key, name] of Object.entries(bundledEntries)) {
    const path = join(output, name)
    const loader = posix.relative(posix.dirname(name), cliBundle)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, `#!/usr/bin/env node\nmodule.exports = require('${loader}').${key}()\n`, {
      mode: 0o755
    })
  }
  await rm(source, { recursive: true })
}
const launchers = (platform) =>
  platform === 'win32' ? ['npm', 'npx', 'npm.cmd', 'npx.cmd'] : ['npm', 'npx']

// Keep runtime code, templates, package metadata and licenses; omit only documentation.
const includeNpmFile = (path) => {
  const parts = path.split('/')
  return (
    parts.every((part) => part && part !== '.' && part !== '..' && !part.includes('\\')) &&
    !['docs', 'man'].includes(parts[0]) &&
    !/^(readme(?:\.md|\.markdown)?|changelog(?:\.md)?|history\.md|changes\.md)$/i.test(parts.at(-1))
  )
}

async function runtimeFiles(output, executable, includeNpm) {
  const files = [executable, 'LICENSE']
  if (!includeNpm) return files.sort()
  files.push(...launchers(executable === 'node.exe' ? 'win32' : 'unix'))
  async function visit(relative) {
    for (const entry of await readdir(join(output, relative), { withFileTypes: true })) {
      const path = `${relative}/${entry.name}`
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile()) files.push(path)
      else throw new Error(`Node runtime contains an unsupported entry: ${path}`)
    }
  }
  await visit(npmDirectory)
  return files.sort()
}
export async function verifyNodeArchive(path, expected) {
  if ((await fileDigest(path, archiveLimit)) !== expected)
    throw new Error('Node runtime archive checksum mismatch.')
}

export async function fetchNodeRuntimeArchive(
  url,
  { dispatcher, fetchImpl = fetch, delay = sleep, log = console.warn } = {}
) {
  for (let attempt = 0; attempt <= NODE_RUNTIME_DOWNLOAD_BACKOFF_MS.length; attempt += 1) {
    let response
    try {
      response = await fetchImpl(url, {
        signal: AbortSignal.timeout(120_000),
        dispatcher
      })
    } catch (error) {
      if (attempt === NODE_RUNTIME_DOWNLOAD_BACKOFF_MS.length) throw error
      const pause = NODE_RUNTIME_DOWNLOAD_BACKOFF_MS[attempt]
      log(
        `Node runtime download failed (attempt ${attempt + 1}/${NODE_RUNTIME_DOWNLOAD_BACKOFF_MS.length + 1}); retrying after ${pause}ms`
      )
      await delay(pause)
      continue
    }
    if (response.ok && response.body) return response
    if (response.body?.cancel) await response.body.cancel()
    const error = new Error(`Node runtime download failed (${response.status}).`)
    const retryable = response.ok || response.status === 429 || response.status >= 500
    if (!retryable || attempt === NODE_RUNTIME_DOWNLOAD_BACKOFF_MS.length) throw error
    const pause = NODE_RUNTIME_DOWNLOAD_BACKOFF_MS[attempt]
    log(
      `Node runtime download failed (attempt ${attempt + 1}/${NODE_RUNTIME_DOWNLOAD_BACKOFF_MS.length + 1}); retrying after ${pause}ms`
    )
    await delay(pause)
  }
}

async function fileDigest(path, limit = Infinity) {
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(path)) {
    size += chunk.length
    if (size > limit) throw new Error('Node runtime archive exceeds the download limit.')
    hash.update(chunk)
  }
  return hash.digest('hex')
}

async function reusableRuntime(output, identity, executable, includeNpm) {
  try {
    const receipt = JSON.parse(await readFile(join(output, 'version.json'), 'utf8'))
    if (!receipt || typeof receipt !== 'object') return false
    if (Object.entries(identity).some(([key, value]) => receipt[key] !== value)) return false
    const files = await runtimeFiles(output, executable, includeNpm)
    if (includeNpm && npmRequiredFiles.some((name) => !files.includes(`${npmDirectory}/${name}`)))
      return false
    if (JSON.stringify(Object.keys(receipt.files ?? {}).sort()) !== JSON.stringify(files))
      return false
    for (const name of files) {
      const path = join(output, name)
      const info = await stat(path)
      if (!info.isFile() || receipt.files?.[name] !== (await fileDigest(path))) return false
      if (
        process.platform !== 'win32' &&
        executable === 'node' &&
        ['node', 'npm', 'npx'].includes(name) &&
        !(info.mode & 0o111)
      )
        return false
      if (
        includeNpm &&
        executable === 'node' &&
        ['npm', 'npx'].includes(name) &&
        (await readlink(path)) !== `${npmDirectory}/bin/${name}-cli.js`
      )
        return false
    }
    return true
  } catch (error) {
    if (['ENOENT', 'EINVAL'].includes(error.code) || error instanceof SyntaxError) return false
    throw error
  }
}

export async function extractNodeRuntime(archive, output, platform, arch) {
  const archiveRoot = `node-v${nodeRuntime.version}-${platform === 'win32' ? 'win' : platform}-${arch}`
  const executable = platform === 'win32' ? 'node.exe' : 'bin/node'
  const entries = new Set([`${archiveRoot}/${executable}`, `${archiveRoot}/LICENSE`])
  const npmPrefix = `${archiveRoot}/${platform === 'win32' ? '' : 'lib/'}node_modules/npm/`
  const included = (path) =>
    entries.has(path) ||
    (path.startsWith(npmPrefix) && includeNpmFile(path.slice(npmPrefix.length)))
  await mkdir(output, { recursive: true })
  if (platform === 'win32') {
    const files = unzipSync(await readFile(archive), { filter: (entry) => included(entry.name) })
    for (const entry of entries)
      if (!files[entry]) throw new Error(`Node runtime is missing ${entry}.`)
    for (const [entry, contents] of Object.entries(files)) {
      const target = join(
        output,
        entry.startsWith(npmPrefix)
          ? `${npmDirectory}/${entry.slice(npmPrefix.length)}`
          : entry.endsWith('/LICENSE')
            ? 'LICENSE'
            : 'node.exe'
      )
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, contents, { flag: 'wx' })
    }
  } else {
    await extractTar({
      file: archive,
      cwd: output,
      strip: 1,
      strict: true,
      filter: (path, entry) => included(path) && entry.type === 'File'
    })
    await rename(join(output, 'bin/node'), join(output, 'node'))
    await rm(join(output, 'bin'), { recursive: true })
    await chmod(join(output, 'node'), 0o755)
    await rename(join(output, 'lib/node_modules'), join(output, 'node_modules'))
    await rm(join(output, 'lib'), { recursive: true })
  }
  for (const launcher of launchers(platform)) {
    const target = join(output, launcher)
    if (platform === 'win32') await copyFile(join(output, npmDirectory, 'bin', launcher), target)
    else {
      await chmod(join(output, npmDirectory, 'bin', `${launcher}-cli.js`), 0o755)
      await symlink(`${npmDirectory}/bin/${launcher}-cli.js`, target)
    }
  }
  for (const name of [
    platform === 'win32' ? 'node.exe' : 'node',
    'LICENSE',
    ...npmRequiredFiles.map((name) => `${npmDirectory}/${name}`)
  ]) {
    const info = await stat(join(output, name))
    if (!info.isFile() || info.size === 0) throw new Error(`Node runtime has an invalid ${name}.`)
  }
}

export async function stageNodeRuntime({
  platform = process.platform,
  arch = process.arch,
  output = join(root, 'out/node-runtime', `${platform}-${arch}`),
  cache = join(root, 'node_modules/.cache/node-runtime'),
  reuse = false,
  includeNpm = true
} = {}) {
  const source = nodeRuntime.archives[`${platform}-${arch}`]
  if (!source) throw new Error(`No pinned Node runtime for ${platform}/${arch}.`)
  await mkdir(cache, { recursive: true })
  const archive = join(cache, source.file)
  try {
    await verifyNodeArchive(archive, source.sha256)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    const dispatcher = new EnvHttpProxyAgent()
    try {
      const response = await fetchNodeRuntimeArchive(
        `https://nodejs.org/dist/v${nodeRuntime.version}/${source.file}`,
        { dispatcher }
      )
      const temporary = `${archive}.${randomUUID()}.partial`
      try {
        const chunks = []
        let size = 0
        for await (const chunk of response.body) {
          size += chunk.length
          if (size > archiveLimit)
            throw new Error('Node runtime archive exceeds the download limit.')
          chunks.push(chunk)
        }
        await writeFile(temporary, Buffer.concat(chunks), { flag: 'wx' })
        await verifyNodeArchive(temporary, source.sha256)
        await rename(temporary, archive)
      } finally {
        await rm(temporary, { force: true })
      }
    } finally {
      await dispatcher.close()
    }
  }
  const identity = {
    stagingVersion,
    version: nodeRuntime.version,
    platform,
    arch,
    sha256: source.sha256,
    includeNpm
  }
  const executable = platform === 'win32' ? 'node.exe' : 'node'
  if (reuse && (await reusableRuntime(output, identity, executable, includeNpm))) return output
  await mkdir(dirname(output), { recursive: true })
  const temporary = await mkdtemp(join(resolve(dirname(output)), '.node-runtime-'))
  try {
    await extractNodeRuntime(archive, temporary, platform, arch)
    if (includeNpm) await bundleNpm(resolve(temporary))
    else {
      await rm(join(temporary, npmDirectory), { recursive: true })
      for (const launcher of launchers(platform))
        await rm(join(temporary, launcher), { force: true })
    }
    const files = {}
    for (const name of await runtimeFiles(temporary, executable, includeNpm))
      files[name] = await fileDigest(join(temporary, name))
    await writeFile(
      join(temporary, 'version.json'),
      JSON.stringify({
        ...identity,
        files
      }) + '\n'
    )
    await rm(output, { recursive: true, force: true })
    await rename(temporary, output)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
  return output
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [platform = process.platform, arch = process.arch] = process.argv
    .slice(2)
    .filter((arg) => arg !== '--reuse')
  console.log(await stageNodeRuntime({ platform, arch, reuse: process.argv.includes('--reuse') }))
}
