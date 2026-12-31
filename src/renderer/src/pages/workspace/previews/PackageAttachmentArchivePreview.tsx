import { selectSkillManifests } from '@aipoch/skills/document'
import { useEffect, useMemo, useRef, useState, type FocusEvent } from 'react'
import {
  Check,
  ChevronRight,
  CircleAlert,
  Folder,
  FolderCheck,
  PanelLeft,
  Paperclip,
  Plug,
  ScrollText,
  Users
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Popover, PopoverPanel, PopoverTrigger } from '@/components/ui/popover'
import { ExtensionPreservingFileName } from '../ExtensionPreservingFileName'
import { useHorizontalScrollFade } from '../use-horizontal-scroll-fade'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import {
  packageAttachmentMemberPreviewPath,
  type PackageAttachmentPreview
} from '../../../../../shared/package-attachment'
import { FileTypeIcon } from '../file-type-icon'
import { createPreviewFileItem } from '../preview-file-item'
import { BrowserFileContext } from '@/components/browser/browser-file-context'
import { PreviewFileContent } from './PreviewFileContent'
import { PreviewErrorCard, PreviewLoadingContent } from './PreviewFallback'
import { PreviewRuntimeBoundary } from './preview-runtime'
import type { PackageAttachmentPreviewState } from './use-package-attachment-preview'

type Archive = Extract<PackageAttachmentPreview, { status: 'archive' }>
const resourceBadge = {
  skill: {
    label: 'Skill',
    icon: ScrollText,
    color: 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
  },
  connector: {
    label: 'Connector',
    icon: Plug,
    color: 'bg-violet-50 text-violet-800 dark:bg-violet-950 dark:text-violet-300'
  },
  specialist: {
    label: 'Specialist',
    icon: Users,
    color: 'bg-blue-50 text-blue-800 dark:bg-blue-950 dark:text-blue-300'
  }
} as const

export function PackageAttachmentPreviewStatus({
  preview
}: {
  preview: PackageAttachmentPreviewState
}): React.JSX.Element {
  const { t } = useTranslation()
  const statusRef = useHorizontalScrollFade<HTMLDivElement>({ wheel: true, observeContent: true })
  const badge = preview.kind && preview.kind !== 'html' && resourceBadge[preview.kind]
  const status =
    preview.status === 'archive'
      ? preview.reused
        ? t('Reused extracted files')
        : t('Extracted')
      : preview.status === 'loading'
        ? t('Extracting attachment…')
        : preview.status === 'invalid' || preview.status === 'error'
          ? t('Could not prepare attachment preview')
          : undefined
  const StatusIcon =
    preview.status === 'archive'
      ? preview.reused
        ? FolderCheck
        : Check
      : preview.status === 'loading'
        ? undefined
        : CircleAlert

  return (
    <div
      ref={statusRef}
      className="scroll-fade-x min-w-0 basis-full overflow-x-auto overscroll-x-contain rounded-sm [scrollbar-width:none] focus-visible:keyboard-focus focus-visible:-outline-offset-2"
    >
      <div className="flex w-max items-center gap-1.5 whitespace-nowrap">
        <Badge variant="secondary" className="bg-muted text-[11px] text-muted-foreground">
          <Paperclip aria-hidden="true" />
          {t('Session package attachment')}
        </Badge>
        {badge && (
          <Badge variant="secondary" className={`text-[11px] ${badge.color}`}>
            <badge.icon aria-hidden="true" />
            {t(badge.label)}
          </Badge>
        )}
        {status && (
          <span
            className="inline-flex shrink-0 items-center gap-1 border-s border-border ps-2 text-[11px] font-normal text-muted-foreground"
            role={preview.status === 'archive' ? 'status' : undefined}
          >
            {StatusIcon && <StatusIcon className="size-3 shrink-0" aria-hidden="true" />}
            {status}
          </span>
        )}
      </div>
    </div>
  )
}

type Member = Archive['members'][number]
type Directory = { folders: Map<string, Directory>; files: Member[] }

const createDirectory = (): Directory => ({ folders: new Map(), files: [] })

function groupMembers(members: Member[]): Directory {
  const root = createDirectory()
  for (const member of members) {
    let parent = root
    for (const name of member.path.split('/').slice(0, -1)) {
      let folder = parent.folders.get(name)
      if (!folder) {
        folder = createDirectory()
        parent.folders.set(name, folder)
      }
      parent = folder
    }
    parent.files.push(member)
  }
  return root
}

function guardTooltipFocus(event: FocusEvent<HTMLElement>): void {
  if (!event.currentTarget.matches(':focus-visible')) event.preventDefault()
}

type MemberListProps = {
  directory: Directory
  selected: string
  select: (member: Member) => void
  prefix: string
}

function ArchiveFolder({
  directory,
  selected,
  select,
  prefix: path,
  name
}: MemberListProps & { name: string }): React.JSX.Element {
  const [open, setOpen] = useState(() => selected.startsWith(path))
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <Tooltip>
        <TooltipTrigger asChild onFocus={guardTooltipFocus}>
          <summary className="flex h-8 cursor-pointer list-none items-center gap-1.5 rounded-md px-1.5 text-xs hover:bg-muted focus-visible:keyboard-focus focus-visible:-outline-offset-2 [&::-webkit-details-marker]:hidden [details[open]>&>svg:first-child]:rotate-90">
            <ChevronRight
              className="size-3.5 shrink-0 text-muted-foreground motion-safe:transition-transform"
              aria-hidden="true"
            />
            <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="truncate">{name}</span>
          </summary>
        </TooltipTrigger>
        <TooltipContent side="left" className="wrap-anywhere">
          {path}
        </TooltipContent>
      </Tooltip>
      {open && (
        <div className="ps-3">
          <ArchiveMemberList
            directory={directory}
            selected={selected}
            select={select}
            prefix={path}
          />
        </div>
      )}
    </details>
  )
}

function ArchiveMemberList({
  directory,
  selected,
  select,
  prefix
}: MemberListProps): React.JSX.Element {
  return (
    <ul className="min-w-0 space-y-0.5">
      {[...directory.folders.entries()].map(([name, folder]) => (
        <li key={name}>
          <ArchiveFolder
            directory={folder}
            name={name}
            prefix={prefix + name + '/'}
            selected={selected}
            select={select}
          />
        </li>
      ))}
      {directory.files.map((member) => {
        const name = member.path.slice(prefix.length)
        return (
          <li key={member.path}>
            <Tooltip>
              <TooltipTrigger asChild onFocus={guardTooltipFocus}>
                <Button
                  type="button"
                  variant="ghost"
                  aria-label={name}
                  aria-pressed={selected === member.path}
                  className="h-8 w-full min-w-0 justify-start gap-1.5 rounded-md px-1.5 ps-[26px] text-xs font-normal aria-pressed:bg-primary/10 aria-pressed:font-medium aria-pressed:text-primary focus-visible:-outline-offset-2"
                  onClick={() => select(member)}
                >
                  <FileTypeIcon
                    name={name}
                    className="size-3.5 border-0 bg-transparent p-0 text-current"
                  />
                  <ExtensionPreservingFileName name={name} keepEnding className="flex-1" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="left" className="wrap-anywhere">
                {member.path}
              </TooltipContent>
            </Tooltip>
          </li>
        )
      })}
    </ul>
  )
}

function ArchiveContent({
  item,
  archive
}: {
  item: PreviewFileItem
  archive: Archive
}): React.JSX.Element {
  const { t } = useTranslation()
  const container = useRef<HTMLDivElement>(null)
  const [wide, setWide] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [selected, setSelected] = useState(() =>
    archive.members.find(({ path }) => path === archive.entry)!
  )
  const directory = useMemo(() => groupMembers(archive.members), [archive.members])

  useEffect(() => {
    const element = container.current
    if (!element) return
    const measure = (): void => {
      const isWide = element.clientWidth >= 540
      setWide(isWide)
      if (isWide) setPopoverOpen(false)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const skillManifests = useMemo(
    () => new Set(selectSkillManifests(archive.members.map(({ path }) => path)).values()),
    [archive.members]
  )
  const path = packageAttachmentMemberPreviewPath(item.path, selected.path)
  const member = createPreviewFileItem({
    id: path,
    path,
    name: selected.path.split('/').at(-1)!,
    source: 'packageAttachment',
    projectId: item.projectId,
    sessionId: item.sessionId,
    size: selected.size
  })
  member.isPackageNote = false
  member.attachmentMember = skillManifests.has(selected.path) ? 'skillManifest' : 'file'

  const label = t('Files in archive')
  const files = (
    <>
      <div className="flex min-h-8 items-center justify-between gap-1 px-2 text-xs text-muted-foreground">
        <span className="font-medium">{label}</span>
        <span className="shrink-0 text-[11px] tabular-nums">
          {t('{{count}} files', {
            count: archive.members.length,
            defaultValue_one: '{{count}} file'
          })}
        </span>
      </div>
      <ArchiveMemberList
        prefix=""
        directory={directory}
        selected={selected.path}
        select={(entry) => {
          setSelected(entry)
          setPopoverOpen(false)
        }}
      />
    </>
  )
  const toggle = (
    <Button
      type="button"
      size="icon-xs"
      variant="ghost"
      aria-label={label}
      {...(wide
        ? { 'aria-expanded': sidebarOpen, onClick: () => setSidebarOpen(!sidebarOpen) }
        : {})}
    >
      <PanelLeft aria-hidden="true" />
    </Button>
  )
  return (
    <TooltipProvider>
      <div ref={container} className="relative flex size-full min-h-0 overflow-hidden">
        {wide && sidebarOpen && (
          <aside
            aria-label={label}
            className="scrollbar-auto-hide w-48 shrink-0 overflow-auto border-e border-border-300/50 bg-bg-10 p-1.5"
          >
            {files}
          </aside>
        )}
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border-300/50 px-2 text-xs text-muted-foreground">
            <Popover open={!wide && popoverOpen} onOpenChange={setPopoverOpen}>
              <Tooltip>
                <TooltipTrigger asChild onFocus={guardTooltipFocus}>
                  {wide ? toggle : <PopoverTrigger asChild>{toggle}</PopoverTrigger>}
                </TooltipTrigger>
                <TooltipContent>{label}</TooltipContent>
              </Tooltip>
              {!wide && (
                <PopoverPanel
                  layout="custom"
                  aria-label={label}
                  align="start"
                  onKeyDownCapture={(event) => {
                    // A focused row's tooltip may consume Escape before the popover.
                    if (event.key === 'Escape') setPopoverOpen(false)
                  }}
                  className="scrollbar-auto-hide max-h-[min(24rem,var(--radix-popover-content-available-height))] w-64 overflow-auto overscroll-contain p-1.5"
                >
                  {files}
                </PopoverPanel>
              )}
            </Popover>
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <FileTypeIcon name={member.name} />
                  <ExtensionPreservingFileName name={selected.path} keepEnding className="flex-1" />
                </span>
              </TooltipTrigger>
              <TooltipContent className="wrap-anywhere">{selected.path}</TooltipContent>
            </Tooltip>
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            <BrowserFileContext.Provider value={undefined}>
              <PreviewFileContent key={member.id} item={member} readOnly />
            </BrowserFileContext.Provider>
          </div>
        </div>
      </div>
    </TooltipProvider>
  )
}

export function PackageAttachmentArchivePreview({
  item,
  preview,
  retry
}: {
  item: PreviewFileItem
  preview: Exclude<PackageAttachmentPreviewState, { status: 'file' }>
  retry: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  if (preview.status === 'archive') return <ArchiveContent item={item} archive={preview} />
  return (
    <PreviewRuntimeBoundary item={item} onRetry={async () => retry()}>
      {preview.status === 'loading' ? (
        <PreviewLoadingContent title={t('Extracting attachment…')} />
      ) : (
        <PreviewErrorCard
          name={item.name}
          fallbackMessage={t('Could not prepare attachment preview')}
          error={preview.status === 'error' ? preview.error : undefined}
          retryable={preview.status === 'invalid' ? false : undefined}
        />
      )}
    </PreviewRuntimeBoundary>
  )
}
