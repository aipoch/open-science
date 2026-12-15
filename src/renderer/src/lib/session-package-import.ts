import type { UseCaseSource } from '../../../shared/use-cases'
import { i18next as i18n } from '@/i18n'
import { packageOperationActive, usePackageOperationStore } from '@/stores/package-operation-store'
import { useProjectStore } from '@/stores/project-store'
import { sessionPackageImportAvailable } from '@/lib/session-package-capabilities'
import { stageUploadFile } from '@/lib/upload-transfer'
import { parseApplicationCommandError } from '../../../shared/application-command-contract'
import { WEB_EVENT_SURFACE_ATTRIBUTE } from '../../../shared/web-event-connection'

let importing = false

const isWebSurface = (): boolean =>
  document.documentElement.getAttribute(WEB_EVENT_SURFACE_ATTRIBUTE) === 'true'

// Web RPC cannot carry a File through JSON, so a caller without a file picks one here. The
// hidden input stays inside the user gesture that opened it; a dismissal resolves undefined.
const pickScienceFile = (): Promise<File | undefined> =>
  new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.science,.SCIENCE'
    input.style.display = 'none'
    let settled = false
    const finish = (file?: File): void => {
      if (settled) return
      settled = true
      input.remove()
      resolve(file)
    }
    input.addEventListener('change', () => finish(input.files?.[0]), { once: true })
    input.addEventListener('cancel', () => finish(undefined), { once: true })
    document.body.append(input)
    input.click()
  })

export const importSessionPackage = async (
  projectId?: string,
  file?: File | UseCaseSource,
  options?: { stageFile?: boolean }
): Promise<void> => {
  if (!sessionPackageImportAvailable()) return
  if (importing || packageOperationActive(usePackageOperationStore.getState().operation)) {
    usePackageOperationStore.getState().setOpen(true)
    return
  }
  usePackageOperationStore.setState({
    errorKind: undefined,
    useCaseFailure: undefined,
    useCaseFailureMessage: undefined
  })
  importing = true
  usePackageOperationStore.getState().setImportError(undefined)
  const previousId = usePackageOperationStore.getState().operation?.id
  try {
    const target = projectId === undefined ? {} : { projectId }
    // Catalog sources are already serializable; only user-selected files require Web staging.
    // A clipboard File can also lack a native path on desktop, so paste requests stage its bytes.
    if ((isWebSurface() || options?.stageFile === true) && (!file || !('useCase' in file))) {
      const selected = file ?? (await pickScienceFile())
      // The user dismissed the picker: nothing was staged and there is nothing to report.
      if (!selected) return
      if (!/\.science$/i.test(selected.name))
        throw new Error(i18n.t('Only .science packages can be imported.'))
      const attachment = await stageUploadFile(selected, window.api.uploads, {
        transferId: crypto.randomUUID(),
        name: selected.name
      })
      const result = await window.api.sessions.importPackage(target, attachment.path, {
        stagedUpload: true
      })
      if (result) {
        await useProjectStore.getState().loadProjects()
      }
      return
    }
    const result = file
      ? await window.api.sessions.importPackage(target, file)
      : await window.api.sessions.importPackage(target)
    if (result) await useProjectStore.getState().loadProjects()
  } catch (caught) {
    const commandError = parseApplicationCommandError(caught)
    if (file && 'useCase' in file && commandError?.code === 'session-package-busy') {
      usePackageOperationStore.setState({
        useCaseFailure: file.useCase,
        useCaseFailureMessage: i18n.t(
          'Another package operation is already in progress. Wait for it to finish, then try again.'
        )
      })
      return
    }
    // IPC rejection may reach the renderer before the terminal progress event. Read the
    // existing owner snapshot so a fast preflight failure still has the normal retry surface.
    const observed = usePackageOperationStore.getState().operation
    const snapshot = await window.api.sessions
      .packageOperation?.({ action: 'snapshot' })
      .catch(() => null)
    const store = usePackageOperationStore.getState()
    // Events received during the query are newer evidence, including a user's retry.
    const current = store.operation !== observed ? store.operation : (snapshot ?? store.operation)
    if (current?.id !== previousId && current?.kind === 'import') {
      if (current.state === 'failed') {
        store.receive(current)
        if (!current.useCaseDownload && store.dismissedId !== current.id) store.setOpen(true)
      }
      return
    }
    if (file && 'useCase' in file) {
      usePackageOperationStore.setState({ useCaseFailure: file.useCase })
      return
    }
    usePackageOperationStore
      .getState()
      .setImportError(
        commandError?.message ?? (caught instanceof Error ? caught.message : String(caught))
      )
  } finally {
    importing = false
  }
}
