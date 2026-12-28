import { readFile, stat, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { CONNECTOR_TEMPLATE_MAX_BYTES } from '../../shared/settings-runtime'
import type {
  ConnectorTemplateSelectionResult,
  ExportCustomServerTemplateRequest,
  ExportCustomServerTemplateResult,
  ExportSkillRequest,
  ExportSkillResult,
  SelectCustomServerTemplateRequest
} from '../../shared/settings'
import type { ApplicationInvocation } from '../application-command-router'
import { requireDesktopCaller, requireLocalHumanCaller } from '../caller-context'
import { desktopFileInteraction } from '../desktop-interaction'
import type { NativeTranslator } from '../locale/main-process-messages'
import { SKILL_IMPORT_LIMITS, type SkillExportArchive } from '@aipoch/skills/sources'
import { publishUserFile } from '../user-file-publisher'
import { connectorTemplateExportSelection } from './connector-template'
import type { SettingsService } from './service'

type Invocation = ApplicationInvocation<readonly unknown[]>
export type SettingsExportFiles = {
  selectTemplate(
    invocation: Invocation
  ): Promise<{ cancelled: true } | { cancelled: false; fileName: string; contents: string }>
  saveTemplate(fileName: string, contents: string, invocation: Invocation): Promise<boolean>
  saveSkill(archive: SkillExportArchive, invocation: Invocation): Promise<ExportSkillResult>
}
const assertCaller = ({ callerContext, callerLease }: Invocation, allowLocalWeb = false): void => {
  if (allowLocalWeb && callerContext.surface === 'web') requireLocalHumanCaller(callerContext)
  else requireDesktopCaller(callerContext)
  callerLease.signal.throwIfAborted()
  if (!callerLease.isCurrent()) throw new Error('Settings export caller is no longer current.')
}

export function createSettingsExportFiles(translate: NativeTranslator): SettingsExportFiles {
  const save = async (
    invocation: Invocation,
    name: string,
    data: string | Uint8Array,
    title: string,
    filter: string,
    extension: string
  ): Promise<boolean> => {
    assertCaller(invocation)
    const selected = await desktopFileInteraction().chooseSavePath(
      {
        title,
        defaultPath: name,
        filters: [{ name: filter, extensions: [extension] }]
      },
      invocation.callerContext.clientId
    )
    assertCaller(invocation)
    if (selected.canceled || !selected.filePath) return false
    await publishUserFile(
      selected.filePath,
      async (temporaryPath) => {
        await writeFile(temporaryPath, data)
        assertCaller(invocation)
      },
      { validateDestination: async () => assertCaller(invocation) }
    )
    return true
  }
  return {
    selectTemplate: async (invocation) => {
      const selected = await desktopFileInteraction().chooseFiles(
        {
          title: translate('Import Connector configuration'),
          properties: ['openFile'],
          filters: [{ name: translate('Connector configuration'), extensions: ['json'] }]
        },
        invocation.callerContext.clientId
      )
      assertCaller(invocation)
      const filePath = selected.filePaths[0]
      if (selected.canceled || !filePath) return { cancelled: true }
      if ((await stat(filePath)).size > CONNECTOR_TEMPLATE_MAX_BYTES)
        throw new Error('Connector configuration files must be 256 KiB or smaller')
      const contents = await readFile(filePath, 'utf8')
      assertCaller(invocation)
      return { cancelled: false, fileName: basename(filePath), contents }
    },
    saveTemplate: (name, contents, invocation) =>
      save(
        invocation,
        name,
        contents,
        translate('Export Connector configuration'),
        translate('Connector configuration'),
        'json'
      ),
    saveSkill: async ({ fileName, archiveBytes }, invocation) => ({
      saved: await save(
        invocation,
        fileName,
        archiveBytes,
        translate('Export Skill'),
        translate('Skill ZIP'),
        'zip'
      )
    })
  }
}

export function createSettingsFileCommands(
  service: Pick<
    SettingsService,
    'buildSkillExport' | 'previewCustomServerTemplateImport' | 'buildCustomServerTemplateExport'
  >,
  files: SettingsExportFiles
): {
  exportSkill(
    invocation: ApplicationInvocation<readonly [ExportSkillRequest]>
  ): Promise<ExportSkillResult>
  selectTemplate(
    invocation: ApplicationInvocation<readonly [SelectCustomServerTemplateRequest?]>
  ): Promise<ConnectorTemplateSelectionResult>
  exportTemplate(
    invocation: ApplicationInvocation<readonly [ExportCustomServerTemplateRequest]>
  ): Promise<ExportCustomServerTemplateResult>
} {
  return {
    exportSkill: async (invocation) => {
      assertCaller(invocation, true)
      const archive = await service.buildSkillExport(invocation.args[0].id)
      assertCaller(invocation, true)
      if (invocation.callerContext.surface === 'electron')
        return files.saveSkill(archive, invocation)
      if (archive.archiveBytes.byteLength > SKILL_IMPORT_LIMITS.maxBundleBytes)
        throw new Error('Skill archive exceeds the export size limit.')
      return {
        suggestedName: archive.fileName,
        mimeType: 'application/zip',
        dataBase64: Buffer.from(
          archive.archiveBytes.buffer,
          archive.archiveBytes.byteOffset,
          archive.archiveBytes.byteLength
        ).toString('base64')
      }
    },
    selectTemplate: async (invocation) => {
      assertCaller(invocation)
      const request = invocation.args[0]
      const selected = request
        ? { cancelled: false as const, fileName: request.fileName, contents: request.contents }
        : await files.selectTemplate(invocation)
      assertCaller(invocation)
      if (selected.cancelled) return selected
      const preview = await service.previewCustomServerTemplateImport(selected.contents)
      assertCaller(invocation)
      return { cancelled: false, fileName: selected.fileName, preview }
    },
    exportTemplate: async (invocation) => {
      assertCaller(invocation)
      const request = invocation.args[0]
      const result = await service.buildCustomServerTemplateExport(request.id)
      const selected = connectorTemplateExportSelection(result, request.format ?? 'open-science')
      if (
        !result.preview.ready ||
        !selected.digest ||
        !selected.suggestedFileName ||
        !selected.contents
      )
        throw new Error('Connector configuration is not safe to export')
      if (selected.digest !== request.expectedDigest)
        throw new Error('Connector configuration changed after preview; review it again')
      assertCaller(invocation)
      return {
        saved: await files.saveTemplate(selected.suggestedFileName, selected.contents, invocation)
      }
    }
  }
}
export type SettingsFileCommands = ReturnType<typeof createSettingsFileCommands>
