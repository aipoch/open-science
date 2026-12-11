import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { basename, dirname, join } from 'node:path'
import { installationFs } from './installation-filesystem'
import { createOwnedUpdateDirectory, sweepOwnedUpdateDirectories } from './update-temporary'
import { resolveWindowsPowerShellExecutable } from '../windows-powershell'
import { isNewer, type UpdateStatus } from '../../shared/update'
import { createLogger } from '@aipoch/diagnostics/node'
import { load } from 'js-yaml'

const { existsSync, promises: fs } = installationFs
const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
const exec = promisify(execFile)
const preparedName = 'open-science-prepared'
const log = createLogger('windows-prepared-update')
type Prepared = { version: string; sha512: string; executable: string; fileName: string }

// Keep published payloads outside the SDK's replaceable pending/ tree. A short cache key
// leaves room for nested Windows paths; the receipt still verifies the full SHA-512.
export function preparedWindowsUpdateId(executable: string, sha512: string): string {
  return createHash('sha256')
    .update(executable.toLowerCase())
    .update('\0')
    .update(sha512)
    .digest('hex')
    .slice(0, 32)
}

function preparedRoot(pending: string): string {
  return join(dirname(pending), preparedName)
}

function sameExecutable(recorded: unknown, executable: string): boolean {
  if (recorded === executable) return true
  if (typeof recorded !== 'string' || !recorded) return false
  // Shell links can use a short path or different casing for the same installed executable.
  try {
    return recorded === installationFs.realpathSync.native(executable)
  } catch {
    return false
  }
}

async function pendingDirectory(): Promise<string | undefined> {
  if (!process.env.LOCALAPPDATA) return
  const config = load(await fs.readFile(join(process.resourcesPath, 'app-update.yml'), 'utf8')) as {
    updaterCacheDirName?: string
  }
  if (config?.updaterCacheDirName && /^[\w-]+$/.test(config.updaterCacheDirName))
    return join(process.env.LOCALAPPDATA, config.updaterCacheDirName, 'pending')
  return undefined
}

// Keep a deny-write/delete handle from verification through the installer launch. In particular,
// an offline startup may consume a file cached by a different desktop process.
const verify = String.raw`
$ErrorActionPreference = 'Stop'
$file = $env:OPEN_SCIENCE_UPDATE_FILE
$lock = [IO.File]::Open($file, 'Open', 'Read', 'Read')
$info = [Diagnostics.FileVersionInfo]::GetVersionInfo($file)
if ($info.PrivateBuild -notmatch '^Open-Science stage-v1 ([1-9][0-9]*)$') { throw 'Unsupported installer' }
$unpacked = [int64]$Matches[1] * 1024
if ($info.ProductName -ne 'Open-Science' -or $info.ProductVersion -ne $env:OPEN_SCIENCE_UPDATE_VERSION) { throw 'Installer version mismatch' }
$hash = [Security.Cryptography.SHA512]::Create()
try { if ([Convert]::ToBase64String($hash.ComputeHash($lock)) -cne $env:OPEN_SCIENCE_UPDATE_SHA512) { throw 'Installer checksum changed' } } finally { $hash.Dispose() }
$env:PSModulePath = Join-Path $PSHOME 'Modules'
Import-Module Microsoft.PowerShell.Security
$source = Get-AuthenticodeSignature -LiteralPath $env:OPEN_SCIENCE_UPDATE_SOURCE
$candidate = Get-AuthenticodeSignature -LiteralPath $file
if ($source.Status -ne 'Valid' -or $candidate.Status -ne 'Valid' -or $candidate.SignerCertificate.Subject -ne $source.SignerCertificate.Subject) { throw 'Installer publisher mismatch' }
`

const extract = String.raw`
$target = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($env:OPEN_SCIENCE_UPDATE_STAGING))
$temp = [IO.DriveInfo]::new([IO.Path]::GetPathRoot([IO.Path]::GetTempPath()))
if ($target.AvailableFreeSpace -lt ($unpacked + $(if ($target.Name -eq $temp.Name) { $lock.Length } else { 0 })) -or $temp.AvailableFreeSpace -lt $lock.Length) { throw 'Insufficient staging space' }
$p = Start-Process -FilePath $file -ArgumentList '--open-science-stage' -WindowStyle Hidden -Wait -PassThru
if ($p.ExitCode -ne 0) { throw "Extraction failed ($($p.ExitCode))" }
`

function verifiedScript(body: string): string {
  return verify + '\ntry {\n' + body + '\n} finally { $lock.Dispose() }'
}

function powershellArguments(script: string): string[] {
  return [
    '-NoProfile',
    '-NonInteractive',
    '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')
  ]
}

function installerEnv(pending: string, receipt: Prepared): NodeJS.ProcessEnv {
  return {
    ...process.env,
    OPEN_SCIENCE_UPDATE_FILE: join(pending, receipt.fileName),
    OPEN_SCIENCE_UPDATE_SOURCE: process.execPath,
    OPEN_SCIENCE_UPDATE_VERSION: receipt.version,
    OPEN_SCIENCE_UPDATE_SHA512: receipt.sha512
  }
}

async function publishWindowsDesktopVersion(
  status: UpdateStatus,
  marker: 'ready.json' | 'installing.json',
  isCurrent = (): boolean => true
): Promise<boolean> {
  const { latest, localPath, artifactSha512 } = status
  if (
    !latest ||
    !stable.test(latest) ||
    !isNewer(latest, status.current) ||
    !localPath ||
    !artifactSha512
  )
    return false
  const pending = await pendingDirectory()
  if (!pending || dirname(localPath).toLowerCase() !== pending.toLowerCase()) return false
  const receipt = {
    version: latest,
    sha512: artifactSha512,
    fileName: basename(localPath),
    executable: installationFs.realpathSync.native(process.execPath)
  }
  const root = preparedRoot(pending)
  const destination = join(root, preparedWindowsUpdateId(receipt.executable, artifactSha512))
  if (!existsSync(destination)) {
    await fs.mkdir(root, { recursive: true })
    // PID-tagged so a crashed Desktop's unpublished extraction can be reclaimed later.
    const stage = await createOwnedUpdateDirectory(pending, 'prepare-', fs)
    let published = false
    try {
      if (marker === 'ready.json')
        await exec(
          resolveWindowsPowerShellExecutable(),
          powershellArguments(verifiedScript(extract)),
          {
            windowsHide: true,
            env: { ...installerEnv(pending, receipt), OPEN_SCIENCE_UPDATE_STAGING: stage }
          }
        )
      await fs.writeFile(join(stage, marker), JSON.stringify(receipt), {
        flag: 'wx',
        flush: true
      })
      if (marker === 'ready.json') {
        // Use the cold reader against the temporary receipt before making it visible.
        const prepared = await readPreparedWindowsUpdate(
          pending,
          receipt.executable,
          status.current,
          stage
        )
        if (prepared?.sha512 !== artifactSha512) return false
      }
      if (!isCurrent()) return false
      try {
        // Publish in the same turn as the cancellation check.
        installationFs.renameSync(stage, destination)
        published = true
        return true
      } catch (error) {
        if (!existsSync(destination)) throw error
      }
    } finally {
      if (!published) await fs.rm(stage, { recursive: true, force: true })
    }
  }
  // If extraction published first, consume its receipt. If the SDK handoff published first,
  // the nonempty directory already excludes a late extraction. Neither path removes the .exe.
  if (marker === 'installing.json') {
    try {
      await fs.rename(join(destination, 'ready.json'), join(destination, marker))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      // Older desktops could leave only a timed-out scan. An explicit handoff also
      // consumes that preparation, without making it eligible for automatic install.
      try {
        await fs.writeFile(join(destination, marker), JSON.stringify(receipt), {
          flag: 'wx',
          flush: true
        })
      } catch (writeError) {
        if ((writeError as NodeJS.ErrnoException).code !== 'EEXIST') throw writeError
      }
    }
    return true
  }
  // The SDK may download the same bytes again after the user removed its cached file.
  // Keep an existing claim manual-only while allowing that download to become usable.
  const claimed = await readPreparedWindowsUpdate(
    pending,
    receipt.executable,
    status.current,
    undefined,
    'installing.json'
  )
  if (claimed?.sha512 === artifactSha512 && claimed.version === latest) return true
  const prepared = await readPreparedWindowsUpdate(pending, receipt.executable, status.current)
  return prepared?.sha512 === artifactSha512 && prepared.version === latest
}

export async function stageWindowsDesktopVersion(
  status: UpdateStatus,
  isCurrent = (): boolean => true
): Promise<void> {
  const ready = await publishWindowsDesktopVersion(status, 'ready.json', isCurrent)
  if (!ready && isCurrent())
    throw new Error('Could not prepare the desktop update for next launch.')
}

export async function claimWindowsDesktopVersion(status: UpdateStatus): Promise<void> {
  await publishWindowsDesktopVersion(status, 'installing.json')
}

export async function readPreparedWindowsUpdate(
  pending: string,
  executable: string,
  current: string,
  stagedDirectory?: string,
  markerName: 'ready.json' | 'installing.json' = 'ready.json'
): Promise<Prepared | undefined> {
  const infoFile = join(pending, 'update-info.json')
  if (!existsSync(infoFile)) return
  const info = JSON.parse(await fs.readFile(infoFile, 'utf8'))
  if (typeof info.sha512 !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(info.sha512)) return
  const canonical = installationFs.realpathSync.native(executable)
  const stage =
    stagedDirectory ?? join(preparedRoot(pending), preparedWindowsUpdateId(canonical, info.sha512))
  // Older clients renamed ready.json after an occupancy timeout. Only a manual reader
  // may use that receipt; leave it untouched so a cold launch cannot claim it again.
  const names =
    markerName === 'installing.json' ? [markerName, 'scan-timed-out.json'] : [markerName]
  const marker = names.map((name) => join(stage, name)).find(existsSync)
  if (!marker) return
  const receipt: Prepared = JSON.parse(await fs.readFile(marker, 'utf8'))
  if (
    !sameExecutable(receipt.executable, executable) ||
    typeof receipt.version !== 'string' ||
    !stable.test(receipt.version) ||
    !isNewer(receipt.version, current) ||
    typeof receipt.fileName !== 'string' ||
    !/^[^\\/:]+\.exe$/i.test(receipt.fileName) ||
    receipt.fileName !== info.fileName ||
    receipt.sha512 !== info.sha512
  )
    return
  return receipt
}

// A claimed target that is still newer than the running desktop is available only on request.
export async function readWindowsInstallerRetry(
  current: string
): Promise<UpdateStatus | undefined> {
  try {
    const pending = await pendingDirectory()
    if (!pending) return
    const receipt = await readPreparedWindowsUpdate(
      pending,
      process.execPath,
      current,
      undefined,
      'installing.json'
    )
    if (!receipt) return
    await exec(resolveWindowsPowerShellExecutable(), powershellArguments(verifiedScript('')), {
      timeout: 60_000,
      windowsHide: true,
      env: installerEnv(pending, receipt)
    })
    return {
      state: 'ready',
      applyKind: 'restart',
      current,
      latest: receipt.version,
      artifactSha512: receipt.sha512,
      localPath: join(pending, receipt.fileName),
      retryInstallation: true
    }
  } catch (error) {
    log.warn('Could not restore cached installer', { error: String(error) })
    return undefined
  }
}

// The installer keeps ownership of shortcut/registry publication, recovery and the next delta
// basis. Start the original executable after the visible NSIS flow exits, forwarding this cold
// launch's exact argv.
// Claim the receipt once, so even a failed installer cannot put the user in a relaunch loop.
const install = String.raw`
$target = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($env:OPEN_SCIENCE_UPDATE_SOURCE))
$temp = [IO.DriveInfo]::new([IO.Path]::GetPathRoot([IO.Path]::GetTempPath()))
if ($temp.AvailableFreeSpace -lt ($unpacked + $lock.Length) -or $target.AvailableFreeSpace -lt $unpacked) { throw 'Insufficient installation space' }
$parent = [Diagnostics.Process]::GetProcessById([int]$env:OPEN_SCIENCE_UPDATE_PARENT)
$null = $parent.Handle
$stage = [IO.Path]::GetDirectoryName($env:OPEN_SCIENCE_UPDATE_ACK)
[IO.File]::Move((Join-Path $stage 'ready.json'), (Join-Path $stage 'installing.json'))
[IO.File]::WriteAllText($env:OPEN_SCIENCE_UPDATE_ACK, '')
if (!$parent.WaitForExit(30000)) { throw 'Desktop did not exit' }
try {
  $setup = Start-Process -FilePath $file -ArgumentList '--updated /currentuser' -Wait -PassThru
} finally {
  Remove-Item Env:\OPEN_SCIENCE_PREPARED_ID -ErrorAction SilentlyContinue
  $next = [Diagnostics.ProcessStartInfo]::new($env:OPEN_SCIENCE_UPDATE_SOURCE, $env:OPEN_SCIENCE_UPDATE_ARGUMENTS)
  $next.UseShellExecute = $false
  $next.WorkingDirectory = $env:OPEN_SCIENCE_UPDATE_LAUNCH_CWD
  $null = [Diagnostics.Process]::Start($next)
}
`

export function startWindowsUpdateSupervisor(
  script: string,
  stage: string,
  env: NodeJS.ProcessEnv
): Promise<boolean> {
  const root = env.SystemRoot || env.WINDIR
  if (!root) throw new Error('Windows system directory unavailable')
  // Let PowerShell inherit cmd's hidden console. Detaching cmd makes Windows open a
  // terminal for its child. PowerShell survives the desktop as a grandchild.
  // Only the fixed switches and base64-encoded script enter cmd. All launch data stays in env.
  const command =
    '""%OPEN_SCIENCE_UPDATE_POWERSHELL%" ' + powershellArguments(script).join(' ') + '"'
  const ack = join(stage, 'accepted-' + randomUUID())
  const worker = spawn(
    join(root, 'System32', 'cmd.exe'),
    ['/d', '/q', '/v:off', '/s', '/c', command],
    {
      // Avoid pinning the payload directory while the successor reclaims it.
      cwd: dirname(stage),
      detached: false,
      windowsHide: true,
      windowsVerbatimArguments: true,
      stdio: 'ignore',
      env: {
        ...env,
        OPEN_SCIENCE_UPDATE_ACK: ack,
        OPEN_SCIENCE_UPDATE_POWERSHELL: resolveWindowsPowerShellExecutable(env)
      }
    }
  )
  return new Promise((resolve, reject) => {
    // Only the claimant for this launch writes the marker, after it has opened the
    // parent and claimed the receipt.
    const timer = setInterval(() => {
      if (existsSync(ack)) {
        clearInterval(timer)
        worker.unref()
        resolve(true)
      }
    }, 50)
    worker.once('error', (error) => {
      clearInterval(timer)
      reject(error)
    })
    worker.once('exit', (code) => {
      clearInterval(timer)
      const accepted = existsSync(ack)
      if (!accepted) log.warn('Installer supervisor declined the handoff', { code })
      resolve(accepted)
    })
  })
}

// NSIS owns the interactive progress window and starts the successor on success. The
// supervisor reopens the original desktop when the user cancels or replacement fails.
const requestedInstall = String.raw`
$parent = [Diagnostics.Process]::GetProcessById([int]$env:OPEN_SCIENCE_UPDATE_PARENT)
$null = $parent.Handle
[IO.File]::WriteAllText($env:OPEN_SCIENCE_UPDATE_ACK, '')
if (!$parent.WaitForExit(30000)) { throw 'Desktop did not exit' }
$installed = $false
try {
  $arguments = if ($env:OPEN_SCIENCE_UPDATE_OPERATION) { "--updated --force-run --open-science-update-operation=$env:OPEN_SCIENCE_UPDATE_OPERATION" } else { '--updated /currentuser' }
  $setup = Start-Process -FilePath $file -ArgumentList $arguments -PassThru
  $lock.Dispose()
  $setup.WaitForExit()
  $version = [Diagnostics.FileVersionInfo]::GetVersionInfo($env:OPEN_SCIENCE_UPDATE_SOURCE).ProductVersion
  $installed = $version -in @($env:OPEN_SCIENCE_UPDATE_VERSION, "$env:OPEN_SCIENCE_UPDATE_VERSION.0")
} finally {
  if (!$installed -and $env:OPEN_SCIENCE_UPDATE_OPERATION) {
    $next = [Diagnostics.ProcessStartInfo]::new($env:OPEN_SCIENCE_UPDATE_SOURCE, $env:OPEN_SCIENCE_UPDATE_ARGUMENTS)
    $next.UseShellExecute = $false
    $next.WorkingDirectory = $env:OPEN_SCIENCE_UPDATE_LAUNCH_CWD
    $null = [Diagnostics.Process]::Start($next)
  }
}
`

export async function launchRequestedWindowsUpdate(
  status: UpdateStatus,
  operationId?: string
): Promise<boolean> {
  if (!status.localPath || !(await publishWindowsDesktopVersion(status, 'installing.json')))
    return false
  const pending = dirname(status.localPath)
  const receipt = await readPreparedWindowsUpdate(
    pending,
    process.execPath,
    status.current,
    undefined,
    'installing.json'
  )
  if (!receipt || receipt.sha512 !== status.artifactSha512 || receipt.version !== status.latest)
    throw new Error('The cached installer changed before installation.')
  const stage = join(
    preparedRoot(pending),
    preparedWindowsUpdateId(receipt.executable, receipt.sha512)
  )
  if (!(await launchInstaller(pending, receipt, stage, { operationId })))
    throw new Error('Could not launch the verified Windows installer.')
  return true
}

function launchInstaller(
  pending: string,
  receipt: Prepared,
  stage: string,
  request?: { operationId?: string }
): Promise<boolean> {
  // CommandLineToArgvW quoting. No user arguments are evaluated as shell source.
  const args = process.argv
    .slice(1)
    .map((arg) => '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"')
    .join(' ')
  return startWindowsUpdateSupervisor(verifiedScript(request ? requestedInstall : install), stage, {
    ...installerEnv(pending, receipt),
    OPEN_SCIENCE_PREPARED_ID: request ? undefined : basename(stage),
    OPEN_SCIENCE_UPDATE_OPERATION: request?.operationId,
    OPEN_SCIENCE_UPDATE_PARENT: String(process.pid),
    OPEN_SCIENCE_UPDATE_LAUNCH_CWD: process.cwd(),
    OPEN_SCIENCE_UPDATE_ARGUMENTS: args
  })
}

export async function reclaimInstalledWindowsUpdates(
  pending: string,
  executable: string,
  current: string
): Promise<void> {
  // Unpublished extraction directories of a Desktop that exited before publishing or removing
  // them. Only PID-tagged names whose owner process is gone are removed; legacy names stay.
  await sweepOwnedUpdateDirectories(pending, ['prepare-'], { fs })
  const root = preparedRoot(pending)
  if (!existsSync(root) || !(await fs.lstat(root)).isDirectory()) return
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{32}$/.test(entry.name)) continue
    const stage = join(root, entry.name)
    try {
      const marker = ['installing.json', 'scan-timed-out.json', 'ready.json']
        .map((name) => join(stage, name))
        .find(existsSync)
      if (!marker) continue
      const receipt: Prepared = JSON.parse(await fs.readFile(marker, 'utf8'))
      if (
        sameExecutable(receipt.executable, executable) &&
        preparedWindowsUpdateId(receipt.executable, receipt.sha512) === entry.name &&
        stable.test(receipt.version) &&
        !isNewer(receipt.version, current)
      )
        await fs.rm(stage, { recursive: true, force: true })
    } catch (error) {
      log.warn('Could not reclaim prepared update', { error: String(error) })
    }
  }
}

export async function applyPreparedWindowsUpdate(options: {
  current: string
  enabled(): Promise<boolean>
}): Promise<boolean> {
  try {
    const pending = await pendingDirectory()
    if (!pending) return false
    await reclaimInstalledWindowsUpdates(pending, process.execPath, options.current)
    const receipt = await readPreparedWindowsUpdate(pending, process.execPath, options.current)
    if (!receipt) return false
    if (!(await options.enabled())) {
      log.info('Automatic installation is disabled or unavailable', { version: receipt.version })
      return false
    }
    const stage = join(
      preparedRoot(pending),
      preparedWindowsUpdateId(receipt.executable, receipt.sha512)
    )
    return await launchInstaller(pending, receipt, stage)
  } catch (error) {
    log.warn('Prepared update deferred at startup', { error: String(error) })
    return false
  }
}
