import { PackageAttachmentResizeHandle } from '@/components/PackageAttachmentResizeHandle'
import { useMemo, useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, Files, Folder, Link2, Paperclip, Plug, ScrollText, Users } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { packageAttachmentDescription } from '@/lib/package-attachment-description'
import { cn } from '@/lib/utils'
import {
  getPackageIntroduction,
  getPackageIntroductionFormat,
  packageResourceKey,
  type PackageAttachmentIndex,
  type PackageResource
} from '../../../../shared/package-attachment'
import { formatPackageBytes } from '../../../../shared/session-package'
import { ExtensionPreservingFileName } from './ExtensionPreservingFileName'
import { FileTypeIcon } from './file-type-icon'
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
type ListSizing = 'fit' | { clippedHeight: number }

const listHeightLimit = (contentHeight: number): number =>
  Math.min(contentHeight, MAX_LIST_HEIGHT, Math.floor(window.innerHeight * 0.6))

function AttachmentGroup({
  name,
  icon,
  children,
  onToggle,
  count,
  className,
  layout = 'grid'
}: {
  name: string
  icon: React.ReactNode
  children: React.ReactNode
  onToggle?: () => void
  count?: number
  className?: string
  layout?: keyof typeof attachmentLists
}): React.JSX.Element {
  const listId = useId()
  const [expanded, setExpanded] = useState(true)
  const guide = count !== undefined
  const Heading = layout === 'directory' ? 'h4' : 'h3'
  const stickyHeading = guide && layout !== 'directory'
  return (
    <li
      className={cn(
        'min-w-0',
        layout === 'directory'
          ? 'col-span-full'
          : guide
            ? 'rounded-xl bg-bg-200 pb-1.5 *:px-1.5 @md/attachments:pb-2 @md/attachments:*:px-2'
            : 'rounded-lg bg-primary/8',
        className
      )}
    >
      {/* Mask the scrolling card behind the rounded corners of its pinned heading. */}
      <Heading
        className={
          stickyHeading
            ? cn(
                'sticky top-0 z-10 -mb-1 bg-bg-000 pt-1.5 pb-1 in-[[aria-modal=true]]:bg-card @md/attachments:pt-2',
                'before:absolute before:inset-0 before:-z-10 before:rounded-t-xl before:bg-bg-200'
              )
            : undefined
        }
      >
        <button
          type="button"
          aria-label={guide ? name : undefined}
          aria-expanded={expanded}
          aria-controls={listId}
          className={cn(
            'group flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-start text-sm font-semibold text-foreground hover:bg-primary/10 focus-visible:keyboard-focus focus-visible:-outline-offset-2',
            guide && 'min-h-9 hover:bg-foreground/5',
            guide &&
              layout === 'directory' &&
              'min-h-8 text-[13px] font-medium text-muted-foreground'
          )}
          onClick={() => {
            onToggle?.()
            setExpanded((value) => !value)
          }}
        >
          {icon}
          <span className={cn('min-w-0 [overflow-wrap:anywhere]', !guide && 'flex-1')}>{name}</span>
          {guide && (
            <span
              aria-hidden="true"
              className={cn(
                'text-[11px] font-medium text-muted-foreground tabular-nums',
                layout !== 'directory' && 'me-auto rounded-full bg-bg-200 px-1.5 dark:bg-bg-300'
              )}
            >
              {count}
            </span>
          )}
          <ChevronDown
            className={cn(
              'size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none',
              guide ? 'group-aria-[expanded=false]:-rotate-90' : 'group-aria-expanded:rotate-180'
            )}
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
          <ul
            className={
              guide
                ? cn('space-y-0.5', layout === 'directory' ? 'ps-4 @md/attachments:ps-6' : 'pt-1')
                : cn(attachmentLists[layout], layout !== 'directory' && 'px-2 pb-1')
            }
          >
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

type AttachmentFile = PackageAttachmentIndex['files'][number]

// Home and the workspace use the same file order, category tree and resource grouping.
export function PackageAttachmentContents({
  index,
  inline,
  guide
}: {
  index: PackageAttachmentIndex
} & (
  | {
      inline: {
        syncClippedHeight: () => void
        selectedKey?: string
        onOpenFile: (file: AttachmentFile) => void
        onOpenReference: (resource: PackageResource) => void
      }
      guide?: never
    }
  | {
      inline?: never
      guide: {
        renderFile: (file: AttachmentFile) => React.JSX.Element
        renderReference: (resource: PackageResource) => React.JSX.Element
      }
    }
)): React.JSX.Element {
  const { t } = useTranslation()
  const { note, files, folders, byCategory, resources, references } = useMemo(() => {
    const note = getPackageIntroduction(index)
    const resources = Map.groupBy(index.files, (file) => file.resource?.kind)
    const files = (resources.get(undefined) ?? []).filter((file) => file !== note)
    return {
      note,
      files,
      resources,
      byCategory: Map.groupBy(files, (file) => file.categoryId),
      folders: Map.groupBy(index.categories ?? [], (folder) => folder.parentId),
      references: Map.groupBy(index.resourceReferences ?? [], (resource) => resource.kind)
    }
  }, [index])
  const uncategorized = byCategory.get(null) ?? []
  const resourceGroups = (
    [
      { kind: 'skill', name: t('Skills'), icon: ScrollText },
      { kind: 'connector', name: t('Connectors'), icon: Plug },
      { kind: 'specialist', name: t('Specialists'), icon: Users }
    ] as const
  )
    .map((group) => ({
      ...group,
      packaged: resources.get(group.kind) ?? [],
      linked: references.get(group.kind) ?? []
    }))
    .filter(({ packaged, linked }) => packaged.length || linked.length)

  const renderFile = (file: PackageAttachmentIndex['files'][number]): React.JSX.Element =>
    guide ? (
      guide.renderFile(file)
    ) : (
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
        selected={inline?.selectedKey === file.id}
        onOpen={() => inline?.onOpenFile(file)}
      />
    )
  const renderDirectories = (parentId?: string): React.JSX.Element[] =>
    (folders.get(parentId) ?? []).flatMap((category) => {
      const children = renderDirectories(category.id)
      const categoryFiles = byCategory.get(category.id) ?? []
      if (!children.length && !categoryFiles.length) return []
      return [
        <AttachmentGroup
          key={category.id}
          name={category.name}
          icon={
            <Folder
              className={cn('size-4 shrink-0', guide && 'text-warning-900')}
              aria-hidden="true"
            />
          }
          layout="directory"
          count={guide ? categoryFiles.length + children.length : undefined}
          onToggle={inline?.syncClippedHeight}
        >
          {children}
          {categoryFiles.map(renderFile)}
        </AttachmentGroup>
      ]
    })

  return (
    <ul
      className={guide ? 'flow-root space-y-2.5 @min-[500px]/attachments:space-y-3' : 'space-y-2'}
    >
      {inline && note && renderFile(note)}
      {files.length > 0 && (
        <AttachmentGroup
          name={t('Files')}
          icon={
            <Files className={cn('size-4 shrink-0', guide && 'text-primary')} aria-hidden="true" />
          }
          layout="files"
          count={guide ? files.length : undefined}
          onToggle={inline?.syncClippedHeight}
        >
          {renderDirectories()}
          {uncategorized.length > 0 && (
            <li>
              <ul className={guide ? 'space-y-0.5' : attachmentGrid}>
                {uncategorized.map((file) => renderFile(file))}
              </ul>
            </li>
          )}
        </AttachmentGroup>
      )}
      {resourceGroups.map(({ kind, name, icon: Icon, packaged, linked }, position) => {
        // Opposing floats let the third group follow the shorter column, even during collapse.
        // Keep the same DOM and keyboard order at every width.
        const columns = guide && resourceGroups.length > 1
        return (
          <AttachmentGroup
            key={kind}
            className={
              columns
                ? cn(
                    // Let the gutter absorb odd pixels to avoid seams around pinned corners.
                    '@min-[500px]/attachments:[--column:round(down,50%_-_0.375rem,1px)] @min-[500px]/attachments:w-(--column)',
                    position === 1
                      ? '@min-[500px]/attachments:float-end'
                      : '@min-[500px]/attachments:float-start',
                    position === 0 && '@min-[500px]/attachments:me-[calc(100%-2*var(--column))]'
                  )
                : undefined
            }
            count={guide ? packaged.length + linked.length : undefined}
            name={name}
            icon={
              <Icon className={cn('size-4 shrink-0', guide && 'text-primary')} aria-hidden="true" />
            }
            onToggle={inline?.syncClippedHeight}
          >
            {packaged.map((file) => renderFile(file))}
            {linked.map((resource) =>
              guide ? (
                guide.renderReference(resource)
              ) : (
                <AttachmentRow
                  key={packageResourceKey(resource)}
                  name={resource.name}
                  icon={
                    <Link2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  }
                  selected={inline?.selectedKey === packageResourceKey(resource)}
                  onOpen={() => inline?.onOpenReference(resource)}
                />
              )
            )}
          </AttachmentGroup>
        )
      })}
    </ul>
  )
}

export function PackageAttachmentBannerView({
  index,
  expanded,
  listId,
  triggerRef,
  onToggle,
  onOpenFile,
  onOpenReference,
  selectedKey,
  className
}: {
  index?: PackageAttachmentIndex | null
  expanded: boolean
  listId: string
  triggerRef?: React.Ref<HTMLButtonElement>
  onToggle: (event: React.MouseEvent<HTMLButtonElement>) => void
  onOpenFile: (file: AttachmentFile) => void
  onOpenReference: (resource: PackageResource) => void
  selectedKey?: string
  className?: string
}): React.JSX.Element {
  const { t } = useTranslation()
  const countId = useId()
  const listRef = useRef<HTMLDivElement>(null)
  const [sizing, setSizing] = useState<ListSizing>()
  const [listSize, setListSize] = useState({ height: 0, contentHeight: 0, max: 0 })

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
  }, [expanded, index])

  const resizeList = (height: number): void => {
    const list = listRef.current
    if (!list) return
    const contentHeight = list.scrollHeight
    const max = listHeightLimit(contentHeight)
    const nextHeight = Math.min(max, Math.max(MIN_LIST_HEIGHT, Math.round(height)))
    // Returning to the maximum follows the available space (or content for inline lists).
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
      : sizing
        ? Math.min(
            MAX_LIST_HEIGHT,
            Math.max(MIN_LIST_HEIGHT, listSize.contentHeight - sizing.clippedHeight)
          )
        : undefined
  const files = index?.files.filter((file) => !file.resource) ?? []
  const note = getPackageIntroduction(index)
  const resourceCount =
    (index?.files.length ?? 0) - files.length + (index?.resourceReferences?.length ?? 0)
  const title = t('Science package attachments')

  return (
    <section
      aria-label={title}
      className={cn('relative z-20 mx-auto w-full max-w-4xl shrink-0 px-4 pt-2', className)}
    >
      <div className="@container/attachments rounded-xl bg-primary/8 shadow-[0_4px_22px_-14px] shadow-foreground/28 transition-colors hover:bg-primary/12 motion-reduce:transition-none dark:shadow-foreground/17">
        <h2>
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
            heightLimit === undefined ? undefined : { maxHeight: `min(${heightLimit}px, 60dvh)` }
          }
          className="max-h-[min(12rem,30dvh)] overflow-y-auto overscroll-contain px-2 pb-2"
        >
          <p className="px-2.5 pb-2 text-xs leading-5 text-muted-foreground">
            {packageAttachmentDescription(t, note && getPackageIntroductionFormat(index))}
          </p>
          {index && (
            <PackageAttachmentContents
              index={index}
              inline={{ syncClippedHeight, selectedKey, onOpenFile, onOpenReference }}
            />
          )}
        </div>
        {expanded && listSize.max > MIN_LIST_HEIGHT && (
          <PackageAttachmentResizeHandle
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
