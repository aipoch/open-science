import { readFile, stat, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import type { ApplicationInvocation } from '../application-command-router'
import {
  defineApplicationCommand,
  defineApplicationCommandGroup
} from '../application-command-router'
import { requireDesktopCaller } from '../caller-context'
import { desktopFileInteraction } from '../desktop-interaction'
import { runtimeMetadata } from '../runtime-metadata'
import { publishUserFile } from '../user-file-publisher'
import type { NativeTranslator } from '../locale/main-process-messages'
import type { SpecialistPackageService } from '@aipoch/specialists/node'
import {
  createContributionTemplateExporter,
  resolveContributionTemplateReadmePath
} from './package/contribution-template'
import {
  selectSpecialistArchive,
  saveSpecialistPackageReport,
  saveSpecialistExport
} from './package/electron-adapter'
import type { SpecialistExportSaveResult } from '../../shared/specialist'
import type { MarketplaceDownloadProgress } from '../../shared/specialist-marketplace'

type Invocation = ApplicationInvocation<readonly unknown[]>
export type SpecialistDesktopDependencies = {
  packages: Pick<
    SpecialistPackageService,
    'preview' | 'previewOversizedArchive' | 'dispose' | 'report'
  >
  translate: NativeTranslator
  reportProgress: (clientId: string, progress: MarketplaceDownloadProgress) => void
}
const candidate = z.object({ candidateToken: z.string().min(1) }).strict()
const assertCaller = (invocation: Invocation): void => {
  requireDesktopCaller(invocation.callerContext)
  invocation.callerLease.signal.throwIfAborted()
  if (!invocation.callerLease.isCurrent())
    throw new Error('Specialist caller is no longer current.')
}

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
const nativeFiles = (invocation: Invocation) => {
  const files = desktopFileInteraction()
  const publish: typeof publishUserFile = (path, write, options) => {
    assertCaller(invocation)
    return publishUserFile(
      path,
      async (temporary) => {
        await write(temporary)
        assertCaller(invocation)
      },
      {
        ...options,
        validateDestination: async () => {
          await options?.validateDestination?.()
          assertCaller(invocation)
        }
      }
    )
  }
  return {
    showSaveDialog: (options: Parameters<typeof files.chooseSavePath>[0]) =>
      files.chooseSavePath(options, invocation.callerContext.clientId),
    showOpenDialog: (options: Parameters<typeof files.chooseFiles>[0]) =>
      files.chooseFiles(options, invocation.callerContext.clientId),
    readFile: async (path: string) => {
      assertCaller(invocation)
      return readFile(path)
    },
    getFileSize: async (path: string) => {
      assertCaller(invocation)
      return (await stat(path)).size
    },
    writeFile: async (path: string, value: string | Uint8Array) => {
      assertCaller(invocation)
      await writeFile(path, value)
    },
    publishUserFile: publish
  }
}

export const saveDesktopSpecialistExport = async (
  invocation: Invocation,
  archive: Awaited<ReturnType<SpecialistPackageService['export']>>,
  translate: NativeTranslator
): Promise<SpecialistExportSaveResult> => {
  assertCaller(invocation)
  const result = await saveSpecialistExport(nativeFiles(invocation), archive, translate)
  assertCaller(invocation)
  return result
}

// Caller identity is allocated by the existing application owner, shared with Web package imports.
// These workflows do not own candidates or stores; they only combine the existing owners and files.
// The command descriptors below derive their argument/result types from this handler map.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
export function createSpecialistDesktopCommands(
  deps: SpecialistDesktopDependencies,
  withOwner: <T>(invocation: Invocation, work: (id: number) => Promise<T>) => Promise<T>
) {
  const owned: typeof withOwner = (invocation, work) => {
    assertCaller(invocation)
    return withOwner(invocation, work)
  }
  return {
    'specialist:package-select': (invocation: ApplicationInvocation<readonly []>) =>
      owned(invocation, async (id) => {
        if (invocation.args.length)
          throw new Error('Package selection does not accept renderer data.')
        deps.packages.dispose(id)
        const selected = await selectSpecialistArchive(nativeFiles(invocation), deps.translate)
        assertCaller(invocation)
        if ('cancelled' in selected) return selected
        return 'tooLarge' in selected
          ? deps.packages.previewOversizedArchive(selected.compressedBytes, id)
          : deps.packages.preview(selected.bytes, id)
      }),
    'specialist:package-report-save': (
      invocation: ApplicationInvocation<readonly [{ candidateToken: string }]>
    ) =>
      owned(invocation, async (id) => {
        const request = candidate.safeParse(invocation.args[0])
        if (!request.success) return { saved: false }
        const report = deps.packages.report(request.data.candidateToken, id)
        return report
          ? saveSpecialistPackageReport(nativeFiles(invocation), report, deps.translate)
          : { saved: false }
      }),
    'specialist:export-contribution-template': (invocation: ApplicationInvocation<readonly []>) =>
      owned(invocation, () =>
        createContributionTemplateExporter({
          ...nativeFiles(invocation),
          appVersion: runtimeMetadata().version,
          translate: deps.translate,
          readReadme: () =>
            readFile(
              resolveContributionTemplateReadmePath(runtimeMetadata().applicationPath),
              'utf8'
            )
        })()
      )
  }
}
export type SpecialistDesktopCommands = ReturnType<typeof createSpecialistDesktopCommands>

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
const command = <Name extends keyof SpecialistDesktopCommands>(name: Name) =>
  defineApplicationCommand<
    Name,
    Parameters<SpecialistDesktopCommands[Name]>[0]['args'],
    Awaited<ReturnType<SpecialistDesktopCommands[Name]>>
  >(name)
export const specialistDesktopCommandGroup = defineApplicationCommandGroup('specialist-desktop', [
  command('specialist:package-select'),
  command('specialist:package-report-save'),
  command('specialist:export-contribution-template')
] as const)
