import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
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
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import {
  packageAttachmentMemberPreviewPath,
  parsePackageAttachmentPreviewPath,
  type PackageAttachmentPreview,
  type PackageResourceKind
} from '../../../../../shared/package-attachment'
import { FileTypeIcon } from '../file-type-icon'
import { createPreviewFileItem } from '../preview-file-item'
import { getFileExtension } from '../preview-support'
import { PreviewFileContent } from './PreviewFileContent'
import { PreviewErrorCard, PreviewLoadingContent } from './PreviewFallback'
import { PreviewRuntimeBoundary } from './preview-runtime'

type Archive = Extract<PackageAttachmentPreview, { status: 'archive' }>
type Preview =
  PackageAttachmentPreview | { status: 'loading' | 'error'; kind?: PackageResourceKind }

export function usePackageAttachmentPreview(item: PreviewFileItem, enabled: boolean) {
  const { projectId, sessionId, path, source, name, packageAttachmentKind } = item
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ key: string; preview: Preview }>()
  const key =
    enabled && source === 'packageAttachment' && projectId
      ? JSON.stringify([projectId, sessionId, path, attempt])
      : undefined

  useEffect(() => {
    if (!key || !projectId) return
    const api = window.api?.packageAttachments
    if (!api?.preparePreview) return
    let active = true
    const prepare = async (): Promise<PackageAttachmentPreview> =>
      api.preparePreview({ projectId, sessionId, ...parsePackageAttachmentPreviewPath(path) })
    void prepare().then(
      (preview) => {
        if (active) setResult({ key, preview })
      },
      () => {
        if (active) setResult({ key, preview: { status: 'error', kind: packageAttachmentKind } })
      }
    )
    return () => {
      active = false
    }
  }, [key, packageAttachmentKind, path, projectId, sessionId])

  let preview: Preview | undefined
  if (key && window.api?.packageAttachments?.preparePreview) {
    preview =
      result?.key === key
        ? result.preview
        : {
            status: getFileExtension(name) === 'zip' ? 'loading' : 'file',
            kind: packageAttachmentKind
          }
  }
  return { preview, retry: () => setAttempt((value) => value + 1) }
}

const resourceBadge = {
  skill: {
    label: 'Skill',
    icon: ScrollText,
    color: 'bg-attachment-skill-surface text-attachment-skill-foreground'
  },
  connector: {
    label: 'Connector',
    icon: Plug,
    color: 'bg-attachment-connector-surface text-attachment-connector-foreground'
  },
  specialist: {
    label: 'Specialist',
    icon: Users,
    color: 'bg-attachment-specialist-surface text-attachment-specialist-foreground'
  }
} as const

export function PackageAttachmentPreviewStatus({
  preview
}: {
  preview: Preview
}): React.JSX.Element {
  const { t } = useTranslation()
  const badge = preview.kind && resourceBadge[preview.kind]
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
    <span className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5">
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
          className="inline-flex items-center gap-1 border-s border-border ps-2 text-[11px] font-normal text-muted-foreground"
          role={preview.status === 'archive' ? 'status' : undefined}
        >
          {StatusIcon && <StatusIcon className="size-3" aria-hidden="true" />}
          {status}
        </span>
      )}
    </span>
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

function ArchiveMemberList({
  directory,
  selected,
  select,
  prefix = ''
}: {
  directory: Directory
  selected: string
  select: (member: Member) => void
  prefix?: string
}): React.JSX.Element {
  const initialPath = useRef(selected)
  return (
    <ul className="min-w-0 space-y-0.5">
      {[...directory.folders.entries()].map(([name, folder]) => {
        const path = prefix + name + '/'
        return (
          <li key={path}>
            <details open={initialPath.current.startsWith(path) || undefined}>
              <summary
                className="cursor-pointer truncate rounded px-2 py-1.5 text-xs hover:bg-muted focus-visible:keyboard-focus"
                title={name}
              >
                <Folder className="mx-1 inline size-3.5" aria-hidden="true" />
                {name}
              </summary>
              <div className="ps-3">
                <ArchiveMemberList
                  directory={folder}
                  selected={selected}
                  select={select}
                  prefix={path}
                />
              </div>
            </details>
          </li>
        )
      })}
      {directory.files.map((member) => {
        const name = member.path.slice(prefix.length)
        return (
          <li key={member.path}>
            <Button
              type="button"
              variant="ghost"
              aria-pressed={selected === member.path}
              className="h-7 w-full min-w-0 justify-start px-2 text-xs aria-pressed:bg-primary/10 aria-pressed:text-primary"
              title={member.path}
              onClick={() => select(member)}
            >
              <FileTypeIcon name={name} />
              <span className="truncate">{name}</span>
            </Button>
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
  const toggle = useRef<HTMLButtonElement>(null)
  const [wide, setWide] = useState(false)
  const [directoryOpen, setDirectoryOpen] = useState<boolean>()
  const [selected, setSelected] = useState(() =>
    archive.members.find(({ path }) => path === archive.entry)!
  )
  const directory = useMemo(() => groupMembers(archive.members), [archive.members])

  useEffect(() => {
    const element = container.current
    if (!element) return
    const measure = () => setWide(element.clientWidth >= 540)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const open = directoryOpen ?? wide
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
  // Archive HTML is source code. The child has no persistent Tab or action bindings.
  if (member.format === 'html') member.format = 'code'

  return (
    <div ref={container} className="relative flex size-full min-h-0 overflow-hidden">
      {open && (
        <aside
          aria-label={t('Files in archive')}
          className={`w-44 shrink-0 overflow-auto border-e border-border bg-bg-10 p-1.5 ${wide ? '' : 'absolute inset-y-8 start-0 z-10 shadow-md'}`}
        >
          <div className="px-2 py-2 text-xs font-medium text-muted-foreground">
            {t('Files in archive')}
          </div>
          <ArchiveMemberList
            directory={directory}
            selected={selected.path}
            select={(entry) => {
              setSelected(entry)
              if (!wide) {
                setDirectoryOpen(false)
                toggle.current?.focus()
              }
            }}
          />
        </aside>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-2 text-xs text-muted-foreground">
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  ref={toggle}
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={t('Files in archive')}
                  aria-expanded={open}
                  onClick={() => setDirectoryOpen(!open)}
                >
                  <PanelLeft aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t('Files in archive')}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
          <FileTypeIcon name={member.name} />
          <span className="truncate" title={selected.path}>
            {selected.path}
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          <PreviewFileContent key={member.id} item={member} readOnly />
        </div>
      </div>
    </div>
  )
}

export function PackageAttachmentArchivePreview({
  item,
  preview,
  retry
}: {
  item: PreviewFileItem
  preview: Exclude<Preview, { status: 'file' }>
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
          retryable
        />
      )}
    </PreviewRuntimeBoundary>
  )
}
