import { PackageAttachmentResizeHandle } from '@/components/PackageAttachmentResizeHandle'
import { useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, Files, Folder, Link2, Paperclip, Plug, ScrollText, Users } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { ErrorNotice } from '@/components/error-notice'
import { packageAttachmentDescription } from '@/lib/package-attachment-description'
import { cn } from '@/lib/utils'
import {
  createProjectMarketplacePreviewItem,
  usePreviewWorkbenchStore
} from '@/stores/preview-workbench-store'
import {
  filterInactivePackageIntroduction,
  getPackageIntroduction,
  getPackageIntroductionFormat,
  packageResourceKey,
  type PackageAttachmentIndex,
  type PackageResource
} from '../../../../shared/package-attachment'
import { formatPackageBytes } from '../../../../shared/session-package'
import { ExtensionPreservingFileName } from './ExtensionPreservingFileName'
import { FileTypeIcon } from './file-type-icon'
import {
  openPackageAttachment,
  resolvePackageResourceIntent
} from '@/lib/package-attachments/package-attachment-actions'
import { usePackageAttachments } from '@/lib/package-attachments/use-package-attachments'

const attachmentGrid =
  'grid grid-cols-1 gap-x-2 @lg/attachments:grid-cols-2 @3xl/attachments:grid-cols-3'
const attachmentLists = {
  grid: attachmentGrid,
  files: 'space-y-1',
  directory: `${attachmentGrid} ms-4 border-s-2 border-foreground/55 ps-2`
}
const MIN_LIST_HEIGHT = 48
const MAX_LIST_HEIGHT = 480
const LIST_RESIZE_STEP = 24
type ListSizing = 'fit' | { height: number } | { clippedHeight: number }
const rememberedListHeights = new Map<string, number | 'fit'>()

const listHeightLimit = (contentHeight: number): number =>
  Math.min(contentHeight, MAX_LIST_HEIGHT, Math.floor(window.innerHeight * 0.6))

function AttachmentGroup({
  name,
  icon,
  children,
  onToggle,
  layout = 'grid'
}: {
  name: string
  icon: React.ReactNode
  children: React.ReactNode
  onToggle?: () => void
  layout?: keyof typeof attachmentLists
}): React.JSX.Element {
  const listId = useId()
  const [expanded, setExpanded] = useState(true)
  const Heading = layout === 'directory' ? 'h4' : 'h3'
  return (
    <li className={layout === 'directory' ? 'col-span-full min-w-0' : 'rounded-lg bg-primary/8'}>
      <Heading>
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={listId}
          className="group flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-start text-sm font-semibold text-foreground hover:bg-primary/10 focus-visible:keyboard-focus focus-visible:-outline-offset-2"
          onClick={() => {
            onToggle?.()
            setExpanded((value) => !value)
          }}
        >
          {icon}
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{name}</span>
          <ChevronDown
            className="size-3.5 shrink-0 text-muted-foreground transition-transform group-aria-expanded:rotate-180 motion-reduce:transition-none"
            aria-hidden="true"
          />
        </button>
      </Heading>
      <div
        id={listId}
        inert={!expanded}
        aria-hidden={!expanded}
        className={`grid transition-[grid-template-rows] duration-150 ease-out motion-reduce:transition-none ${expanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
      >
        <div className="min-h-0 overflow-hidden">
          <ul className={cn(attachmentLists[layout], layout !== 'directory' && 'px-2 pb-1')}>
            {children}
          </ul>
        </div>
      </div>
    </li>
  )
}

function AttachmentRow({
  name,
  size,
  icon,
  onOpen,
  selected
}: {
  name: string
  size?: number
  icon: React.ReactNode
  onOpen: () => void
  selected?: boolean
}): React.JSX.Element {
  const sizeId = useId()
  return (
    <li className="min-w-0">
      <button
        type="button"
        title={name}
        aria-label={name}
        aria-describedby={size === undefined ? undefined : sizeId}
        aria-current={selected || undefined}
        className="flex min-h-9 w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1 text-start text-xs text-text-000 hover:bg-primary/10 aria-[current=true]:bg-primary/15 focus-visible:keyboard-focus focus-visible:-outline-offset-2 [@media(pointer:coarse)]:min-h-11"
        onClick={onOpen}
      >
        {icon}
        {size === undefined ? (
          <span className="min-w-0 truncate">{name}</span>
        ) : (
          <span className="flex min-w-0 flex-1 flex-col">
            <ExtensionPreservingFileName name={name} keepEnding className="leading-4" />
            <span
              id={sizeId}
              className="truncate text-[11px] leading-tight text-text-300 tabular-nums"
            >
              {formatPackageBytes(size)}
            </span>
          </span>
        )}
      </button>
    </li>
  )
}

export function PackageAttachmentBanner({
  projectId,
  sessionId
}: {
  projectId: string
  sessionId: string
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const listId = useId()
  const [expanded, setExpanded] = useState(true)
  const listRef = useRef<HTMLDivElement>(null)
  const openRequest = useRef(0)
  const [unavailableReference, setUnavailableReference] = useState<string>()
  const { groups } = usePackageAttachments(projectId)
  const group = groups.find((candidate) => candidate.index.sessionId === sessionId)
  if (!group) return null
  const index = filterInactivePackageIntroduction(group.index)
  if (!index.files.length && !index.resourceReferences?.length) return null

  const openReference = async (resource: PackageResource): Promise<void> => {
    const request = ++openRequest.current
    const list = listRef.current
    setUnavailableReference(undefined)
    const intent = await resolvePackageResourceIntent(resource)
    if (listRef.current !== list || openRequest.current !== request) return
    if (!intent) {
      setUnavailableReference(resource.name)
      return
    }
    usePreviewWorkbenchStore
      .getState()
      .upsertAndActivateItem(createProjectMarketplacePreviewItem(intent))
  }

  return (
    <PackageAttachmentBannerView
      index={index}
      expanded={expanded}
      layout="workspace-overlay"
      listId={listId}
      listRef={listRef}
      rememberHeightFor={JSON.stringify([projectId, sessionId])}
      onToggle={() => setExpanded((value) => !value)}
      onOpenFile={(file) => {
        openRequest.current += 1
        setUnavailableReference(undefined)
        openPackageAttachment(group, file)
      }}
      onOpenReference={(resource) => void openReference(resource)}
      listNotice={
        unavailableReference && (
          <ErrorNotice
            className="mb-2"
            title={t('Unavailable')}
            description={unavailableReference}
            dismissButton={{
              label: t('Dismiss error'),
              onClick: () => setUnavailableReference(undefined)
            }}
          />
        )
      }
    />
  )
}

type AttachmentFile = PackageAttachmentIndex['files'][number]

export function PackageAttachmentBannerView({
  index,
  expanded,
  layout = 'inline',
  listId,
  listRef: externalListRef,
  rememberHeightFor,
  triggerRef,
  onToggle,
  onOpenFile,
  onOpenReference,
  selectedKey,
  listNotice,
  className
}: {
  index?: PackageAttachmentIndex | null
  expanded: boolean
  layout?: 'inline' | 'workspace-overlay'
  listId: string
  listRef?: React.RefObject<HTMLDivElement | null>
  triggerRef?: React.Ref<HTMLButtonElement>
  rememberHeightFor?: string
  onToggle: (event: React.MouseEvent<HTMLButtonElement>) => void
  onOpenFile: (file: AttachmentFile) => void
  onOpenReference: (resource: PackageResource) => void
  selectedKey?: string
  listNotice?: React.ReactNode
  className?: string
}): React.JSX.Element {
  const { t } = useTranslation()
  const countId = useId()
  const internalListRef = useRef<HTMLDivElement>(null)
  const listRef = externalListRef ?? internalListRef
  const overlay = layout === 'workspace-overlay'
  const sectionRef = useRef<HTMLElement>(null)
  const surfaceRef = useRef<HTMLDivElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const [sizing, setSizing] = useState<ListSizing | undefined>(() => {
    if (rememberHeightFor === undefined) return undefined
    const rememberedHeight = rememberedListHeights.get(rememberHeightFor)
    return typeof rememberedHeight === 'number' ? { height: rememberedHeight } : rememberedHeight
  })
  const [listSize, setListSize] = useState({ height: 0, contentHeight: 0, max: 0 })

  useLayoutEffect(() => {
    const section = sectionRef.current
    const heading = headingRef.current
    const scroller = section?.parentElement
    if (!overlay || !section || !heading || !scroller) return
    // Reserve only the title's space so the transcript stays readable even when collapsed.
    const measureHeading = (): void => {
      const height = heading.getBoundingClientRect().bottom - section.getBoundingClientRect().top
      scroller.style.setProperty('--package-attachment-heading-space', `${height}px`)
    }
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measureHeading)
    observer?.observe(heading)
    measureHeading()
    return () => {
      observer?.disconnect()
      scroller.style.removeProperty('--package-attachment-heading-space')
    }
  }, [overlay])

  useLayoutEffect(() => {
    const list = listRef.current
    if (!list || !expanded) return
    const section = sectionRef.current
    const surface = surfaceRef.current
    const measure = (): void => {
      const height = list.clientHeight
      const contentHeight = overlay ? 0 : list.scrollHeight
      const max =
        overlay && section && surface
          ? Math.max(
              0,
              Math.round(
                list.getBoundingClientRect().height +
                  section.getBoundingClientRect().bottom -
                  surface.getBoundingClientRect().bottom
              )
            )
          : listHeightLimit(contentHeight)
      setListSize((current) =>
        current.height === height && current.contentHeight === contentHeight && current.max === max
          ? current
          : { height, contentHeight, max }
      )
    }
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    observer?.observe(list)
    if (overlay && section && surface) {
      observer?.observe(section)
      observer?.observe(surface)
    } else {
      for (const content of list.children) observer?.observe(content)
    }
    window.addEventListener('resize', measure)
    measure()
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [expanded, index, listRef, overlay])

  useLayoutEffect(() => {
    if (!expanded || !sizing || !listSize.height || rememberHeightFor === undefined) return
    rememberedListHeights.set(
      rememberHeightFor,
      sizing === 'fit' ? sizing : 'height' in sizing ? sizing.height : listSize.height
    )
  }, [expanded, listSize.height, rememberHeightFor, sizing])

  const resizeList = (height: number): void => {
    const list = listRef.current
    if (!list) return
    const contentHeight = overlay ? 0 : list.scrollHeight
    const max = overlay ? listSize.max : listHeightLimit(contentHeight)
    const nextHeight = Math.min(max, Math.max(MIN_LIST_HEIGHT, Math.round(height)))
    // Returning to the maximum follows the available space (or content for inline lists).
    setSizing(
      nextHeight === max
        ? 'fit'
        : overlay
          ? { height: nextHeight }
          : { clippedHeight: contentHeight - nextHeight }
    )
  }

  const syncClippedHeight = (): void => {
    const list = listRef.current
    if (overlay || !list || !sizing || sizing === 'fit') return
    const clippedHeight = list.scrollHeight - list.clientHeight
    setSizing(clippedHeight ? { clippedHeight } : 'fit')
  }

  const fillOverlay = overlay && expanded && (!sizing || sizing === 'fit')
  const heightLimit = overlay
    ? sizing && typeof sizing === 'object' && 'height' in sizing
      ? sizing.height
      : undefined
    : sizing === 'fit'
      ? MAX_LIST_HEIGHT
      : sizing && 'clippedHeight' in sizing
        ? Math.min(
            MAX_LIST_HEIGHT,
            Math.max(MIN_LIST_HEIGHT, listSize.contentHeight - sizing.clippedHeight)
          )
        : sizing?.height
  const visibleIndex = index && filterInactivePackageIntroduction(index)
  const files = visibleIndex?.files.filter((file) => !file.resource) ?? []
  const note = getPackageIntroduction(visibleIndex)
  const resourceFiles = index?.files.filter((file) => file.resource) ?? []
  const references = index?.resourceReferences ?? []
  const resourceCount = resourceFiles.length + references.length
  const uncategorized = files.filter((file) => file !== note && file.categoryId === null)
  const resourceGroups = [
    { kind: 'skill', name: t('Skills'), icon: ScrollText },
    { kind: 'connector', name: t('Connectors'), icon: Plug },
    { kind: 'specialist', name: t('Specialists'), icon: Users }
  ]
  const title = t('Science package attachments')

  const renderFile = (file: PackageAttachmentIndex['files'][number]): React.JSX.Element => (
    <AttachmentRow
      key={file.id}
      name={file === note ? file.name : (file.resource?.name ?? file.originalName)}
      size={file.size}
      icon={
        <FileTypeIcon
          name={file.name}
          mimeType={file.mimeType}
          className="size-4 border-0 bg-transparent p-0"
        />
      }
      selected={selectedKey === file.id}
      onOpen={() => onOpenFile(file)}
    />
  )
  const renderDirectories = (parentId?: string): React.JSX.Element[] =>
    (index?.categories ?? []).flatMap((category) => {
      if (category.parentId !== parentId) return []
      const children = renderDirectories(category.id)
      const categoryFiles = files.filter((file) => file !== note && file.categoryId === category.id)
      if (!children.length && !categoryFiles.length) return []
      return [
        <AttachmentGroup
          key={category.id}
          name={category.name}
          icon={<Folder className="size-4 shrink-0" aria-hidden="true" />}
          layout="directory"
          onToggle={syncClippedHeight}
        >
          {children}
          {categoryFiles.map(renderFile)}
        </AttachmentGroup>
      ]
    })

  return (
    <section
      ref={sectionRef}
      aria-label={title}
      className={cn(
        'z-20 mx-auto w-full max-w-4xl shrink-0 px-4 pt-2',
        overlay
          ? 'pointer-events-none absolute inset-x-0 top-0 bottom-2 flex flex-col'
          : 'relative',
        className
      )}
    >
      <div
        ref={surfaceRef}
        className={cn(
          '@container/attachments rounded-xl shadow-[0_4px_22px_-14px] shadow-foreground/28 transition-colors motion-reduce:transition-none dark:shadow-foreground/17',
          overlay
            ? 'pointer-events-auto flex min-h-0 flex-col bg-[color-mix(in_oklab,var(--primary)_8%,var(--bg-10))] hover:bg-[color-mix(in_oklab,var(--primary)_12%,var(--bg-10))]'
            : 'bg-primary/8 hover:bg-primary/12',
          fillOverlay && 'grow'
        )}
      >
        <h2 ref={headingRef} className={overlay ? 'shrink-0' : undefined}>
          <button
            ref={triggerRef}
            type="button"
            className="group flex min-h-10 w-full cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2 text-start text-sm text-text-000 transition-colors hover:bg-primary/8 focus-visible:keyboard-focus focus-visible:-outline-offset-2 motion-reduce:transition-none [@media(pointer:coarse)]:min-h-11"
            aria-label={title}
            aria-describedby={countId}
            aria-expanded={expanded}
            aria-controls={listId}
            onClick={onToggle}
          >
            <Paperclip className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3">
              <span className="min-w-0 font-semibold [overflow-wrap:anywhere]">{title}</span>
              <span id={countId} className="text-xs text-muted-foreground tabular-nums">
                {[
                  files.length
                    ? t('{{count}} files', {
                        count: files.length,
                        defaultValue_one: '{{count}} file'
                      })
                    : '',
                  resourceCount
                    ? t('{{count}} resources', {
                        count: resourceCount,
                        defaultValue_one: '{{count}} resource'
                      })
                    : ''
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </span>
            <ChevronDown
              className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-aria-expanded:rotate-180 motion-reduce:transition-none"
              aria-hidden="true"
            />
          </button>
        </h2>
        <div
          id={listId}
          hidden={!expanded || (!files.length && !resourceCount)}
          ref={listRef}
          style={
            overlay
              ? { height: heightLimit }
              : heightLimit === undefined
                ? undefined
                : { maxHeight: `min(${heightLimit}px, 60dvh)` }
          }
          className={cn(
            overlay ? 'min-h-0' : 'max-h-[min(12rem,30dvh)]',
            fillOverlay && 'grow',
            'overflow-y-auto overscroll-contain px-2 pb-2'
          )}
        >
          <p className="px-2.5 pb-2 text-xs leading-5 text-muted-foreground">
            {packageAttachmentDescription(t, note && getPackageIntroductionFormat(index))}
          </p>
          {listNotice}
          <ul className="space-y-2">
            {note && renderFile(note)}
            {files.some((file) => file !== note) && (
              <AttachmentGroup
                name={t('Files')}
                icon={<Files className="size-4 shrink-0" aria-hidden="true" />}
                layout="files"
                onToggle={syncClippedHeight}
              >
                {renderDirectories()}
                {uncategorized.length > 0 && (
                  <li>
                    <ul className={attachmentGrid}>
                      {uncategorized.map((file) => renderFile(file))}
                    </ul>
                  </li>
                )}
              </AttachmentGroup>
            )}
            {resourceGroups.map(({ kind, name, icon: Icon }) => {
              const packaged = resourceFiles.filter((file) => file.resource?.kind === kind)
              const linked = references.filter((resource) => resource.kind === kind)
              if (!packaged.length && !linked.length) return null
              return (
                <AttachmentGroup
                  key={kind}
                  name={name}
                  icon={<Icon className="size-4 shrink-0" aria-hidden="true" />}
                  onToggle={syncClippedHeight}
                >
                  {packaged.map((file) => renderFile(file))}
                  {linked.map((resource) => (
                    <AttachmentRow
                      key={packageResourceKey(resource)}
                      name={resource.name}
                      icon={
                        <Link2
                          className="size-4 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                      }
                      selected={selectedKey === packageResourceKey(resource)}
                      onOpen={() => onOpenReference(resource)}
                    />
                  ))}
                </AttachmentGroup>
              )
            })}
          </ul>
        </div>
        {expanded && (overlay || listSize.max > MIN_LIST_HEIGHT) && (
          <PackageAttachmentResizeHandle
            className={overlay ? 'shrink-0' : undefined}
            controls={listId}
            min={Math.min(MIN_LIST_HEIGHT, listSize.height)}
            max={listSize.max}
            height={listSize.height}
            step={LIST_RESIZE_STEP}
            getHeight={() => listRef.current?.clientHeight ?? listSize.height}
            onResize={resizeList}
          />
        )}
      </div>
    </section>
  )
}
