import { i18next } from '@/i18n'
import {
  specialistDiagnosticCopy,
  specialistInstallFailureCopy
} from '@/lib/specialist-diagnostics'
import { uploadSpecialistZip } from '@/lib/specialist-package-upload'
import { useSettingsStore } from '@/stores/settings-store'
import { useSpecialistStore } from '@/stores/specialist-store'
import { AttachmentImportConflict } from './attachment-import-conflict'

export async function importAttachedSpecialist(file: File, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  if (useSpecialistStore.getState().integrity.status === 'degraded') {
    throw new Error(i18next.t('No Specialist changes will be saved until the data is repaired.'))
  }
  const preview = await uploadSpecialistZip(file, signal, () => {})
  const { candidateToken } = preview
  let installed = false
  try {
    signal.throwIfAborted()
    const blocking = preview.diagnostics.find((item) => item.severity === 'error')
    if (blocking) throw new Error(i18next.t(specialistDiagnosticCopy(blocking).body))

    // The candidate belongs to this file. Never borrow the Resource Center's preview or
    // authorize replacing an existing Specialist or bundled Skill from the one-click action.
    const result = await window.api.specialist.installPackage({ candidateToken })
    if (result.status === 'failed') {
      const message = i18next.t(specialistInstallFailureCopy(result.code).body)
      if (result.code === 'overwrite-confirmation-required') {
        throw new AttachmentImportConflict(message, {
          resource: 'specialists',
          specialistId: preview.overwrite?.id
        })
      }
      if (result.code === 'skill-conflict-resolution-required') {
        throw new AttachmentImportConflict(message, { resource: 'skills' })
      }
      throw new Error(message)
    }
    installed = true
    await Promise.allSettled([
      useSpecialistStore.getState().load({ force: true }),
      useSettingsStore.getState().loadSkills(true)
    ])
  } finally {
    // Successful installation consumes the token. All other paths release it, including an
    // expiry, an aborted preview handoff or a rejected install IPC.
    if (!installed) await window.api.specialist.cancelPackage({ candidateToken }).catch(() => {})
  }
}
