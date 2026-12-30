import { FocusScope } from '@radix-ui/react-focus-scope'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { RemoveScroll } from 'react-remove-scroll'
import * as Dialog from '@/components/ui/dialog'

import { dialogOverlayClassName, dialogPanelClassName } from '@/components/ui/dialog-chrome'
import { STREAMDOWN_FULLSCREEN_SELECTOR } from '@/components/streamdown/dom-selectors'
import { useRetainedDialogValue } from '@/components/ui/use-retained-dialog-value'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import { dialogPreviewGuardScope } from '@/stores/preview-leave-guard'

import { PreviewFileSurface, type PreviewFileSurfaceHandle } from './PreviewFileSurface'
import type { PreviewInteractionPort } from './previews/preview-types'

type FilePreviewDialogProps = PreviewInteractionPort & {
  item: PreviewFileItem | undefined
  onClose: (skipGuard?: boolean) => void
  onItemChange?: (item: PreviewFileItem, skipGuard?: boolean) => void
  allowAddToChat?: boolean
  allowReadingContext?: boolean
  onReadWithAgent?: (item: PreviewFileItem) => void
  onPdfContextError?: (message: string | null) => void
  onViewInContextNavigate?: () => void
  onFocusFallback?: () => void
}

const hasStreamdownFullscreen = (): boolean =>
  Boolean(document.querySelector(STREAMDOWN_FULLSCREEN_SELECTOR))

let backgroundIsolationCount = 0
let previousRootAriaHidden: string | null = null
let previousRootInert = false

const setBackgroundIsolation = (isolated: boolean): void => {
  const appRoot = document.getElementById('root')
  if (!appRoot) return

  if (isolated) {
    if (backgroundIsolationCount === 0) {
      previousRootAriaHidden = appRoot.getAttribute('aria-hidden')
      previousRootInert = Boolean(appRoot.inert)
      appRoot.setAttribute('aria-hidden', 'true')
      appRoot.inert = true
    }
    backgroundIsolationCount += 1
    return
  }

  backgroundIsolationCount = Math.max(0, backgroundIsolationCount - 1)
  if (backgroundIsolationCount > 0) return
  if (previousRootAriaHidden === null) appRoot.removeAttribute('aria-hidden')
  else appRoot.setAttribute('aria-hidden', previousRootAriaHidden)
  appRoot.inert = previousRootInert
}

// The dialog is deliberately transient: Files tiles and panel previews can open it without
// creating or removing a preview-workbench item.
const FilePreviewDialog = ({
  item,
  onClose,
  onItemChange,
  allowAddToChat,
  allowReadingContext = true,
  onReadWithAgent,
  onPdfContextError,
  onViewInContextNavigate,
  onFocusFallback,
  ...annotationPort
}: FilePreviewDialogProps): React.JSX.Element | null => {
  const { t } = useTranslation()
  const dialogItem = useRetainedDialogValue(item)
  const open = Boolean(item)
  const [hasNestedFullscreen, setHasNestedFullscreen] = useState(hasStreamdownFullscreen)
  const isBackgroundIsolatedRef = useRef(false)
  const returnFocusRef = useRef<HTMLElement | null>(null)
  const contentElementRef = useRef<HTMLDivElement | null>(null)
  const previewSurfaceRef = useRef<PreviewFileSurfaceHandle | null>(null)
  const requestClose = useCallback(
    (checkGuard = true): void => {
      if (checkGuard && previewSurfaceRef.current) {
        previewSurfaceRef.current.requestLeave(() => onClose(true))
        return
      }
      onClose(true)
    },
    [onClose]
  )

  const acquireBackgroundIsolation = useCallback((): void => {
    if (isBackgroundIsolatedRef.current) return
    setBackgroundIsolation(true)
    isBackgroundIsolatedRef.current = true
  }, [])

  const releaseBackgroundIsolation = useCallback((): void => {
    if (!isBackgroundIsolatedRef.current) return
    setBackgroundIsolation(false)
    isBackgroundIsolatedRef.current = false
  }, [])

  // Radix can unmount the portal without animationend when an exit animation is absent or
  // interrupted. Release the background lock at that boundary as well as after normal animation.
  const setContentRef = useCallback(
    (content: HTMLDivElement | null): void => {
      contentElementRef.current = content
      if (!content) releaseBackgroundIsolation()
    },
    [releaseBackgroundIsolation]
  )

  useEffect(() => {
    const observer = new MutationObserver(() => setHasNestedFullscreen(hasStreamdownFullscreen()))
    observer.observe(document.body, { childList: true })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (open) acquireBackgroundIsolation()
    else if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      releaseBackgroundIsolation()
    }
  }, [acquireBackgroundIsolation, open, releaseBackgroundIsolation])

  useEffect(() => releaseBackgroundIsolation, [releaseBackgroundIsolation])

  return (
    <Dialog.Root
      modal={false}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) requestClose(true)
      }}
    >
      <Dialog.Portal>
        <div
          aria-hidden="true"
          data-state={open ? 'open' : 'closed'}
          className={`${dialogOverlayClassName} z-[60]`}
        />
        {/* Own the top scroll lock when previewing over another modal (e.g. Settings).
            React capture also admits child portals; fullscreen content keeps its own boundary. */}
        <RemoveScroll
          ref={setContentRef}
          enabled={open}
          // The application body already hides overflow; only lock scroll events here.
          // Toggling the scrollbar stylesheet invalidates styles throughout the app.
          removeScrollBar={false}
          allowPinchZoom
          noIsolation={hasNestedFullscreen}
          forwardProps
        >
          <Dialog.Content
            data-slot="file-preview-dialog"
            aria-describedby={undefined}
            aria-modal="true"
            onCloseAutoFocus={(event) => event.preventDefault()}
            // The inner FocusScope owns mount focus; without this the outer scope races it to the
            // first header button.
            onOpenAutoFocus={(event) => event.preventDefault()}
            onEscapeKeyDown={(event) => {
              // Radix handles Escape at document capture, before the PDF tool's
              // bubbling handler can exit its mode. Preserve that inner action.
              if (
                event.target instanceof Element &&
                event.target.closest(
                  '[data-pdf-tool-active="true"], [data-preview-escape-boundary]'
                )
              ) {
                event.preventDefault()
              }
            }}
            onInteractOutside={(event) => event.preventDefault()}
            onAnimationEnd={(event) => {
              if (!open && event.target === event.currentTarget) releaseBackgroundIsolation()
            }}
            className={dialogPanelClassName(
              'z-[60] box-border flex h-[90vh] w-[90vw] max-h-[calc(100svh-2rem)] max-w-[calc(100vw-2rem)] min-h-0 min-w-0 overflow-hidden overscroll-contain p-0'
            )}
          >
            <Dialog.Title className="sr-only">
              {dialogItem ? t('Preview {{title}}', { title: dialogItem.title }) : t('File preview')}
            </Dialog.Title>
            <FocusScope
              asChild
              loop
              trapped={!(open && hasNestedFullscreen)}
              onMountAutoFocus={(event) => {
                returnFocusRef.current =
                  document.activeElement instanceof HTMLElement ? document.activeElement : null
                // Open with nothing selected: an auto-focused header button shows a focus ring and
                // its tooltip, and the first Escape dies on that control instead of closing the
                // dialog. Focus the dialog shell (tabIndex -1 via the outer FocusScope) instead.
                event.preventDefault()
                contentElementRef.current?.focus()
              }}
              onUnmountAutoFocus={(event) => {
                releaseBackgroundIsolation()
                const trigger = returnFocusRef.current
                if (
                  !trigger?.isConnected ||
                  trigger.matches(':disabled, [inert], [aria-disabled="true"]')
                ) {
                  if (onFocusFallback) {
                    event.preventDefault()
                    onFocusFallback()
                  }
                }
              }}
            >
              <div className="flex size-full min-h-0 min-w-0 overflow-hidden">
                {dialogItem ? (
                  <PreviewFileSurface
                    ref={previewSurfaceRef}
                    item={dialogItem}
                    onClose={() => requestClose(false)}
                    {...(onItemChange
                      ? {
                          onItemChange: (nextItem: PreviewFileItem) => onItemChange(nextItem, true)
                        }
                      : {})}
                    provenanceEntry="trailing"
                    // The modal overlays the conversation panel, so a View in context navigation must
                    // also close the dialog for the switched session to become visible.
                    onViewInContextNavigate={onViewInContextNavigate ?? onClose}
                    allowAddToChat={allowAddToChat}
                    allowReadingContext={allowReadingContext}
                    onReadWithAgent={onReadWithAgent}
                    onPdfContextError={onPdfContextError}
                    tooltipClassName="z-[70]"
                    actionMenuContentClassName="z-[70]"
                    leaveGuardScope={dialogPreviewGuardScope(dialogItem.projectId, dialogItem.id)}
                    retryResolutionEnabled={open}
                    {...annotationPort}
                    imageEditPresentation="dialog"
                  />
                ) : null}
              </div>
            </FocusScope>
          </Dialog.Content>
        </RemoveScroll>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

export { FilePreviewDialog }
