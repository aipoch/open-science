import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { PackageDropOverlay } from './PackageDropOverlay'
import {
  isExternalFileDrag,
  isSciencePackage,
  ownsFileTarget,
  usePackageIntake,
  WorkspaceIntake
} from './use-package-intake'

type Feedback = 'package' | 'unknown' | 'both' | 'attach'

function accepts(root: HTMLElement, target: EventTarget | null): target is Element {
  if (!ownsFileTarget(root, target)) return false
  // The left resize handle sits outside the sidebar. Include the other divider and
  // the floating pane controls, which are siblings of the resizable group.
  return !target.closest('#left-panel, #left-panel + [data-slot="resizable-handle"]')
}

export function WorkspacePackageDropZone({
  projectId,
  projectName,
  canImport,
  children
}: {
  projectId: string
  projectName: string
  canImport: boolean
  children: ReactNode
}): React.JSX.Element {
  const { t } = useTranslation()
  const root = useRef<HTMLDivElement>(null)
  const surface = useRef<HTMLDivElement>(null)
  const intake = usePackageIntake(projectId, canImport)
  const {
    importAvailable,
    importEnabled,
    routeSciencePackage,
    rejectFolders,
    feedback,
    setNotice
  } = intake
  const [hover, setHover] = useState<Feedback>()
  const hovering = !!hover
  const visible = hovering || !!feedback
  useEffect(() => {
    if (!hovering) return
    document.body.style.setProperty('--browser-pointer-events', 'none')
    return () => {
      document.body.style.removeProperty('--browser-pointer-events')
    }
  }, [hovering])
  const fade = useRef<Animation | null>(null)
  const labels: Record<Feedback, string> = {
    package: t('Drop to import the Session package'),
    both: t('Drop files to attach or import a .science package'),
    attach: t('Drop files to attach'),
    unknown: t('You can import a .science package here')
  }

  // Keep the original panel group intact. The preview can extend past the shell's
  // right padding, and either pane can be collapsed.
  useLayoutEffect(() => {
    if (!visible) return
    const host = root.current!
    const layer = surface.current!
    const panes = Array.from(
      host.querySelectorAll<HTMLElement>('#main-content, #right-panel-resizable')
    )
    const update = (): void => {
      const rects = panes
        .map((pane) => pane.getBoundingClientRect())
        .filter((rect) => rect.width > 0)
      if (!rects.length) return
      const bounds = host.getBoundingClientRect()
      layer.style.left = Math.min(...rects.map((rect) => rect.left)) - bounds.left + 'px'
      layer.style.right = bounds.right - Math.max(...rects.map((rect) => rect.right)) + 'px'
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    panes.forEach((pane) => observer.observe(pane))
    observer.observe(host)
    return () => observer.disconnect()
  }, [visible])

  // One timeline keeps the current opacity when a drag changes direction.
  // Hold the final transparent frame until React commits the removal.
  useLayoutEffect(() => {
    const layer = surface.current
    if (
      !hovering ||
      !layer?.animate ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    )
      return
    const animation = layer.animate(
      { opacity: [0, 1] },
      {
        duration: 140,
        easing: 'ease-in-out',
        fill: 'both'
      }
    )
    fade.current = animation
    return () => {
      animation.onfinish = null
      animation.cancel()
      fade.current = null
    }
  }, [hovering])

  const over = useEffectEvent((target: Element, transfer?: DataTransfer) => {
    const attach = !!target.closest('[data-attachment-drop="true"]')
    // Protected native drags generally expose only "Files". MIME alone does not
    // distinguish a package from arbitrary data.
    const files = Array.from(transfer?.files ?? [])
    const knownPackage = files.length === 1 && isSciencePackage(files[0])
    const importing = importEnabled && (!files.length || knownPackage)
    const attaching = attach && !(importAvailable && files.some(isSciencePackage))
    if (transfer && (importing || attaching)) transfer.dropEffect = 'copy'
    else if (transfer && target.closest('[data-attachment-drop]')) transfer.dropEffect = 'none'
    if (importing || attaching) setNotice(undefined)
    if (!importing) setHover(attaching ? 'attach' : undefined)
    else if (knownPackage) setHover('package')
    else setHover(attaching ? 'both' : 'unknown')
  })

  const drop = useEffectEvent((event: DragEvent, changedProject: boolean) => {
    const transfer = event.dataTransfer!
    const files = Array.from(transfer.files)
    setNotice(undefined)
    // Let ordinary files reach their own conversation or tool. Only a package
    // consumes the event before nested editors have a chance to stage it.
    if (!importAvailable || !files.some(isSciencePackage)) return
    event.preventDefault()
    event.stopPropagation()
    if (changedProject || rejectFolders(transfer)) return
    routeSciencePackage(files, 'drop')
  })

  const dropFrame = useEffectEvent((list: FileList, folder: boolean) => {
    if (!importAvailable || rejectFolders(folder)) return
    const files = Array.from(list)
    if (files.some(isSciencePackage)) routeSciencePackage(files, 'drop')
    else if (importEnabled) setNotice(t('Only .science packages can be imported.'))
  })

  useEffect(() => {
    const host = root.current!
    let leaveFrame = 0
    let expiry = 0
    let destination: string | undefined
    const resetTimers = (): void => {
      cancelAnimationFrame(leaveFrame)
      window.clearTimeout(expiry)
    }
    const clear = (): void => {
      resetTimers()
      setHover(undefined)
      destination = undefined
    }
    const exit = (): void => {
      const animation = fade.current
      if (destination === undefined || animation?.onfinish) return
      // Reversing at time zero would rewind to the fully visible end.
      if (
        !animation?.currentTime ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ) {
        clear()
        return
      }
      animation.onfinish = clear
      animation.reverse()
    }
    // External drags have no local dragend. Some Chromium cancellations also
    // omit dragleave. Active drags refresh this fallback on every dragover.
    const track = (): boolean => {
      resetTimers()
      const animation = fade.current
      if (animation?.onfinish) {
        animation.onfinish = null
        // reverse() would restart from zero if we returned before the first exit frame.
        animation.playbackRate = 1
      }
      expiry = window.setTimeout(exit, 2000)
      destination ??= host.dataset.workspaceDrop
      return destination === host.dataset.workspaceDrop
    }
    const handle = (event: DragEvent): void => {
      const transfer = event.dataTransfer
      if (!transfer || !isExternalFileDrag(transfer) || !accepts(host, event.target)) {
        if (event.type === 'drop') clear()
        else exit()
        return
      }
      if (event.type === 'drop') {
        const changedProject =
          destination !== undefined && destination !== host.dataset.workspaceDrop
        clear()
        drop(event, changedProject)
        return
      }
      if (!track()) {
        setHover(undefined)
        return
      }
      event.preventDefault()
      over(event.target, transfer)
    }
    const leave = (event: DragEvent): void => {
      if (accepts(host, event.relatedTarget)) return
      cancelAnimationFrame(leaveFrame)
      leaveFrame = requestAnimationFrame(exit)
    }
    const escape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && destination !== undefined) clear()
    }
    // Sandboxed introductions cannot bubble drag events. Only their private
    // port can forward a browser FileList. Recheck the physical pane and project.
    const frameDrag = (event: Event): void => {
      if (!(event instanceof CustomEvent) || !(event.target instanceof HTMLIFrameElement)) return
      const { phase, files, folder, types } = event.detail
      if (!accepts(host, event.target) || !isExternalFileDrag({ types })) return
      if (phase === 'dragleave') {
        cancelAnimationFrame(leaveFrame)
        leaveFrame = requestAnimationFrame(exit)
      } else if (phase === 'dragenter' || phase === 'dragover') {
        if (track()) over(event.target)
      } else if (phase === 'drop') {
        const current = destination === host.dataset.workspaceDrop
        clear()
        if (current && files instanceof FileList) dropFrame(files, folder === true)
      }
    }
    const controller = new AbortController()
    const options = { capture: true, signal: controller.signal }
    // Use the physical destination. Tab bodies and strips are portaled and can
    // belong to a different React subtree from the pane under the cursor.
    document.addEventListener('dragenter', handle, options)
    document.addEventListener('dragover', handle, options)
    document.addEventListener('drop', handle, options)
    document.addEventListener('dragleave', leave, options)
    document.addEventListener('dragend', clear, options)
    document.addEventListener('keydown', escape, options)
    document.addEventListener('visibilitychange', clear, options)
    window.addEventListener('blur', clear, options)
    host.addEventListener(
      'package-guest-drag',
      (event) => {
        if (accepts(host, event.target) && track()) over(event.target)
      },
      options
    )
    host.addEventListener('package-frame-drag', frameDrag, options)
    return () => {
      controller.abort()
      resetTimers()
    }
  }, [])

  return (
    <div
      ref={root}
      data-workspace-drop={projectId}
      data-file-drag={hovering || undefined}
      className={
        hover
          ? 'relative flex h-full min-w-0 [&_iframe:not([data-package-introduction])]:pointer-events-none [&_webview]:pointer-events-none'
          : 'relative flex h-full min-w-0'
      }
      onDrop={(event) => {
        if (
          event.defaultPrevented ||
          !importEnabled ||
          !accepts(event.currentTarget, event.target) ||
          !isExternalFileDrag(event.dataTransfer)
        )
          return
        event.preventDefault()
        if (!rejectFolders(event.dataTransfer))
          setNotice(t('Only .science packages can be imported.'))
      }}
    >
      <WorkspaceIntake.Provider value={intake}>{children}</WorkspaceIntake.Provider>
      {visible && (
        <div ref={surface} className="pointer-events-none absolute inset-0 z-40">
          {hover && (
            <PackageDropOverlay
              projectName={hover === 'attach' ? undefined : projectName}
              label={labels[hover]}
            />
          )}
          {feedback}
        </div>
      )}
    </div>
  )
}
