import { z } from 'zod'

import { renderShellRuntimeSessionInstruction } from '../../shared/agent-context/primary-system'
import type { ShellRuntimeBinding } from '../../shared/notebook'
import type { NotebookSandboxTarget } from './process-sandbox'

export type ShellRuntimeDialect = 'powershell' | 'posix'
export type ShellRuntimeAgentContract = Readonly<{
  commandDescription: string
  executionDescription: string
  sessionInstruction: string
}>

export const shellRuntimeBindingSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('powershell'), version: z.enum(['5.1', '7.6']) }).strict(),
  z.object({ kind: z.literal('native-posix'), shell: z.string().min(1) }).strict(),
  z
    .object({
      kind: z.literal('wsl2-bash'),
      profileId: z.string().min(1),
      distro: z.string().min(1),
      user: z.string().min(1)
    })
    .strict()
])

export const captureShellRuntimeBinding = (binding: ShellRuntimeBinding): ShellRuntimeBinding => {
  switch (binding.kind) {
    case 'powershell':
      return Object.freeze({ kind: 'powershell', version: binding.version })
    case 'native-posix':
      return Object.freeze({ kind: 'native-posix', shell: binding.shell })
    case 'wsl2-bash':
      return Object.freeze({
        kind: 'wsl2-bash',
        profileId: binding.profileId,
        distro: binding.distro,
        user: binding.user
      })
  }
}

export const defaultShellRuntimeBinding = (
  platform: NodeJS.Platform = process.platform,
  protectedMode = false
): ShellRuntimeBinding =>
  platform === 'win32'
    ? Object.freeze({ kind: 'powershell', version: protectedMode ? '7.6' : '5.1' })
    : Object.freeze({ kind: 'native-posix', shell: '/bin/sh' })

export const shellRuntimeDialect = (binding: ShellRuntimeBinding): ShellRuntimeDialect =>
  binding.kind === 'powershell' ? 'powershell' : 'posix'

// Keep every Agent-facing dialect cue derived from the same immutable binding without exposing
// profile identity. MCP schemas and Session presentation consume this small shared interface.
export const shellRuntimeAgentContract = (
  binding: ShellRuntimeBinding
): ShellRuntimeAgentContract => {
  switch (binding.kind) {
    case 'powershell': {
      const name = `${binding.version === '5.1' ? 'Windows ' : ''}PowerShell ${binding.version}`
      return Object.freeze({
        commandDescription: `${name} command; do not use POSIX shell syntax.`,
        executionDescription: 'Run PowerShell in the shared session workspace.',
        sessionInstruction: renderShellRuntimeSessionInstruction({ kind: binding.kind, name })
      })
    }
    case 'wsl2-bash':
      return Object.freeze({
        commandDescription: 'WSL2 Bash command using POSIX syntax; do not use PowerShell syntax.',
        executionDescription:
          'Run one WSL2 Bash command in the shared session workspace. Use Bash syntax; execution stays in the selected sandboxed WSL2 profile.',
        sessionInstruction: renderShellRuntimeSessionInstruction({ kind: binding.kind })
      })
    case 'native-posix': {
      return Object.freeze({
        commandDescription: 'Command for the native POSIX shell; do not use PowerShell syntax.',
        executionDescription:
          'Run one command with the native POSIX shell in the shared session workspace.',
        sessionInstruction: renderShellRuntimeSessionInstruction({ kind: binding.kind })
      })
    }
  }
}

export const shellRuntimeSandboxTarget = (binding: ShellRuntimeBinding): NotebookSandboxTarget =>
  binding.kind === 'wsl2-bash'
    ? Object.freeze({
        kind: 'wsl2',
        profileId: binding.profileId,
        distro: binding.distro,
        user: binding.user
      })
    : Object.freeze({ kind: 'native' })

export const shellRuntimePlatform = (
  binding: ShellRuntimeBinding,
  hostPlatform: NodeJS.Platform = process.platform
): NodeJS.Platform => {
  switch (binding.kind) {
    case 'powershell':
      return 'win32'
    case 'native-posix':
      return hostPlatform
    case 'wsl2-bash':
      return 'linux'
  }
}
