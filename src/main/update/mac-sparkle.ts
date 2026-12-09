import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { lstatSync, readFileSync, type BigIntStats } from 'node:fs'
import { createRequire } from 'node:module'
import { installationFs } from './installation-filesystem'
import { isNewer } from '../../shared/update'
import { replaceInstallationIfIdle } from './installation-protection'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { APP } from '../../shared/app-config'

const { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } =
  installationFs.promises
const run = promisify(execFile)
const signature = z.string().regex(/^[A-Za-z0-9+/]{86}==$/)
const stable = z.string().regex(/^\d+\.\d+\.\d+$/)
const build = z.string().regex(/^\d+(?:\.\d+){0,3}$/)
const patchSchema = z.object({
  from: stable,
  sourceBuild: build,
  targetBuild: build,
  size: z
    .number()
    .int()
    .positive()
    .max(64 * 1024 ** 2),
  signature,
  zipSignature: signature,
  sha512: signature,
  pairSignature: signature
})
const fileSchema = z.object({
  url: z.string(),
  size: z.number().int().positive().safe(),
  sha512: signature,
  sparkleDelta: patchSchema
})
type Offer = z.infer<typeof fileSchema> & { version: string }
type Exchange = (prepared: string, installed: string) => void
type SwapOptions = {
  allowedProcessIds: () => number[]
  exchange: Exchange
}
async function verifyApp(
  path: string,
  offer: Offer,
  arch: string,
  signal?: AbortSignal
): Promise<void> {
  const field = async (key: string): Promise<string> =>
    (
      await run(
        '/usr/bin/plutil',
        ['-extract', key, 'raw', '-o', '-', join(path, 'Contents/Info.plist')],
        { signal }
      )
    ).stdout.trim()
  if (
    !(await lstat(path)).isDirectory() ||
    (await field('CFBundleShortVersionString')) !== offer.version ||
    (await field('CFBundleVersion')) !== offer.sparkleDelta.targetBuild
  )
    throw new Error('Unexpected prepared application')
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', path], { signal })
  await run(
    '/usr/bin/codesign',
    [
      '--verify',
      '--architecture',
      arch === 'x64' ? 'x86_64' : arch,
      '-R=anchor apple generic and identifier "com.aipoch.open-science" and certificate leaf[subject.OU] = "87G9WFU9H3"',
      path
    ],
    { signal }
  )
}

export class MacSparkleUpdate {
  private offer?: Offer
  private staged?: Offer
  private installedIdentity
  private readonly key
  constructor(
    publicKey: string,
    private readonly directory: string,
    private readonly arch: string,
    private readonly sourceBundle: string,
    private readonly swap: SwapOptions,
    private readonly request: typeof fetch = fetch,
    private readonly applyDelta = async (
      app: string,
      input: string,
      signal: AbortSignal
    ): Promise<void> => {
      await run(
        join(sourceBundle, 'Contents/MacOS/BinaryDelta'),
        ['apply', sourceBundle, app, input],
        { signal }
      )
    },
    private readonly verifyBundle = verifyApp
  ) {
    this.installedIdentity = lstatSync(sourceBundle, { bigint: true })
    this.key = createPublicKey({
      format: 'jwk',
      key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKey, 'base64').toString('base64url') }
    })
  }

  canRelaunch(): boolean {
    try {
      const target = lstatSync(this.sourceBundle, { bigint: true })
      return target.dev === this.installedIdentity.dev && target.ino === this.installedIdentity.ino
    } catch {
      return false
    }
  }

  select(current: string, version: string | undefined, files: unknown[]): void {
    this.offer = undefined
    if (!stable.safeParse(version).success || !version) return
    const url = `releases/${version}/aipoch-open-science-${version}-mac-${this.arch}.zip`
    for (const entry of files) {
      const result = fileSchema.safeParse(entry)
      if (!result.success) continue
      const file = result.data
      const p = file.sparkleDelta
      if (file.url !== url || p.from !== current || p.size >= file.size) continue
      const pair = JSON.stringify([
        current,
        version,
        this.arch,
        p.sourceBuild,
        p.targetBuild,
        file.sha512,
        p.sha512
      ])
      if (verify(null, Buffer.from(pair), this.key, Buffer.from(p.pairSignature, 'base64')))
        this.offer = { ...file, version }
    }
  }

  get artifact(): { patchSize: number; zipSize: number; zipSha512: string } | undefined {
    if (!this.offer) return undefined
    return {
      patchSize: this.offer.sparkleDelta.size,
      zipSize: this.offer.size,
      zipSha512: this.offer.sha512
    }
  }

  isReady(version?: string): boolean {
    return (
      !!this.staged &&
      this.staged.version === version &&
      this.offer?.sha512 === this.staged.sha512 &&
      this.offer?.sparkleDelta.sha512 === this.staged.sparkleDelta.sha512
    )
  }

  private verified(bytes: Buffer, offer: Offer): boolean {
    const p = offer.sparkleDelta
    return (
      bytes.length === p.size &&
      createHash('sha512').update(bytes).digest('base64') === p.sha512 &&
      verify(null, bytes, this.key, Buffer.from(p.signature, 'base64'))
    )
  }

  private async cached(offer: Offer): Promise<Buffer | undefined> {
    const path = join(this.directory, 'update.delta')
    if ((await stat(path).catch(() => undefined))?.size !== offer.sparkleDelta.size) return
    const bytes = await readFile(path)
    return this.verified(bytes, offer) ? bytes : undefined
  }

  private appDirectory(offer: Offer): string {
    return join(
      this.directory,
      'app-' +
        offer.version +
        '-' +
        Buffer.from(offer.sparkleDelta.sha512, 'base64').toString('hex')
    )
  }

  async cleanCache(current: string): Promise<void> {
    // Only remove our own incomplete writes and artifacts superseded by the running version.
    for (const name of await readdir(this.directory).catch(() => [])) {
      const target = /^app-(\d+\.\d+\.\d+)-[a-f0-9]{128}$/.exec(name)?.[1]
      const owner = /^\.preparing-(\d+)-[A-Za-z0-9]{6}$/.exec(name)?.[1]
      if (owner) {
        try {
          process.kill(Number(owner), 0)
          continue
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue
        }
      } else if (!target || isNewer(target, current)) continue
      await rm(join(this.directory, name), { recursive: true, force: true })
    }
  }

  async prepare(
    version: string | undefined,
    signal: AbortSignal,
    progress?: (bytes: number) => void
  ): Promise<string | false> {
    this.staged = undefined
    const offer = this.offer
    if (!offer || offer.version !== version) return false
    const patch = offer.sparkleDelta
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    // Interrupted writes are never used as update inputs. Leave other live downloads alone.
    for (const name of await readdir(this.directory)) {
      if (!/^[a-f0-9-]{36}\.partial$/.test(name)) continue
      const path = join(this.directory, name)
      const file = await stat(path).catch(() => undefined)
      if (file && Date.now() - file.mtimeMs > 86_400_000) await rm(path, { force: true })
    }
    if ((await readFile(join(this.directory, 'rejected'), 'utf8').catch(() => '')) === patch.sha512)
      return false
    signal.throwIfAborted()
    const directory = this.appDirectory(offer)
    const appPath = join(directory, 'Open-Science.app')
    const checkCurrent = (): void => {
      signal.throwIfAborted()
      if (this.offer !== offer) throw new Error('The update has changed')
    }
    try {
      await this.verifyBundle(appPath, offer, this.arch, signal)
      checkCurrent()
      this.staged = offer
      return appPath
    } catch (error) {
      checkCurrent()
      // A published bundle might have been removed in Finder. Never trust a partial rebuild.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    let verifiedBytes = await this.cached(offer)
    if (!verifiedBytes) {
      const url = new URL(offer.url + '.from-' + patch.from + '.delta', APP.update.manifestUrl)
      const response = await this.request(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
        redirect: 'error'
      })
      if (!response.ok || !response.body) throw new Error('Sparkle patch HTTP ' + response.status)
      const reader = response.body.getReader()
      const bytes = Buffer.alloc(patch.size)
      let lastProgress = 0
      let offset = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (offset + value.length > bytes.length) throw new Error('Oversized Sparkle patch')
          bytes.set(value, offset)
          offset += value.length
          if (performance.now() - lastProgress >= 200) {
            progress?.(offset)
            lastProgress = performance.now()
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined)
      }
      if (offset !== bytes.length || !this.verified(bytes, offer))
        throw new Error('Invalid Sparkle patch')
      verifiedBytes = bytes
      const tmp = join(this.directory, randomUUID() + '.partial')
      try {
        await writeFile(tmp, bytes, { mode: 0o600, flag: 'wx', signal })
        await rename(tmp, join(this.directory, 'update.delta'))
      } finally {
        await rm(tmp, { force: true })
      }
    }
    checkCurrent()
    const temp = await mkdtemp(join(this.directory, '.preparing-' + process.pid + '-'))
    try {
      const app = join(temp, 'Open-Science.app')
      const input = join(temp, 'update.delta')
      await writeFile(input, verifiedBytes, { mode: 0o600, flag: 'wx' })
      await this.applyDelta(app, input, signal)
      await this.verifyBundle(app, offer, this.arch, signal)
      await rm(input)
      checkCurrent()
      await mkdir(directory, { mode: 0o700, recursive: true })
      try {
        await rename(app, appPath)
      } catch (err) {
        if (!['EEXIST', 'ENOTEMPTY'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err
        await this.verifyBundle(appPath, offer, this.arch, signal)
      }
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
    checkCurrent()
    this.staged = offer
    return appPath
  }

  async install(
    version: string,
    stillAdmitted: () => boolean = () => true,
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted()
    const offer = this.staged
    if (!offer || !this.isReady(version)) throw new Error('Sparkle update was superseded')
    const prepared = join(this.appDirectory(offer), 'Open-Science.app')
    let exchanged = false
    let source = prepared
    let copied: string | undefined
    const installed = this.installedIdentity
    try {
      if ((await lstat(prepared, { bigint: true })).dev !== installed.dev) {
        copied = await mkdtemp(join(dirname(this.sourceBundle), '.open-science-install-'))
        source = join(copied, 'Open-Science.app')
        await run('/usr/bin/ditto', [prepared, source], { signal })
      }
      let verifiedIdentity: BigIntStats | undefined
      await replaceInstallationIfIdle(
        {
          installationRoot: this.sourceBundle,
          allowedProcessIds: this.swap.allowedProcessIds
        },
        {
          verify: async () => {
            verifiedIdentity = await lstat(source, { bigint: true })
            await this.verifyBundle(source, offer, this.arch, signal)
          },
          commit: () => {
            const current = lstatSync(this.sourceBundle, { bigint: true })
            const candidate = lstatSync(source, { bigint: true })
            if (
              !verifiedIdentity ||
              !this.isReady(version) ||
              !stillAdmitted() ||
              !current.isDirectory() ||
              current.dev !== installed.dev ||
              current.ino !== installed.ino ||
              // First launch can change bundle metadata (ctime) without replacing its contents.
              current.mtimeNs !== installed.mtimeNs ||
              !candidate.isDirectory() ||
              candidate.dev !== verifiedIdentity.dev ||
              candidate.ino !== verifiedIdentity.ino ||
              candidate.ctimeNs !== verifiedIdentity.ctimeNs
            )
              throw new Error('Prepared installation changed before replacement')
            this.swap.exchange(source, this.sourceBundle)
            this.installedIdentity = verifiedIdentity
            exchanged = true
          }
        },
        signal
      )
      if (!exchanged) throw new Error('The prepared installation was not replaced.')
      this.staged = undefined
    } finally {
      if (copied) await rm(copied, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

export function loadMacSparkle(
  resources: string,
  cache: string,
  allowedProcessIds: () => number[],
  request: typeof fetch = fetch,
  currentVersion?: string
): MacSparkleUpdate | undefined {
  try {
    const key = readFileSync(join(resources, 'mac-sparkle.pub'), 'utf8').trim()
    const updater = new MacSparkleUpdate(
      key,
      join(
        cache,
        'com.aipoch.open-science.sparkle',
        createHash('sha256').update(resources).digest('hex')
      ),
      process.arch,
      resolve(resources, '../..'),
      {
        allowedProcessIds,
        exchange: (prepared, installed) => {
          const driver = createRequire(process.execPath)(join(resources, 'mac-sparkle.node')) as {
            exchange: Exchange
          }
          driver.exchange(prepared, installed)
        }
      },
      request
    )
    if (currentVersion) void updater.cleanCache(currentVersion).catch(() => undefined)
    return updater
  } catch {
    return undefined
  }
}
