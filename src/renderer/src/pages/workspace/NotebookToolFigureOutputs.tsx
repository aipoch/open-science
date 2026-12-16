/* Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V4 */
import { Maximize2, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import * as Dialog from '@/components/ui/dialog'

import { dialogOverlayClassName, dialogPanelClassName } from '@/components/ui/dialog-chrome'
import { useRetainedDialogValue } from '@/components/ui/use-retained-dialog-value'
import { Alert } from '@/components/ui/alert'
import { resolveProjectId } from '../../../../shared/project-scope'
import type { NotebookRunRecord, NotebookSessionReference } from '../../../../shared/notebook'

import {
  formatNotebookFigureFilename,
  resolveNotebookRunFigures,
  type NotebookRunFigure
} from './notebook-run-figures'
import { useNearViewport } from './previews/useNearViewport'

type NotebookToolFigureOutputsProps = {
  reference?: NotebookSessionReference
  run: NotebookRunRecord
}

type NotebookToolFigureOutputContentProps = NotebookToolFigureOutputsProps & {
  figures: NotebookRunFigure[]
}

type NotebookToolFigureCardProps = {
  reference?: NotebookSessionReference
  runId: string
  figure: NotebookRunFigure
  filename: string
  onOpen: (figure: NotebookRunFigure, trigger: HTMLButtonElement) => void
}

const NotebookToolFigureCard = ({
  reference,
  runId,
  figure,
  filename,
  onOpen
}: NotebookToolFigureCardProps): React.JSX.Element => {
  const { t } = useTranslation()
  const [setCardElement, isNearViewport] = useNearViewport<HTMLButtonElement>()

  const [loaded, setLoaded] = useState<string | null>()
  const requested = useRef(false)
  const { outputIndex, mimeType, payload: captured } = figure
  const sessionId = reference?.sessionId
  const projectId = reference && resolveProjectId(reference)
  const workspaceCwd = reference?.workspaceCwd
  useEffect(() => {
    if (!isNearViewport || captured !== undefined || loaded !== undefined || requested.current)
      return
    if (!sessionId || !projectId || workspaceCwd === undefined) return
    // A card is keyed to one figure. Let its read finish if it scrolls away and reuse it on return.
    requested.current = true
    void window.api.notebook
      .runFigure({ sessionId, projectId, workspaceCwd, runId, outputIndex, mimeType })
      .then(setLoaded, () => setLoaded(null))
  }, [
    isNearViewport,
    captured,
    loaded,
    sessionId,
    projectId,
    workspaceCwd,
    runId,
    outputIndex,
    mimeType
  ])
  const payload = captured ?? loaded
  if (payload === null)
    return (
      <Alert
        level="warning"
        variant="inline"
        description={t('Preview unavailable.')}
        actions={{
          primary: {
            label: t('Retry'),
            onClick: () => {
              requested.current = false
              setLoaded(undefined)
            }
          }
        }}
      />
    )
  return (
    <div className="rounded-2xl bg-bg-000 p-2 shadow-sm">
      <button
        ref={setCardElement}
        type="button"
        data-testid="notebook-tool-figure-button"
        className="group relative block w-fit max-w-full cursor-zoom-in overflow-hidden rounded-lg border border-border-200 bg-bg-000 text-left transition-[border-color,transform] duration-150 ease-out hover:border-border-300 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 active:translate-y-px disabled:cursor-not-allowed disabled:opacity-55 motion-reduce:transition-none motion-reduce:active:translate-y-0"
        aria-label={t('Preview {{name}}', { name: filename })}
        disabled={payload === undefined}
        onClick={(event) => onOpen({ ...figure, payload }, event.currentTarget)}
      >
        <span className="flex max-w-full items-center justify-center">
          {isNearViewport && payload !== undefined ? (
            <img
              data-testid="notebook-tool-figure-image"
              src={`data:${figure.mimeType};base64,${payload}`}
              alt={filename}
              className="block h-auto max-h-[300px] w-auto max-w-full object-contain"
              decoding="async"
              draggable={false}
            />
          ) : (
            <span className="flex h-36 w-60 max-w-full items-center justify-center bg-bg-100">
              {isNearViewport && (
                <span role="status" className="text-sm text-text-200">
                  {t('Loading image…')}
                </span>
              )}
            </span>
          )}
        </span>
        <span className="pointer-events-none absolute inset-x-0 bottom-0 flex items-end gap-2 bg-gradient-to-t from-black/55 to-transparent px-2 pb-1 pt-3.5 text-white opacity-0 transition-opacity duration-150 ease-out group-hover:opacity-100 group-focus-visible:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100">
          <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] leading-4">
            {filename}
          </span>
          <Maximize2 className="size-3 shrink-0" strokeWidth={2} aria-hidden="true" />
        </span>
      </button>
    </div>
  )
}

const NotebookToolFigureOutputContent = ({
  figures,
  run,
  reference
}: NotebookToolFigureOutputContentProps): React.JSX.Element => {
  const { t } = useTranslation()
  const [selectedFigure, setSelectedFigure] = useState<NotebookRunFigure>()
  const previewTriggerRef = useRef<HTMLButtonElement | null>(null)
  const dialogFigure = useRetainedDialogValue(selectedFigure)
  const selectedFilename = dialogFigure ? formatNotebookFigureFilename(dialogFigure, t) : undefined

  return (
    <>
      <div
        className="mx-1 mb-1.5 mt-1.5 space-y-2 md:ml-[30px]"
        data-testid="notebook-tool-figure-outputs"
      >
        {figures.map((figure) => {
          const filename = formatNotebookFigureFilename(figure, t)

          return (
            <NotebookToolFigureCard
              key={JSON.stringify([figure.key, figure.mimeType, reference?.workspaceCwd])}
              reference={reference}
              runId={run.runId}
              figure={figure}
              filename={filename}
              onOpen={(nextFigure, trigger) => {
                previewTriggerRef.current = trigger
                setSelectedFigure(nextFigure)
              }}
            />
          )
        })}
      </div>

      <Dialog.Root
        open={Boolean(selectedFigure)}
        onOpenChange={(open) => {
          if (!open) setSelectedFigure(undefined)
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay
            className={`${dialogOverlayClassName} z-[70] !bg-black/75 backdrop-blur-[1px]`}
          />
          <Dialog.Content
            aria-describedby={undefined}
            data-testid="notebook-figure-preview-dialog"
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              const trigger = previewTriggerRef.current
              previewTriggerRef.current = null
              if (trigger?.isConnected) trigger.focus()
            }}
            className={dialogPanelClassName(
              'z-[70] flex max-h-[94vh] w-[min(94vw,96rem)] max-w-none flex-col overflow-visible border-0 bg-transparent p-0 text-white shadow-none'
            )}
          >
            <Dialog.Title className="sr-only">
              {selectedFilename
                ? t('Preview {{name}}', { name: selectedFilename })
                : t('File preview')}
            </Dialog.Title>
            {dialogFigure ? (
              <figure className="min-h-0">
                <div className="relative flex max-h-[88vh] min-h-40 items-center justify-center overflow-hidden rounded-xl bg-bg-000 text-text-000 shadow-dialog">
                  <img
                    data-testid="notebook-figure-preview-image"
                    src={`data:${dialogFigure.mimeType};base64,${dialogFigure.payload}`}
                    alt={selectedFilename}
                    className="block max-h-[88vh] max-w-full object-contain"
                    draggable={false}
                  />
                  <Dialog.Close
                    type="button"
                    aria-label={t('Close preview')}
                    title={t('Close preview')}
                    className="absolute right-2 top-2 flex size-11 cursor-pointer items-center justify-center rounded-lg bg-black/65 text-white transition-colors duration-150 ease-out hover:bg-black/80 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-white/70 active:translate-y-px disabled:cursor-not-allowed disabled:opacity-55 motion-reduce:transition-none motion-reduce:active:translate-y-0"
                  >
                    <X className="size-5" strokeWidth={1.8} aria-hidden="true" />
                  </Dialog.Close>
                </div>
                <figcaption className="mt-3 flex min-w-0 items-center justify-center gap-2 px-2 font-mono text-[11px] text-white/75">
                  <span className="truncate text-white/90">{selectedFilename}</span>
                  <span aria-hidden="true">·</span>
                  <span className="shrink-0">{t('Esc to close')}</span>
                </figcaption>
              </figure>
            ) : null}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  )
}

// Replay can supply captured figures directly. Transcript projections carry only MIME descriptors.
const NotebookToolFigureOutputs = ({
  run,
  reference
}: NotebookToolFigureOutputsProps): React.JSX.Element | null => {
  const figures = resolveNotebookRunFigures(run, true)
  return figures.length > 0 ? (
    <NotebookToolFigureOutputContent run={run} reference={reference} figures={figures} />
  ) : null
}

export { NotebookToolFigureOutputs }
