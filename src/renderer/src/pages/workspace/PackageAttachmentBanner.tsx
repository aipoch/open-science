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
  packageResourceKey,
  type PackageAttachmentIndex,
  type PackageResource
} from '../../../../shared/package-attachment'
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
    <li className={layout === 'directory' ? undefined : 'rounded-lg bg-primary/8'}>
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
  icon,
  onOpen,
  selected
}: {
  name: string
  icon: React.ReactNode
  onOpen: () => void
  selected?: boolean
}): React.JSX.Element {
  return (
    <li className="min-w-0">
      <button
        type="button"
        title={name}
        aria-current={selected || undefined}
        className="flex min-h-9 w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 text-start text-xs text-text-000 hover:bg-primary/10 aria-[current=true]:bg-primary/15 focus-visible:keyboard-focus focus-visible:-outline-offset-2 [@media(pointer:coarse)]:min-h-11"
        onClick={onOpen}
      >
        {icon}
        <span className="min-w-0 truncate">{name}</span>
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
  const resizeDrag = useRef<{ pointerId: number; y: number; height: number }>(null)
  const sessionKey = JSON.stringify([projectId, sessionId])
  const [sizing, setSizing] = useState<ListSizing | undefined>(() => {
    const rememberedHeight = rememberedListHeights.get(sessionKey)
    return typeof rememberedHeight === 'number' ? { height: rememberedHeight } : rememberedHeight
  })
  const [listSize, setListSize] = useState({ height: 0, contentHeight: 0, max: 0 })
  const { groups } = usePackageAttachments(projectId)
  const group = groups.find((candidate) => candidate.index.sessionId === sessionId)
  useLayoutEffect(() => {
    const list = listRef.current
    if (!list || !expanded) return
    const measure = (): void => {
      const height = list.clientHeight
      const contentHeight = list.scrollHeight
      const max = listHeightLimit(contentHeight)
      setListSize((current) =>
        current.height === height && current.contentHeight === contentHeight && current.max === max
          ? current
          : { height, contentHeight, max }
      )
    }
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    observer?.observe(list)
    for (const content of list.children) observer?.observe(content)
    window.addEventListener('resize', measure)
    measure()
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [expanded, group])

  useLayoutEffect(() => {
    const list = listRef.current
    if (!expanded || !sizing || !list || !listSize.height) return
    rememberedListHeights.set(
      sessionKey,
      sizing === 'fit' ? sizing : 'height' in sizing ? sizing.height : list.clientHeight
    )
  }, [expanded, listSize.height, sessionKey, sizing])

  const resizeList = (height: number): void => {
    const list = listRef.current
    if (!list) return
    const contentHeight = list.scrollHeight
    const max = listHeightLimit(contentHeight)
    const nextHeight = Math.min(max, Math.max(MIN_LIST_HEIGHT, Math.round(height)))
    // Reaching the end lets the list grow with newly expanded content.
    setSizing(nextHeight === max ? 'fit' : { clippedHeight: contentHeight - nextHeight })
  }

  const syncClippedHeight = (): void => {
    const list = listRef.current
    if (!list || !sizing || sizing === 'fit') return
    const clippedHeight = list.scrollHeight - list.clientHeight
    setSizing(clippedHeight ? { clippedHeight } : 'fit')
  }

  const heightLimit =
    sizing === 'fit'
      ? MAX_LIST_HEIGHT
      : sizing && 'clippedHeight' in sizing
        ? Math.min(
            MAX_LIST_HEIGHT,
            Math.max(MIN_LIST_HEIGHT, listSize.contentHeight - sizing.clippedHeight)
          )
        : sizing?.height
  if (!group || (!group.index.files.length && !group.index.resourceReferences?.length)) return null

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
      index={group.index}
      expanded={expanded}
      listId={listId}
      onToggle={() => setExpanded((value) => !value)}
      onToggleGroup={syncClippedHeight}
      onOpenFile={(file) => {
        openRequest.current += 1
        setUnavailableReference(undefined)
        openPackageAttachment(group, file)
      }}
      onOpenReference={(resource) => void openReference(resource)}
      listProps={{
        ref: listRef,
        style: heightLimit === undefined ? undefined : { maxHeight: `min(${heightLimit}px, 60dvh)` }
      }}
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
      listFooter={
        listSize.max > MIN_LIST_HEIGHT ? (
          <div
            role="separator"
            tabIndex={0}
            aria-label={t('Resize attachments panel')}
            aria-orientation="horizontal"
            aria-controls={listId}
            aria-valuemin={Math.min(MIN_LIST_HEIGHT, listSize.height)}
            aria-valuemax={listSize.max}
            aria-valuenow={listSize.height}
            className="group mx-auto grid h-5 w-24 cursor-ns-resize touch-none select-none place-items-center rounded-full focus-visible:keyboard-focus [@media(pointer:coarse)]:h-11"
            onPointerDown={(event) => {
              if (!event.isPrimary || event.button !== 0 || !listRef.current) return
              event.currentTarget.setPointerCapture(event.pointerId)
              resizeDrag.current = {
                pointerId: event.pointerId,
                y: event.clientY,
                height: listRef.current.clientHeight
              }
            }}
            onPointerMove={(event) => {
              const drag = resizeDrag.current
              if (drag?.pointerId === event.pointerId) {
                resizeList(drag.height + event.clientY - drag.y)
              }
            }}
            onLostPointerCapture={(event) => {
              if (resizeDrag.current?.pointerId === event.pointerId) resizeDrag.current = null
            }}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
              event.preventDefault()
              resizeList(
                (listRef.current?.clientHeight ?? listSize.height) +
                  (event.key === 'ArrowDown' ? LIST_RESIZE_STEP : -LIST_RESIZE_STEP)
              )
            }}
          >
            <span
              aria-hidden="true"
              className="h-1 w-12 rounded-full bg-muted-foreground/40 group-hover:bg-muted-foreground group-focus-visible:bg-muted-foreground group-active:bg-foreground"
            />
          </div>
        ) : undefined
      }
    />
  )
}

type AttachmentFile = PackageAttachmentIndex['files'][number]

export function PackageAttachmentBannerView({
  index,
  expanded,
  listId,
  onToggle,
  onToggleGroup,
  onOpenFile,
  onOpenReference,
  selectedKey,
  listProps,
  listNotice,
  listFooter,
  className
}: {
  index?: PackageAttachmentIndex | null
  expanded: boolean
  listId: string
  onToggle: (event: React.MouseEvent<HTMLButtonElement>) => void
  onToggleGroup?: () => void
  onOpenFile: (file: AttachmentFile) => void
  onOpenReference: (resource: PackageResource) => void
  selectedKey?: string
  listProps?: Pick<React.ComponentPropsWithRef<'div'>, 'ref' | 'style'>
  listNotice?: React.ReactNode
  listFooter?: React.ReactNode
  className?: string
}): React.JSX.Element {
  const { t } = useTranslation()
  const countId = useId()
  const files = index?.files.filter((file) => !file.resource) ?? []
  const note = files.find((file) => file.name === 'attachment.md')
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
      name={file.resource?.name ?? file.originalName}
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

  return (
    <section
      aria-label={title}
      className={cn('relative z-20 mx-auto w-full max-w-4xl shrink-0 px-4 pt-2', className)}
    >
      <div className="@container/attachments rounded-xl bg-primary/8 shadow-[0_4px_22px_-14px] shadow-foreground/28 transition-colors hover:bg-primary/12 motion-reduce:transition-none dark:shadow-foreground/17">
        <h2>
          <button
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
          {...listProps}
          className="max-h-[min(12rem,30dvh)] overflow-y-auto overscroll-contain px-2 pb-2"
        >
          <p className="px-2.5 pb-2 text-xs leading-5 text-muted-foreground">
            {packageAttachmentDescription(t, Boolean(note))}
          </p>
          {listNotice}
          <ul className="space-y-2">
            {note && renderFile(note)}
            {files.some((file) => file !== note) && (
              <AttachmentGroup
                name={t('Files')}
                icon={<Files className="size-4 shrink-0" aria-hidden="true" />}
                layout="files"
                onToggle={onToggleGroup}
              >
                {index?.categories.map(({ id, name }) => {
                  const categoryFiles = files.filter(
                    (file) => file !== note && file.categoryId === id
                  )
                  if (!categoryFiles.length) return null
                  return (
                    <AttachmentGroup
                      key={id}
                      name={name}
                      icon={<Folder className="size-4 shrink-0" aria-hidden="true" />}
                      layout="directory"
                      onToggle={onToggleGroup}
                    >
                      {categoryFiles.map((file) => renderFile(file))}
                    </AttachmentGroup>
                  )
                })}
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
                  onToggle={onToggleGroup}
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
        {expanded && listFooter}
      </div>
    </section>
  )
}
