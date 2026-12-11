import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ErrorNotice } from '@/components/error-notice'
import { WorkflowDialogFrame } from '@/components/ui/workflow-dialog-frame'
import { Button } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import {
  SettingsEditorActionsProvider,
  type SettingsEditorLeaveState
} from '@/pages/settings/SettingsLayout'
import { useNavigationStore } from '@/stores/navigation-store'
import { ConnectorImportView } from '@/pages/settings/ConnectorImportView'
import { ConnectorResourcePanel } from '@/pages/settings/ConnectorResourcePanel'
import { SkillUploadView } from '@/pages/settings/SkillUploadView'
import { SpecialistsPanel } from '@/pages/settings/SpecialistsPanel'
import type { ConnectorsView, SpecialistsView } from '@/lib/settings-navigation'
import { uploadSpecialistZip } from '@/lib/specialist-package-upload'
import { useSpecialistStore } from '@/stores/specialist-store'
import type { PackageResourceKind } from '../../../../shared/package-attachment'
import { packageResourceInputLimit } from '../../../../shared/package-resource-input'
import { CONNECTOR_TEMPLATE_MAX_BYTES } from '../../../../shared/settings-runtime'
import type { ConnectorTemplateSelectionResult } from '../../../../shared/settings'

type Attachment = {
  projectId: string
  sessionId: string
  path: string
  fileName: string
  kind: PackageResourceKind
}
type Prepared =
  | { kind: 'skill'; file: File }
  | { kind: 'specialist' }
  | { kind: 'connector'; selection: ConnectorTemplateSelectionResult }

async function readAttachment(
  { projectId, sessionId, path, fileName, kind }: Attachment,
  signal: AbortSignal
): Promise<File> {
  const limit = packageResourceInputLimit(kind, fileName)
  if (!limit) throw new Error('Unsupported package resource.')
  const lease = await window.api.previewResources.acquire({
    source: 'packageAttachment',
    projectId,
    sessionId,
    path,
    maxBytes: limit
  })
  try {
    if (lease.size > limit) throw new Error('Resource exceeds the import limit.')
    const chunks: Uint8Array<ArrayBuffer>[] = []
    for (let begin = 0; begin < lease.size; begin += 1024 * 1024) {
      signal.throwIfAborted()
      const end = Math.min(begin + 1024 * 1024, lease.size)
      const { data } = await window.api.previewResources.readRange({
        resourceId: lease.id,
        begin,
        end
      })
      if (data.byteLength !== end - begin) throw new Error('Incomplete attachment.')
      chunks.push(new Uint8Array(data))
    }
    const blob = new Blob(chunks)
    if (kind === 'skill' && /\.m(?:d|arkdown)$/i.test(fileName)) {
      const { zipSync } = await import('fflate')
      const content = zipSync(
        { 'SKILL.md': new Uint8Array(await blob.arrayBuffer()) },
        { level: 0 }
      )
      return new File([new Uint8Array(content)], fileName + '.zip')
    }
    if (kind === 'connector' && /\.zip$/i.test(fileName)) {
      const { unzipSync } = await import('fflate')
      const files = Object.entries(
        unzipSync(new Uint8Array(await blob.arrayBuffer()), {
          filter: (entry) =>
            /^[^/\\:]+\.json$/i.test(entry.name) &&
            entry.originalSize <= CONNECTOR_TEMPLATE_MAX_BYTES
        })
      )
      if (files.length !== 1) throw new Error('Invalid Connector archive.')
      const [name, bytes] = files[0]
      return new File([new Uint8Array(bytes)], name)
    }
    return new File([blob], fileName)
  } finally {
    await window.api.previewResources.release({ resourceId: lease.id })
  }
}

export default function PackageResourceImportDialog({
  projectId,
  sessionId,
  path,
  fileName,
  kind,
  onClose
}: Attachment & { onClose: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  const [prepared, setPrepared] = useState<Prepared>()
  const [importBusy, setImportBusy] = useState(false)
  const [editorBusy, setEditorBusy] = useState(false)
  const [leaveState, setLeaveState] = useState<SettingsEditorLeaveState | null>(null)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const [connectorView, setConnectorView] = useState<ConnectorsView>()
  const [specialistView, setSpecialistView] = useState<SpecialistsView>({ kind: 'import' })

  const leaveOpener = useRef<HTMLElement | null>(null)
  const busy = importBusy || editorBusy || Boolean(leaveState?.busy)
  const requestClose = (): void => {
    if (busy) return
    if (leaveState?.dirty) {
      leaveOpener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null
      setConfirmDiscard(true)
    } else onClose()
  }

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let candidateToken: string | undefined
    async function prepare(): Promise<void> {
      const file = await readAttachment({ projectId, sessionId, path, fileName, kind }, signal)
      signal.throwIfAborted()
      if (kind === 'skill') {
        setPrepared({ kind, file })
      } else if (kind === 'connector') {
        const selection = await window.api.settings.selectCustomServerTemplate({
          fileName: file.name,
          contents: await file.text()
        })
        if (!signal.aborted && !selection.cancelled) setPrepared({ kind, selection })
        else if (!signal.aborted) setFailed(true)
      } else {
        const preview = await uploadSpecialistZip(file, signal, () => {})
        if (signal.aborted) {
          await window.api.specialist.cancelPackage({ candidateToken: preview.candidateToken })
          return
        }
        candidateToken = preview.candidateToken
        useSpecialistStore.setState({ packagePreview: preview })
        setPrepared({ kind })
      }
    }
    void prepare().catch(() => {
      if (!signal.aborted) setFailed(true)
    })
    return () => {
      controller.abort()
      if (
        candidateToken &&
        useSpecialistStore.getState().packagePreview?.candidateToken === candidateToken
      ) {
        useSpecialistStore.setState({ packagePreview: undefined })
        void window.api.specialist.cancelPackage({ candidateToken }).catch(() => undefined)
      }
    }
  }, [projectId, sessionId, path, fileName, kind, retry])

  function retryAttachment(): void {
    setFailed(false)
    setPrepared(undefined)
    setRetry((value) => value + 1)
  }

  return (
    <SettingsEditorActionsProvider target={{ container: null, onBusyChange: setEditorBusy }}>
      <WorkflowDialogFrame
        title={t('Import')}
        description={fileName}
        busy={busy}
        onClose={requestClose}
        footer={null}
      >
        <div className="min-h-0 overflow-y-auto">
          {failed ? (
            <div className="space-y-2 p-4">
              <ErrorNotice
                inline
                tone="amber"
                role="alert"
                description={t('Unable to read the selected content file.')}
              />
              <Button size="sm" variant="secondary" onClick={retryAttachment}>
                {t('Retry')}
              </Button>
            </div>
          ) : !prepared ? (
            <p role="status" className="p-4 text-sm text-muted-foreground">
              {t('Loading…')}
            </p>
          ) : prepared.kind === 'skill' ? (
            <SkillUploadView
              attachmentFile={prepared.file}
              onImportBusyChange={setImportBusy}
              onUploaded={onClose}
            />
          ) : prepared.kind === 'specialist' ? (
            <SpecialistsPanel
              onImportBusyChange={setImportBusy}
              view={specialistView}
              onPreviewAttachmentAgain={retryAttachment}
              onNavigate={(view) => (view.kind === 'list' ? onClose() : setSpecialistView(view))}
            />
          ) : connectorView ? (
            <ConnectorResourcePanel
              view={connectorView}
              onCancel={requestClose}
              onLeaveStateChange={setLeaveState}
              onNavigate={(view) => (view.kind === 'list' ? onClose() : setConnectorView(view))}
            />
          ) : (
            <ConnectorImportView
              initialSelection={prepared.selection}
              onViewExisting={(name) => {
                useNavigationStore.getState().openResourceCenter(
                  'user',
                  {
                    resource: 'connectors',
                    view: { kind: 'detail', id: name }
                  },
                  onClose
                )
              }}
              onCancel={onClose}
              onUse={(template) =>
                setConnectorView({
                  kind: 'add',
                  transport: template.transport === 'stdio' ? 'local' : 'remote',
                  template
                })
              }
            />
          )}
        </div>
        <ConfirmActionDialog
          open={confirmDiscard}
          onCloseAutoFocus={(event) => {
            const opener = leaveOpener.current
            leaveOpener.current = null
            if (opener?.isConnected) {
              event.preventDefault()
              opener.focus({ preventScroll: true })
            }
          }}
          title={t('Discard unsaved changes?')}
          description={t('Your changes have not been saved. Discard them and leave the editor?')}
          confirmLabel={t('Discard changes')}
          cancelLabel={t('Keep editing')}
          onCancel={() => setConfirmDiscard(false)}
          onConfirm={onClose}
        />
      </WorkflowDialogFrame>
    </SettingsEditorActionsProvider>
  )
}
