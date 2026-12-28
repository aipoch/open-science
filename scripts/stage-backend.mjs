/* eslint-disable @typescript-eslint/explicit-function-return-type */
import {
  backendDependencyIncludes,
  createDesktopDependencyFilter,
  desktopBackendDependencies,
  desktopBackendPeerDependencies,
  desktopBundledDependencies,
  desktopExternalClosure,
  generatedPrismaIncludes,
  inlineDesktopDependencyMaps,
  isBackendRuntimeDependency,
  isElectronPackage,
  missingOptionalDependencies,
  prismaEngineFilenames,
  usesPackedDesktopPdfJs
} from './backend-dependencies.mjs'
import { prepareBackendStage } from './build-notebook-host.mjs'
import { cp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve, relative, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { packDesktopPdfJs } from './desktop-pdfjs.mjs'
import { shareDesktopPdfLibPako, stageDesktopPdfLib } from './desktop-pdf-lib.mjs'
import { bundleDesktopFilmCompiler } from './desktop-film-compiler.mjs'
import { packWebAssets } from './pack-web-assets.mjs'
import { syncFileEvidenceCodec } from './sync-file-evidence-codec.mjs'
import {
  assertPrivateDependencyChain,
  stageDesktopDependencyChain
} from './desktop-dependency-chains.mjs'

const root = resolve(import.meta.dirname, '..')
const { values } = parseArgs({ options: { desktop: { type: 'boolean', default: false } } })
const stage = join(root, values.desktop ? 'out/desktop-backend' : 'out/standalone')
const backend = join(root, values.desktop ? 'out/desktop-backend-build' : 'out/backend')
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const cliManifest = JSON.parse(
  await readFile(join(root, 'packages/open-science/package.json'), 'utf8')
)
const forbidden = isElectronPackage
const metadata = JSON.parse(await readFile(join(backend, 'dependencies.json'), 'utf8'))
// External agent runtimes belong to the user's managed installation. Check both compiled
// inputs and copied packages, including nested dependencies and platform-specific binaries.
const optionalAgentPackages = new Set([
  '@agentclientprotocol/claude-agent-acp',
  '@agentclientprotocol/codex-acp',
  '@anthropic-ai/claude-code',
  '@anthropic-ai/claude-agent-sdk',
  '@openai/codex',
  'opencode-ai',
  '@tencent-ai/codebuddy-code',
  '@openma/pi-acp',
  '@earendil-works/pi-coding-agent'
])
function assertBaseBackendPackage(name) {
  if (
    optionalAgentPackages.has(name) ||
    /^@anthropic-ai\/claude-(?:agent-sdk|code)-/.test(name) ||
    /^(?:opencode-|@openai\/codex-)(?:darwin|linux|win32|windows)-/.test(name)
  )
    throw new Error('Optional agent runtime leaked into the backend: ' + name)
}
for (const meta of metadata)
  for (const file of Object.keys(meta.inputs))
    for (const [, name] of file
      .replaceAll('\\', '/')
      .matchAll(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)/g))
      assertBaseBackendPackage(name)

const bundledDependencies = desktopBundledDependencies(metadata, undefined, root)
const dependencyRoots = values.desktop
  ? desktopBackendDependencies(
      manifest.dependencies,
      metadata,
      new Set([...desktopExternalClosure(root), ...missingOptionalDependencies(root, metadata)]),
      root
    )
  : Object.keys(manifest.dependencies)
await prepareBackendStage({ stage, removeStage: rm })
await mkdir(stage, { recursive: true })
await cp(backend, join(stage, 'out/backend'), {
  recursive: true,
  // Dependency analysis is consumed above; it is not a runtime or diagnostic source map.
  filter: (path) => !values.desktop || path !== join(backend, 'dependencies.json')
})
// Pi dependencies are downloaded only after an explicit runtime install.
await cp(join(root, 'out/pi-bootstrap'), join(stage, 'out/pi-bootstrap'), { recursive: true })
if (values.desktop) await packWebAssets(join(root, 'out/web'), join(stage, 'out/web'))
else await cp(join(root, 'out/web'), join(stage, 'out/web'), { recursive: true })
await cp(join(root, 'resources'), join(stage, 'resources'), {
  recursive: true,
  filter: (path) =>
    !relative(join(root, 'resources'), path)
      .split(sep)
      .some((part) => ['bin', 'node_modules'].includes(part))
})
await syncFileEvidenceCodec({
  root,
  target: join(stage, 'resources/notebook/file_evidence_codec.mjs')
})
const platformDirectory = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform]
const micromamba = process.platform === 'win32' ? 'micromamba.exe' : 'micromamba'
await cp(
  join(root, 'resources/bin', platformDirectory, process.arch, micromamba),
  join(stage, 'resources', micromamba)
)
if (process.platform === 'win32')
  await cp(
    join(root, 'resources/bin/win', process.arch, 'micromamba-compat.exe'),
    join(stage, 'resources/micromamba-compat.exe')
  )
// The bundled sandbox code resolves its native helpers from the backend's own resource root.
if (process.platform === 'win32') {
  await cp(
    join(root, 'packages/notebook-network-sandbox/vendor/windows', process.arch),
    join(stage, 'resources/notebook-network-sandbox/windows', process.arch),
    { recursive: true }
  )
  await cp(
    join(root, 'packages/notebook-network-sandbox/vendor/wsl2/manifest.json'),
    join(stage, 'resources/notebook-network-sandbox/wsl2/manifest.json'),
    { recursive: true }
  )
}
for (const file of await readdir(join(root, 'packages/open-science'))) {
  if (/\.(?:mjs|cjs|d\.ts|d\.mts|d\.cts)$/.test(file) && !file.includes('.test.'))
    await cp(join(root, 'packages/open-science', file), join(stage, file))
}
await cp(join(root, 'LICENSE'), join(stage, 'LICENSE'))
await cp(join(root, 'packages/open-science/README.md'), join(stage, 'README.md'))
await cp(join(root, 'packages/open-science/CLI.md'), join(stage, 'CLI.md'))

const installed = new Map()
const packageEdges = new Map()
const privateDependencies = new Set()
async function packageDirectory(name, from) {
  let directory = from
  while (true) {
    const candidate = join(directory, 'node_modules', name)
    try {
      await stat(join(candidate, 'package.json'))
      return await realpath(candidate)
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    }
    const parent = dirname(directory)
    if (parent === directory) throw new Error(`Missing backend dependency: ${name}`)
    directory = parent
  }
}
async function copyDependency(name, from, destinationParent = stage) {
  assertBaseBackendPackage(name)
  assertPrivateDependencyChain(name, privateDependencies)
  if (forbidden(name)) throw new Error(`Standalone dependency closure includes ${name}`)
  if (bundledDependencies.has(name))
    throw new Error(
      `External dependency at ${from} requires bundled ${name}; keep it external instead.`
    )
  const source = await packageDirectory(name, from)
  const pkg = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
  let destination = join(destinationParent, 'node_modules', name)
  const atRoot = installed.get(join(stage, 'node_modules', name))
  if (!atRoot || atRoot === pkg.version) destination = join(stage, 'node_modules', name)
  if (values.desktop) {
    if (!packageEdges.has(destinationParent)) packageEdges.set(destinationParent, new Map())
    packageEdges.get(destinationParent).set(name, destination)
  }
  if (installed.get(destination) === pkg.version) return
  installed.set(destination, pkg.version)
  const desktopIncludes = values.desktop ? createDesktopDependencyFilter(pkg) : undefined
  const chain = values.desktop
    ? await stageDesktopDependencyChain(pkg, source, destination)
    : undefined
  if (chain) {
    for (const dependency of chain) privateDependencies.add(dependency)
    for (const path of installed.keys())
      assertPrivateDependencyChain(
        path.split(`${sep}node_modules${sep}`).at(-1).split(sep).join('/'),
        privateDependencies
      )
  }
  if (!chain && !(values.desktop && (await stageDesktopPdfLib(pkg, source, destination))))
    await cp(source, destination, {
      recursive: true,
      dereference: true,
      filter: async (path) => {
        const file = relative(source, path)
        return (
          backendDependencyIncludes(pkg, file) &&
          (!desktopIncludes || desktopIncludes(file, (await stat(path)).isDirectory()))
        )
      }
    })
  if (values.desktop) {
    if (usesPackedDesktopPdfJs(pkg)) await packDesktopPdfJs(source, destination)
    await inlineDesktopDependencyMaps(pkg, destination)
  }
  // These are prebuilt target artifacts. npm must not reinterpret them as a source installation.
  if (name.startsWith('@aipoch/') || name === '@prisma/client') {
    delete pkg.scripts
    pkg.gypfile = false
    await writeFile(join(destination, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
  }
  for (const dependency of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
    if (chain?.has(dependency)) continue
    if (!isBackendRuntimeDependency(dependency, name)) continue
    try {
      await copyDependency(dependency, source, destination)
    } catch (error) {
      if (
        !(dependency in (pkg.optionalDependencies ?? {})) ||
        !error.message.startsWith('Missing backend dependency:')
      )
        throw error
    }
  }
  const peerDependencies = values.desktop
    ? desktopBackendPeerDependencies(pkg)
    : Object.keys(pkg.peerDependencies ?? {})
  for (const dependency of peerDependencies) {
    if (!isBackendRuntimeDependency(dependency, name)) continue
    try {
      await copyDependency(dependency, source, destination)
    } catch (error) {
      if (
        !pkg.peerDependenciesMeta?.[dependency]?.optional ||
        !error.message.startsWith('Missing backend dependency:')
      )
        throw error
    }
  }
}
const dependencies = {}
for (const name of dependencyRoots) {
  if (forbidden(name) || name === '@aipoch/notebook-network-sandbox') continue
  await copyDependency(name, root)
  dependencies[name] = installed.get(join(stage, 'node_modules', name))
}
// This HTTP implementation is a direct standalone dependency, independent of incidental hoisting.
// The desktop backend may compile it into the bundle instead; then it has no installed copy.
if (!bundledDependencies.has('undici')) {
  await copyDependency('undici', root)
  dependencies.undici = installed.get(join(stage, 'node_modules/undici'))
}
if (values.desktop) await bundleDesktopFilmCompiler(stage, packageEdges)
// Fail if a new peer edge reintroduces development tooling into a shipped dependency closure.
for (const name of ['prisma', '@prisma/engines', 'typescript']) {
  if ([...installed.keys()].some((path) => path.endsWith(join('node_modules', name))))
    throw new Error(`Build-time dependency leaked into the backend: ${name}`)
}
// npm pack excludes generated hidden .prisma directories even when @prisma/client is bundled.
// Ship the generated client as an explicit resource and keep the public package facade intact.
const prismaEngines = prismaEngineFilenames()
const generatedPrisma = await readFile(join(root, 'node_modules/.prisma/client/index.js'), 'utf8')
if (
  !generatedPrisma.includes("require('@prisma/client/runtime/library.js')") ||
  !/"engineType"\s*:\s*"library"/.test(generatedPrisma)
)
  throw new Error('Prisma runtime pruning requires a generated native library client.')
const clientSource = join(root, 'node_modules/.prisma/client')
const clientDestination = join(stage, 'resources/prisma-client')
const sourceEngine = !values.desktop && process.env.PRISMA_QUERY_ENGINE_LIBRARY
if (sourceEngine) {
  const require = createRequire(import.meta.url)
  const { enginesVersion } = require('@prisma/engines-version')
  if (require(resolve(sourceEngine)).version().commit !== enginesVersion)
    throw new Error('Standalone Prisma query engine does not match the generated client version.')
}
await cp(clientSource, clientDestination, {
  recursive: true,
  dereference: true,
  filter: (path) => {
    const file = relative(clientSource, path)
    if (sourceEngine && prismaEngines.includes(file)) return false
    return generatedPrismaIncludes(file, { desktop: values.desktop })
  }
})
for (const engine of prismaEngines) {
  const output = join(clientDestination, engine)
  if (sourceEngine) await cp(resolve(sourceEngine), output)
  else await stat(output)
}
for (const entry of ['index.js', 'default.js']) {
  await writeFile(
    join(stage, 'node_modules/@prisma/client', entry),
    "module.exports = require('../../../resources/prisma-client/index.js')\n"
  )
}
// Compiler intermediates are unsigned Mach-O objects: if one reaches the staged tree, packaged
// signature verification (scripts/verify-runtime-signatures.mjs) fails on the Release cli-artifacts
// legs. Fail here at staging time instead, where the log is easy to read.
const assertNoBuildIntermediates = async (directory) => {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'obj.target') {
        throw new Error(`Staged backend dependency contains build intermediates: ${path}`)
      }
      await assertNoBuildIntermediates(path)
    } else if (entry.name.endsWith('.o')) {
      throw new Error(`Staged backend dependency contains a compiler intermediate: ${path}`)
    }
  }
}
await assertNoBuildIntermediates(join(stage, 'node_modules'))
const nativeRequire = createRequire(join(stage, 'package.json'))
for (const name of ['@aipoch/process-tree-native', '@aipoch/safe-file-publisher-native'])
  nativeRequire(name)
for (const path of Object.values(nativeRequire('@aipoch/credential-identity-probe-native')))
  await stat(path)
await writeFile(
  join(stage, 'package.json'),
  JSON.stringify(
    {
      ...cliManifest,
      version: manifest.version,
      description: 'Open-Science standalone Node backend, CLI and SDK',
      files: [...cliManifest.files, '*.d.mts', '*.d.cts', 'out', 'resources'],
      os: [process.platform],
      cpu: [process.arch],
      engines: { node: '>=22.13.0' },
      dependencies,
      bundledDependencies: Object.keys(dependencies)
    },
    null,
    2
  ) + '\n'
)
if (values.desktop) {
  const { compactDesktopPackageModules } = await import('./desktop-package-modules.mjs')
  await compactDesktopPackageModules(stage, installed)
  await shareDesktopPdfLibPako(stage, installed)
}
console.log(
  `Staged ${process.platform}/${process.arch} ${values.desktop ? 'desktop' : 'standalone'} artifact at ${stage}; ${installed.size} dependency placements, no Electron.`
)
