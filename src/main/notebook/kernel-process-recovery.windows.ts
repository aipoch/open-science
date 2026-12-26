import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { win32 } from 'node:path'
import { promisify } from 'node:util'

import { resolveWindowsPowerShellExecutable } from '../windows-powershell'

const scopeScript = `$ErrorActionPreference = 'Stop'
$machine = (Get-ItemProperty -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography').MachineGuid
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
"$machine|$user|$session"`

// JOB_OBJECT_QUERY only. A live owner retains exclusive responsibility for termination.
const inspectScript = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class NotebookJob {
 [StructLayout(LayoutKind.Sequential)]
 struct Accounting {
  public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
  public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
 }
 [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
 static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
 [DllImport("kernel32.dll", SetLastError=true)]
 static extern bool QueryInformationJobObject(IntPtr job, int type, out Accounting data, int size, out int returned);
 [DllImport("kernel32.dll")]
 static extern bool CloseHandle(IntPtr handle);
 public static string Inspect(string name) {
  IntPtr job = OpenJobObject(4, false, name);
  if (job == IntPtr.Zero) {
   int error = Marshal.GetLastWin32Error();
   return error == 2 ? "missing" : error == 5 ? "access-denied" : "unknown";
  }
  try {
   Accounting data;
   int size = Marshal.SizeOf(typeof(Accounting)), returned;
   if (!QueryInformationJobObject(job, 1, out data, size, out returned))
    return Marshal.GetLastWin32Error() == 5 ? "access-denied" : "unknown";
   if (returned != size) return "unknown";
   return data.ActiveProcesses == 0 ? "empty" : "active";
  } finally { CloseHandle(job); }
 }
}
'@
[NotebookJob]::Inspect($env:OPEN_SCIENCE_NOTEBOOK_JOB)`

async function query(script: string, name?: string, timeout = 2_000): Promise<string | undefined> {
  const executable = resolveWindowsPowerShellExecutable()
  if (process.platform !== 'win32' || !win32.isAbsolute(executable)) return
  try {
    const { stdout } = await promisify(execFile)(
      executable,
      ['-NoProfile', '-NonInteractive', '-Command', script],
      {
        env: { ...process.env, OPEN_SCIENCE_NOTEBOOK_JOB: name },
        encoding: 'utf8',
        windowsHide: true,
        timeout: name ? 12_000 : timeout,
        maxBuffer: 4096
      }
    )
    return stdout.trim()
  } catch {
    return undefined
  }
}

export type WindowsBootCheckpoint = Readonly<{ bootId: number; recordId: number; digest: string }>

// System log order only. Match Kernel-Boot 20 (previous boot number) to 27 (boot
// type) and the live BootId. Never infer an earlier boot from a file timestamp.
const bootScript = `$ErrorActionPreference = 'Stop'
$key = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters'
$live = (Get-ItemProperty -LiteralPath $key -Name BootId).BootId
$filter = "*[System[(Provider[@Name='Microsoft-Windows-Kernel-Boot'] and (EventID=20 or EventID=27)) or (Provider[@Name='Microsoft-Windows-Kernel-General'] and (EventID=12 or EventID=13 or EventID=25))]]"
$all = @(Get-WinEvent -LogName System -FilterXPath $filter -MaxEvents 80)
$events = @($all | Where-Object { $_.Id -eq 20 -or $_.Id -eq 27 } | Select-Object -First 32)
$hash = [Security.Cryptography.SHA256]::Create()
# Some systems omit Kernel-Boot 20 entirely. Require two complete startup
# sequences separated by a clean shutdown, plus an independently observed
# BootId increment. Never mix this evidence with partial 20/27 history.
if ($events.Count -gt 0 -and -not ($events | Where-Object Id -eq 20)) {
  for ($i=0; $i+2 -lt $all.Count -and $i/4 -lt $live; $i+=4) {
    $boot,$flags,$start = $all[$i..($i+2)]
    if ($boot.Id -ne 27 -or $flags.Id -ne 25 -or $start.Id -ne 12) { break }
    if ($boot.RecordId -le $flags.RecordId -or $flags.RecordId -le $start.RecordId) { break }
    if ($i -gt 0) {
      $stop = $all[$i-1]
      if ($stop.Id -ne 13 -or $stop.RecordId -le $boot.RecordId -or $stop.RecordId -ge $all[$i-2].RecordId) { break }
    }
    $kind = ([xml]$boot.ToXml()).Event.EventData.Data | Where-Object Name -eq 'BootType'
    $data = ([xml]$flags.ToXml()).Event.EventData.Data
    $soft = $data | Where-Object Name -eq 'IsSoftBoot'
    $success = $data | Where-Object Name -eq 'Success'
    if ($kind.InnerText -ne '0' -or $soft.InnerText -ne 'false' -or $success.InnerText -ne 'true') { break }
    $bytes = [Text.Encoding]::UTF8.GetBytes($start.ToXml() + $flags.ToXml() + $boot.ToXml())
    $digest = [BitConverter]::ToString($hash.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
    "$($live - $i/4)|$($boot.RecordId)|$digest"
  }
  return
}
for ($i=0; $i+1 -lt $events.Count; $i+=2) {
  $boot = $events[$i]
  $status = $events[$i+1]
  if ($boot.Id -ne 27 -or $status.Id -ne 20 -or $status.RecordId -ge $boot.RecordId) { break }
  $kind = ([xml]$boot.ToXml()).Event.EventData.Data | Where-Object Name -eq 'BootType'
  $last = ([xml]$status.ToXml()).Event.EventData.Data | Where-Object Name -eq 'LastBootId'
  if ($kind.InnerText -ne '0' -or $last.InnerText -notmatch '^[0-9]+$') { break }
  $id = [long]$last.InnerText + 1
  if ($id -ne ($live - $i/2)) { break }
  $bytes = [Text.Encoding]::UTF8.GetBytes($status.ToXml() + $boot.ToXml())
  $digest = [BitConverter]::ToString($hash.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
  "$id|$($boot.RecordId)|$digest"
}`

const isPositiveInteger = (value: number): boolean => Number.isSafeInteger(value) && value > 0

export const hasValidWindowsBootIds = (bootId: number, recordId: number): boolean =>
  isPositiveInteger(bootId) && isPositiveInteger(recordId)

let bootHistory: Promise<WindowsBootCheckpoint[]> | undefined

async function readBootHistory(): Promise<WindowsBootCheckpoint[]> {
  const result = await query(bootScript, undefined, 5_000)
  if (!result) return []
  const history: WindowsBootCheckpoint[] = []
  for (const line of result.split(/\r?\n/)) {
    const match = /^(\d+)\|(\d+)\|([a-f0-9]{64})$/.exec(line)
    if (!match) return []
    const bootId = Number(match[1])
    const recordId = Number(match[2])
    if (!hasValidWindowsBootIds(bootId, recordId)) return []
    const newer = history.at(-1)
    if (newer && (newer.bootId !== bootId + 1 || newer.recordId <= recordId)) return []
    history.push({ bootId, recordId, digest: match[3] })
  }
  return history
}

export async function readWindowsBootCheckpoint(
  previous?: WindowsBootCheckpoint
): Promise<WindowsBootCheckpoint | 'restarted' | undefined> {
  // A running backend cannot span a full restart. Retry unavailable observations.
  const history = await (bootHistory ??= readBootHistory())
  if (!history.length) {
    bootHistory = undefined
    return
  }
  if (!previous) return history[0]
  const index = history.findIndex(
    (entry) =>
      entry.bootId === previous.bootId &&
      entry.recordId === previous.recordId &&
      entry.digest === previous.digest
  )
  if (index > 0) return 'restarted'
  // Lost continuity can only establish a fresh baseline.
  if (index < 0) return history[0]
  return undefined
}

let scopeRead: Promise<string | undefined> | undefined

export function readWindowsJobScope(): Promise<string | undefined> {
  return (scopeRead ??= query(scopeScript).then((scope) => {
    if (
      scope &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\|S-1-(?:\d+-)+\d+\|\d+$/i.test(scope) &&
      !scope.startsWith('00000000-0000-0000-0000-000000000000|')
    ) {
      return createHash('sha256').update(scope.toLowerCase()).digest('hex')
    }
    scopeRead = undefined
    return undefined
  }))
}

export type WindowsJobDeferral =
  | 'windows-job-access-denied'
  | 'windows-job-unscoped'
  | 'windows-job-scope-mismatch'
  | 'windows-job-unknown'

export async function inspectWindowsJob(
  name: string,
  recordedScope?: string
): Promise<'active' | 'dead' | WindowsJobDeferral> {
  if (
    !/^Local\\OpenScience\.Notebook\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      name
    )
  )
    return 'windows-job-unknown'
  if (recordedScope !== undefined) {
    const current = await readWindowsJobScope()
    if (!current) return 'windows-job-unknown'
    if (current !== recordedScope) return 'windows-job-scope-mismatch'
  }
  switch (await query(inspectScript, name)) {
    case 'missing':
    case 'empty':
      return recordedScope ? 'dead' : 'windows-job-unscoped'
    case 'active':
      return 'active'
    case 'access-denied':
      return 'windows-job-access-denied'
    default:
      return 'windows-job-unknown'
  }
}
