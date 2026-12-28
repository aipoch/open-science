import type { IpcMainInvokeEvent } from 'electron'
import type { DictationOwner } from '../dictation/owner'
import { callerContextForEvent } from '../caller-context'
import { callerLeaseForEvent } from '../caller-lifecycle'
import { isDictationWindow } from '../dictation/windows'
import type { LocalModelApi } from '../../shared/local-models'
import { ipcMainHandle } from '../ipc-handler-registry'
export { createLocalModelApi } from './owner'

export const registerLocalModelIpcHandlers = (
  api: LocalModelApi,
  dictation?: DictationOwner
): void => {
  const requireDesktop = (event: IpcMainInvokeEvent): DictationOwner => {
    if (
      !dictation ||
      !isDictationWindow(event.sender) ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame
    )
      throw new Error('Voice input requires the active desktop window.')
    return dictation
  }
  ipcMainHandle('local-models:prepare-transcription', (event, id, language) =>
    requireDesktop(event).prepare(
      id,
      callerContextForEvent(event),
      callerLeaseForEvent(event),
      language
    )
  )
  ipcMainHandle('local-models:transcribe', (event, id, audio, language, mode) =>
    requireDesktop(event).transcribe(
      id,
      audio,
      callerContextForEvent(event),
      callerLeaseForEvent(event),
      language,
      mode
    )
  )
  ipcMainHandle('local-models:cancel-transcription', (event, id) =>
    requireDesktop(event).cancel(id, callerContextForEvent(event), callerLeaseForEvent(event))
  )
  ipcMainHandle('local-models:get-snapshot', (_event, capability) => api.getSnapshot(capability))
  ipcMainHandle('local-models:install', (_event, capability, attemptId) =>
    api.install(capability, attemptId)
  )
  ipcMainHandle('local-models:cancel', (_event, capability) => api.cancel(capability))
  ipcMainHandle('local-models:remove', (_event, capability) => api.remove(capability))
  ipcMainHandle('local-models:set-ocr-languages', (_event, languages) =>
    api.setOcrLanguages(languages)
  )
}
