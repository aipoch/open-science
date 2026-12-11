import {
  SKILL_IMPORT_LIMITS,
  SKILL_NAME_CONFLICT_MESSAGE,
  type SkillBundleImportItem
} from '@aipoch/skills/document'
import { i18next } from '@/i18n'
import { useSettingsStore } from '@/stores/settings-store'
import type { PackageAttachmentResourceStatus } from '../../../../shared/package-attachment'
import { AttachmentImportConflict } from './attachment-import-conflict'
import { fileToBase64 } from './browser-artifact-download'

export async function importAttachedSkills(
  file: File,
  signal: AbortSignal,
  items: PackageAttachmentResourceStatus['items']
): Promise<void> {
  signal.throwIfAborted()
  const data = await fileToBase64(file, SKILL_IMPORT_LIMITS.maxBundleBytes)
  signal.throwIfAborted()
  const settings = useSettingsStore.getState()
  const { previews, skipped } = await settings.previewSkillZip(data)
  signal.throwIfAborted()
  if (skipped.length) {
    const { source, reason } = skipped[0]
    throw new Error(i18next.t('{{fileName}}: {{message}}', { fileName: source, message: reason }))
  }
  if (!previews.length) {
    throw new Error(
      i18next.t('{{fileName}}: no skills found in the bundle.', { fileName: file.name })
    )
  }
  if (
    previews.length !== items.length ||
    previews.some((preview, i) => preview.name !== items[i].name)
  ) {
    throw new Error(i18next.t('Unable to read the selected content file.'))
  }

  // The attachment matcher also recognizes local, independently authored copies. The fresh
  // ZIP preview catches an imported Skill changed since the last status lookup.
  const pending: SkillBundleImportItem[] = []
  let conflict: AttachmentImportConflict | undefined
  for (const [index, preview] of previews.entries()) {
    const { status } = items[index]
    if (preview.alreadyImported) continue
    if (preview.replaceableId || status === 'different') {
      conflict ??= new AttachmentImportConflict(
        i18next.t('{{fileName}}: {{message}}', {
          fileName: preview.name,
          message: i18next.t(SKILL_NAME_CONFLICT_MESSAGE)
        }),
        { resource: 'skills', skillId: preview.replaceableId }
      )
    } else if (status === 'missing') {
      pending.push({ subPath: preview.subPath, preserveExisting: true })
    }
  }

  if (pending.length) {
    const { results } = await settings.importSkillZipBatch(data, pending)
    const failed = results.find((item) => item.error !== undefined)
    if (failed) {
      const message = i18next.t('{{fileName}}: {{message}}', {
        fileName: failed.subPath || file.name,
        message:
          failed.error === SKILL_NAME_CONFLICT_MESSAGE
            ? i18next.t(SKILL_NAME_CONFLICT_MESSAGE)
            : failed.error
      })
      if (failed.error === SKILL_NAME_CONFLICT_MESSAGE) {
        throw new AttachmentImportConflict(message, { resource: 'skills' })
      }
      throw new Error(message)
    }
  }
  if (conflict) throw conflict
}
