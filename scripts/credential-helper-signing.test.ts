import { Buffer } from 'node:buffer'
import { createRequire } from 'node:module'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import * as nodePath from 'node:path'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import { load } from 'js-yaml'

const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = fs
const { dirname, join, posix } = nodePath
const require = createRequire(import.meta.url)
const builderRequire = createRequire(require.resolve('electron-builder/package.json'))
const appBuilderRequire = createRequire(builderRequire.resolve('app-builder-lib/package.json'))

function loadHook(file: string): (context: unknown) => Promise<void> {
  const exports: { default?: (context: unknown) => Promise<void> } = {}
  runInNewContext(readFileSync(file, 'utf8'), {
    exports,
    Buffer,
    __dirname: dirname(file),
    console,
    require: (id: string) =>
      id === './verify-native-components.cjs'
        ? async () => new Set()
        : id === '../scripts/verify-dictation-payload.cjs'
          ? require(join(process.cwd(), 'scripts/verify-dictation-payload.cjs'))
          : id === './stage-windows-extractor.cjs'
            ? async () => undefined
            : require(id)
  })
  return exports.default!
}

it('edits the Windows launcher before signing and signs each bundled PE only once', async () => {
  const { NtExecutable } = appBuilderRequire('resedit')
  const { editWindowsResources } = builderRequire('app-builder-lib/out/util/resEdit')
  const config = load(readFileSync('electron-builder.yml', 'utf8')) as {
    afterPack: string
    afterSign?: string
  }
  const directory = mkdtempSync(join(tmpdir(), 'open-science-signing-order-'))
  const calls: string[] = []
  const addPe = (relative: string): string => {
    const file = join(directory, relative)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, Buffer.from(NtExecutable.createEmpty().generate()))
    return file
  }
  // Stand in for Authenticode's certificate table, so the real resource editor rejects an
  // early signature exactly as it does in release packaging. No cloud credentials are needed.
  const markSigned = (file: string): void => {
    const data = readFileSync(file)
    const optional = data.readUInt32LE(0x3c) + 24
    const certificate = optional + (data.readUInt16LE(optional) === 0x20b ? 112 : 96) + 4 * 8
    data.writeUInt32LE(data.length, certificate)
    data.writeUInt32LE(8, certificate + 4)
    writeFileSync(file, Buffer.concat([data, Buffer.alloc(8)]))
  }
  const main = addPe('open-science.exe')
  const helper = addPe('resources/app.asar.unpacked/node_modules/helper/helper.exe')
  const dll = addPe('dxcompiler.dll')
  const addon = addPe('resources/app.asar.unpacked/node_modules/addon/addon.node')
  const extra = addPe('resources/backend/resources/micromamba.exe')
  const vendor = addPe('vendor.dll')
  markSigned(vendor)
  const vendorBytes = readFileSync(vendor)
  const signIf = async (file: string): Promise<boolean> => {
    calls.push(file)
    markSigned(file)
    return true
  }
  const context = {
    electronPlatformName: 'win32',
    appOutDir: directory,
    packager: {
      appInfo: { productFilename: 'open-science' },
      platformSpecificBuildOptions: { azureSignOptions: {} },
      signIf
    }
  }
  try {
    await loadHook(join(process.cwd(), config.afterPack))(context)
    // electron-builder edits the main EXE, signs it and unpacked helpers, then calls afterSign.
    await editWindowsResources({
      file: main,
      versionStrings: { ProductName: 'Open Science' },
      fileVersion: '1.2.3',
      productVersion: '1.2.3'
    })
    await signIf(main)
    await signIf(helper)
    if (config.afterSign) await loadHook(join(process.cwd(), config.afterSign))(context)
    expect(calls.sort()).toEqual([main, helper, dll, addon, extra].sort())
    expect(readFileSync(vendor)).toEqual(vendorBytes)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it('preserves pinned credential signatures while signing other resources and the outer macOS application', async () => {
  const app = '/fixture/Open-Science.app'
  const calls: string[][] = []
  const exports: { default?: (context: unknown) => Promise<void> } = {}
  runInNewContext(readFileSync('build/adhoc-sign.cjs', 'utf8'), {
    exports,
    Buffer,
    __dirname: '/fixture/build',
    process: { env: {} },
    console: { log: vi.fn() },
    require: (id: string) => {
      if (id === '../scripts/verify-dictation-payload.cjs') return async () => undefined
      if (id === './verify-native-components.cjs') return async () => new Set()
      if (id === './stage-windows-extractor.cjs') return async () => undefined
      if (id === 'builder-util') return { Arch: { 1: 'x64' } }
      if (id === 'node:path') return posix
      if (id === 'node:fs')
        return {
          existsSync: () => true,
          readdirSync: (directory: string) =>
            directory.endsWith('/node-runtime')
              ? [{ name: 'node', isDirectory: () => false, isFile: () => true }]
              : directory.endsWith('/backend')
                ? [
                    { name: 'native.node', isDirectory: () => false, isFile: () => true },
                    { name: 'resources', isDirectory: () => true, isFile: () => false }
                  ]
                : directory.endsWith('/backend/resources')
                  ? [{ name: 'micromamba', isDirectory: () => false, isFile: () => true }]
                  : [],
          openSync: (file: string) => file,
          readSync: (_fd: string, buffer: Buffer) => Buffer.from('cffaedfe', 'hex').copy(buffer),
          closeSync: vi.fn()
        }
      if (id === 'node:buffer') return { Buffer }
      if (id === 'node:child_process')
        return { execFileSync: (_command: string, args: string[]) => calls.push(args) }
      throw new Error(`Unexpected module ${id}`)
    }
  })
  await exports.default!({
    electronPlatformName: 'darwin',
    appOutDir: '/fixture',
    packager: { appInfo: { productFilename: 'Open-Science' } }
  })
  const packageDirectory = posix.join(
    app,
    'Contents/Resources/app.asar.unpacked/node_modules/@aipoch/credential-identity-probe-native/build/Release'
  )
  for (const executable of [
    'credential_identity_probe',
    'credential_key_validator',
    'credential_secret'
  ]) {
    const position = calls.findIndex(
      (args) => args.at(-1) === posix.join(packageDirectory, executable)
    )
    expect(position, executable).toBe(-1)
  }
  for (const relative of [
    'node-runtime/node',
    'backend/native.node',
    'backend/resources/micromamba'
  ]) {
    const position = calls.findIndex(
      (args) => args.at(-1) === posix.join(app, 'Contents/Resources', relative)
    )
    expect(position, relative).toBeGreaterThanOrEqual(0)
    expect(position).toBeLessThan(calls.findIndex((args) => args.at(-1) === app))
  }
  expect(calls.filter((args) => args.at(-1)?.endsWith('/micromamba'))).toHaveLength(1)
})

it('signs every unsigned bundled Windows PE while preserving vendor signatures', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'open-science-pe-signing-'))
  function addPe(relative: string, signed: boolean): string {
    const file = join(directory, relative)
    mkdirSync(dirname(file), { recursive: true })
    const data = Buffer.alloc(512)
    data.write('MZ', 0)
    data.writeUInt32LE(0x80, 0x3c)
    data.write('PE\0\0', 0x80)
    data.writeUInt16LE(0x20b, 0x80 + 24)
    if (signed) {
      const certificate = 0x80 + 24 + 112 + 4 * 8
      data.writeUInt32LE(0x200, certificate)
      data.writeUInt32LE(16, certificate + 4)
    }
    writeFileSync(file, data)
    return file
  }
  const unsignedDll = addPe('dxcompiler.dll', false)
  const unsignedNode = addPe('resources/node_modules/native-addon.node', false)
  const unsignedExe = addPe('resources/backend/resources/micromamba.exe', false)
  addPe('d3dcompiler_47.dll', true)
  addPe('open-science.exe', true)
  writeFileSync(join(directory, 'not-a-pe.dll'), 'not a PE')
  const calls: string[] = []
  const exports: { default?: (context: unknown) => Promise<void> } = {}
  runInNewContext(readFileSync('build/sign-windows.cjs', 'utf8'), {
    exports,
    console: { log: vi.fn() },
    require: (id: string) => {
      if (id === './verify-native-components.cjs') return async () => new Set()
      if (id === './stage-windows-extractor.cjs') return async () => undefined
      if (id === 'builder-util') return { Arch: { 1: 'x64' } }
      if (id === 'node:path') return nodePath
      if (id === 'node:fs') return fs
      if (id === 'node:buffer') return { Buffer }
      if (id === 'node:child_process') return { execFileSync: vi.fn() }
      throw new Error(`Unexpected module ${id}`)
    }
  })
  const options: { azureSignOptions?: object } = { azureSignOptions: {} }
  const packager = {
    platformSpecificBuildOptions: options,
    signIf: vi.fn(async (file: string) => calls.push(file))
  }
  try {
    await exports.default!({ electronPlatformName: 'win32', appOutDir: directory, packager })
    expect(calls.sort()).toEqual([unsignedDll, unsignedNode, unsignedExe].sort())

    delete options.azureSignOptions
    await exports.default!({ electronPlatformName: 'win32', appOutDir: directory, packager })
    expect(calls).toHaveLength(3)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
