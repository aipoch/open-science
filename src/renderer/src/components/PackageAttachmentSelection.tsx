import {
  ChevronDown,
  CircleHelp,
  CodeXml,
  Eye,
  Folder,
  FolderInput,
  FolderPlus,
  Paperclip,
  Pencil,
  Trash2,
  Upload
} from 'lucide-react'
import { Tabs, ToggleGroup } from 'radix-ui'
import { redactSensitiveText } from '@aipoch/diagnostics'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from './ui/button'
import {
  dialogSectionChevronClassName,
  dialogSectionClassName,
  dialogSectionTriggerClassName
} from './ui/dialog-chrome'
import { Input } from './ui/input'
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from './ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger } from './ui/select'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './ui/tooltip'
import { FieldHelp } from './FieldHelp'
import { ErrorNotice } from './error-notice'
import { PackageAttachmentResourceTab } from './PackageAttachmentResourceTab'
import {
  attachmentItemContentClassName,
  attachmentItemRowClassName,
  PackageAttachmentRowText
} from './PackageAttachmentRow'
import { PackageNoteEditor } from './PackageNoteEditor'
import { PackageNoteMarkdown } from './PackageNoteMarkdown'
import { InlineNotice } from './ui/inline-notice'
import { packageAttachmentDescription } from '@/lib/package-attachment-description'
import { stageUploadFile } from '@/lib/upload-transfer'
import { cn } from '@/lib/utils'
import { FileTypeIcon } from '@/pages/workspace/file-type-icon'
import { getFileExtension } from '@/pages/workspace/preview-support'
import {
  PACKAGE_ATTACHMENT_LIMIT,
  PACKAGE_NOTE_INLINE_BYTES,
  type PackageNotePage,
  type PackageResourceProblem,
  packageAttachmentDraftNames,
  packageAttachmentKey,
  packageNoteFileDestination,
  packageNoteResourceDestination,
  packageResourceKey,
  parsePackageNoteDestination,
  type PackageResource,
  type PackageResourceKind,
  safePackageAttachmentName,
  type PackageAttachmentDraft
} from '../../../shared/package-attachment'
import {
  packageResourceAccept,
  packageResourceInputLimit
} from '../../../shared/package-resource-input'
import { parseApplicationCommandError } from '../../../shared/application-command-contract'
import { formatPackageBytes, type PackageSelectionSummary } from '../../../shared/session-package'
import type { UploadedAttachment } from '../../../shared/uploads'

type Selection = NonNullable<PackageSelectionSummary['packageAttachments']>
type Row = PackageAttachmentDraft['files'][number]
type Intake = { file: File; folder?: string; replaceNote?: boolean }
type AttachmentTab = 'files' | PackageResourceKind
type UploadNotice = {
  tab: AttachmentTab
  message: string
  details?: string
  warning?: true
  dismissed?: boolean
}
type ResourceUploadErrorCode = PackageResourceProblem['code'] | 'RESOURCE_CHECK_FAILED'
// Running older backends report these validation outcomes as plain text.
const legacyResourceErrors: ReadonlyArray<readonly [PackageResourceProblem['code'], string]> = [
  ['SKILL_NOT_FOUND', 'No Skills found in the bundle.'],
  ['SKILL_NOT_FOUND', 'no SKILL.md found'],
  ['SKILL_NAME_MISSING', 'SKILL.md needs a name in its YAML frontmatter.'],
  ['SKILL_NAME_MISSING', 'SKILL.md has no name'],
  ['ZIP_UNREADABLE', 'Not a valid ZIP archive.'],
  ['ZIP_UNREADABLE', 'The selected file is not a readable ZIP package.'],
  ['CONNECTOR_JSON_INVALID', 'The selected file is not valid JSON.']
]
export type PackageAttachmentSize = { operationId: string; bytes: number }
const MIN_PANE_HEIGHT = 176
const DEFAULT_PANE_HEIGHT = 280
const MAX_PANE_HEIGHT = 800
const PANE_RESIZE_STEP = 32
const ATTACHMENT_TOP_INSET = 8
const UNCATEGORIZED_VALUE = 'uncategorized'
const ATTACHMENT_DRAG_TYPE = 'application/x-package-attachment'
const DROP_OUTLINE = 'outline-2 outline-dashed -outline-offset-2 outline-primary'
const categoryInputClassName =
  'h-7 flex-1 text-xs focus-visible:ring-2 focus-visible:ring-inset md:text-xs forced-colors:focus-visible:keyboard-focus forced-colors:focus-visible:-outline-offset-2'
const attachmentRowHighlightClassName =
  'hover:bg-muted focus-within:bg-muted has-[>div[data-slot=attachment-row-actions]_button[aria-expanded=true]]:bg-muted dark:hover:bg-muted/50 dark:focus-within:bg-muted/50'
const attachmentRowActionsClassName =
  'flex shrink-0 items-center gap-1 opacity-0 transition-opacity duration-150 group-hover/attachment-row:opacity-100 group-focus-within/attachment-row:opacity-100 group-focus-within/attachment-row:transition-none has-[[aria-expanded=true]]:opacity-100 [@media(hover:none),(any-pointer:coarse)]:opacity-100 motion-reduce:transition-none'

const clampPaneHeight = (height: number): number =>
  Math.max(MIN_PANE_HEIGHT, Math.min(MAX_PANE_HEIGHT, height))

function AttachmentDeleteButton({
  label,
  prompt,
  confirmLabel,
  disabled,
  blockedReason,
  onConfirm
}: {
  label: string
  prompt: string
  confirmLabel: string
  disabled: boolean
  blockedReason?: string
  onConfirm: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <Popover>
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger
            asChild
            onFocus={(event) => {
              if (!event.currentTarget.matches(':focus-visible')) event.preventDefault()
            }}
          >
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={label}
                aria-disabled={blockedReason ? true : undefined}
                disabled={disabled}
                className="rounded-md border-0 text-muted-foreground hover:bg-foreground/8 hover:text-destructive aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted-foreground dark:hover:bg-foreground/12 dark:aria-disabled:hover:bg-transparent"
                onClick={(event) => {
                  if (blockedReason) event.preventDefault()
                }}
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent>{blockedReason ?? label}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <PopoverContent aria-label={prompt} align="end" className="w-64 space-y-3 p-3">
        <p className="break-words text-sm font-medium">{prompt}</p>
        <div className="flex justify-end gap-2">
          <PopoverClose asChild>
            <Button type="button" size="sm" variant="ghost">
              {t('Cancel')}
            </Button>
          </PopoverClose>
          <PopoverClose asChild>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={disabled || Boolean(blockedReason)}
              onClick={onConfirm}
            >
              {confirmLabel}
            </Button>
          </PopoverClose>
        </div>
      </PopoverContent>
    </Popover>
  )
}

function AttachmentCategory({
  name,
  disabled,
  onRename,
  deleteButton,
  revealRequest,
  children
}: {
  name: string
  disabled: boolean
  onRename: (name: string) => void
  deleteButton: React.ReactNode
  revealRequest?: object
  children: React.ReactNode
}): React.JSX.Element {
  const { t } = useTranslation()
  const filesId = useId()
  const [expanded, setExpanded] = useState(true)
  const [lastReveal, setLastReveal] = useState(revealRequest)
  const [editing, setEditing] = useState(false)
  const editButton = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)

  if (revealRequest !== lastReveal) {
    setLastReveal(revealRequest)
    if (revealRequest) setExpanded(true)
  }

  useLayoutEffect(() => {
    if (!editing) return
    input.current?.focus()
    input.current?.select()
  }, [editing])

  const renameLabel = t('Rename category')
  return (
    <>
      <div
        className={cn(
          'group/attachment-row flex min-w-0 items-center gap-2 rounded-md',
          attachmentRowHighlightClassName
        )}
      >
        {editing ? (
          <div className="flex min-w-0 flex-1 items-center gap-2 ps-2">
            <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <Input
              ref={input}
              data-attachment-category-editor
              aria-label={renameLabel}
              className={categoryInputClassName}
              defaultValue={name}
              maxLength={64}
              onBlur={(event) => {
                setEditing(false)
                if (!disabled) onRename(event.currentTarget.value.trim())
              }}
              onKeyDown={(event) => {
                if (
                  event.nativeEvent.isComposing ||
                  (event.key !== 'Enter' && event.key !== 'Escape')
                ) {
                  return
                }
                event.preventDefault()
                if (event.key === 'Escape') {
                  event.stopPropagation()
                  event.currentTarget.value = name
                }
                editButton.current?.focus()
              }}
            />
          </div>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-expanded={expanded}
            aria-controls={filesId}
            className="min-w-0 flex-1 justify-start gap-2 border-0 hover:bg-transparent aria-expanded:bg-transparent aria-expanded:hover:bg-transparent dark:hover:bg-transparent"
            onClick={() => setExpanded((value) => !value)}
          >
            <ChevronDown
              className="size-3.5 group-aria-expanded/button:rotate-180"
              aria-hidden="true"
            />
            <Folder className="size-4 text-muted-foreground" aria-hidden="true" />
            <span className="truncate" title={name}>
              {name}
            </span>
          </Button>
        )}
        <div data-slot="attachment-row-actions" className={attachmentRowActionsClassName}>
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  ref={editButton}
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={renameLabel}
                  disabled={disabled}
                  className="rounded-md border-0 text-muted-foreground hover:bg-foreground/8 dark:hover:bg-foreground/12"
                  onClick={() => setEditing(true)}
                >
                  <Pencil className="size-3.5" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{renameLabel}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
          {deleteButton}
        </div>
      </div>
      <div id={filesId} hidden={!expanded} className="ms-4 space-y-1 border-s border-border ps-2">
        {children}
      </div>
    </>
  )
}

const initial = (selection: Selection): PackageAttachmentDraft => ({
  baseRevision: selection.index?.revision ?? 0,
  categories: selection.index?.categories.map(({ id, name }) => ({ id, name })) ?? [],
  files:
    selection.index?.files.map(({ id, originalName, size, categoryId }) => ({
      id,
      originalName,
      size,
      categoryId
    })) ?? []
})
async function droppedFiles(
  transfer: DataTransfer,
  signal: AbortSignal
): Promise<{ items: Intake[]; skipped: number }> {
  const nativeRoots = Array.from(transfer.files)

  const items: Intake[] = []
  let skipped = 0
  const entries = Array.from(transfer.items, (item) => item.webkitGetAsEntry?.()).filter(
    (e): e is FileSystemEntry => !!e
  )
  const allowed = await window.api.packageAttachments?.expandDroppedPaths?.(nativeRoots)
  signal.throwIfAborted()
  if (!entries.length)
    return {
      items: nativeRoots.flatMap((file, i) =>
        !allowed || allowed.files.some((f) => f.root === i && !f.relative) ? [{ file }] : []
      ),
      skipped: allowed?.skipped ?? 0
    }
  const names = allowed ? new Set(allowed.files.map((f) => `${f.root}:${f.relative}`)) : undefined
  const visit = async (
    entry: FileSystemEntry,
    root: number,
    relative: string,
    folder?: string
  ): Promise<void> => {
    signal.throwIfAborted()
    if (folder && (entry.name.startsWith('.') || entry.name.toLowerCase() === 'thumbs.db')) {
      skipped++
      return
    }
    if (entry.isFile) {
      if (names && !names.has(`${root}:${relative}`)) return
      items.push({
        file: await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail)),
        folder
      })
      return
    }
    if (
      names &&
      entry.isDirectory &&
      !allowed!.files.some(
        (f) => f.root === root && (!relative || f.relative.startsWith(relative + '/'))
      )
    )
      return
    if (!entry.isDirectory) {
      skipped++
      return
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader()
    for (;;) {
      const children = await new Promise<FileSystemEntry[]>((ok, fail) =>
        reader.readEntries(ok, fail)
      )
      signal.throwIfAborted()
      if (!children.length) break
      for (const child of children)
        await visit(
          child,
          root,
          relative ? `${relative}/${child.name}` : child.name,
          folder ?? entry.name
        )
    }
  }
  for (const [i, entry] of entries.entries()) await visit(entry, i, '')
  return { items, skipped: allowed?.skipped ?? skipped }
}
export function PackageAttachmentSelection({
  operationId,
  selection,
  saved,
  onSize,
  onBusy
}: {
  operationId: string
  selection: Selection
  saved?: PackageAttachmentDraft
  onSize: (size: PackageAttachmentSize) => void
  onBusy: (busy: boolean) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const attachmentsId = useId()
  const panesId = useId()
  const markdownId = useId()
  const markdownErrorId = useId()
  const categoryEditorId = useId()
  const [expanded, setExpanded] = useState(false)
  const [paneHeight, setPaneHeight] = useState(DEFAULT_PANE_HEIGHT)
  const panesRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const panes = panesRef.current
    if (!expanded || !panes) return
    const firstPane = panes.firstElementChild
    const lastPane = panes.lastElementChild
    if (!(firstPane instanceof HTMLElement) || !(lastPane instanceof HTMLElement)) return
    const section = panes.closest('section')
    const body = panes.closest<HTMLElement>('[data-workflow-body]')
    const dialog = body?.closest<HTMLElement>('[role="dialog"]')
    if (!section || !body || !dialog) return

    const maximum = parseFloat(getComputedStyle(dialog).maxHeight)
    if (!Number.isFinite(maximum)) return
    const occupiedHeight =
      dialog.offsetHeight -
      body.offsetHeight +
      section.offsetHeight +
      ATTACHMENT_TOP_INSET +
      parseFloat(getComputedStyle(body).paddingBottom)
    const stacked = firstPane.offsetTop !== lastPane.offsetTop
    const availableHeight = firstPane.offsetHeight + (maximum - occupiedHeight) / (stacked ? 2 : 1)
    setPaneHeight(clampPaneHeight(Math.floor(availableHeight)))
    const frame = requestAnimationFrame(() => {
      body.scrollTop +=
        section.getBoundingClientRect().top -
        body.getBoundingClientRect().top -
        ATTACHMENT_TOP_INSET
    })
    return () => cancelAnimationFrame(frame)
  }, [expanded])
  const resizeDrag = useRef<{
    pointerId: number
    startY: number
    startHeight: number
    handle: HTMLElement
    scrollBody: HTMLElement | null
  }>(null)
  useLayoutEffect(() => {
    const drag = resizeDrag.current
    if (!expanded || !drag?.scrollBody) return
    const overflow =
      drag.handle.getBoundingClientRect().bottom - drag.scrollBody.getBoundingClientRect().bottom
    if (overflow > 0) drag.scrollBody.scrollTop += Math.ceil(overflow)
  }, [expanded, paneHeight])
  const [creatingCategory, setCreatingCategory] = useState(false)
  const [draft, setDraft] = useState(() => saved ?? initial(selection))
  const [positions, setPositions] = useState([0])
  const [loadedPage, setPage] = useState<{ pendingId?: string; page: PackageNotePage }>()
  const [category, setCategory] = useState('')
  const [preview, setPreview] = useState(false)
  const [tab, setTab] = useState('files')
  const [reveal, setReveal] = useState<{ destination: string; categoryId?: string | null }>()
  const tabListRef = useRef<HTMLDivElement>(null)
  const newCategoryButton = useRef<HTMLButtonElement>(null)
  const newCategoryInput = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    if (creatingCategory && tab === 'files') newCategoryInput.current?.focus()
  }, [creatingCategory, tab])
  const [uploadNotice, setUploadNotice] = useState<UploadNotice>()
  const [error, setError] = useState('')
  const [noteCapacityRejected, setNoteCapacityRejected] = useState(false)
  const [progress, setProgress] = useState<number | null>(null)
  const [skipped, setSkipped] = useState(0)
  const [dropTarget, setDropTarget] = useState<string | null>()
  const dragDepth = useRef(0)

  const controller = useRef<AbortController | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const noteInput = useRef<HTMLInputElement>(null)
  const draftRef = useRef(draft)
  const tail = useRef(Promise.resolve())
  const [showRetry, setShowRetry] = useState(false)
  const saveFailed = useRef(false)
  const pendingWrites = useRef(0)
  const deleting = useRef(false)
  const [deletionPending, setDeletionPending] = useState(false)
  useEffect(() => () => controller.current?.abort(), [])
  useLayoutEffect(() => {
    if (!reveal) return
    const frame = requestAnimationFrame(() => {
      const rows = panesRef.current?.querySelectorAll<HTMLElement>('[data-package-note-row]')
      const target =
        rows && Array.from(rows).find((row) => row.dataset.packageNoteRow === reveal.destination)
      target?.focus({ preventScroll: true })
      target?.scrollIntoView?.({ block: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  }, [reveal])
  useLayoutEffect(() => {
    if ((selection.index?.revision ?? 0) <= draftRef.current.baseRevision) return
    const next = saved ?? initial(selection)
    draftRef.current = next
    setDraft(next)
  }, [saved, selection])
  const update = (next: PackageAttachmentDraft): void => {
    if (deleting.current) return
    draftRef.current = next
    setDraft(next)
    onBusy(true)
    pendingWrites.current++
    tail.current = tail.current
      .then(async () => {
        await window.api.sessions.packageOperation({
          action: 'update-attachment-draft',
          operationId,
          draft: next
        })
        saveFailed.current = false
        setShowRetry(false)
      })
      .catch((e) => {
        saveFailed.current = true
        setShowRetry(true)
        setError(String(e))
      })
      .finally(() => {
        pendingWrites.current--
        onBusy(saveFailed.current || !!controller.current || pendingWrites.current > 0)
      })
  }
  const key = (row: Row): string =>
    packageAttachmentKey(safePackageAttachmentName(row.originalName))
  const storedResources = new Map(
    selection.index?.files.flatMap(({ id, resource, size, name }) =>
      resource ? [[id, { ...resource, size, fileName: name }] as const] : []
    )
  )
  const isRegularFile = (row: Row): boolean => !row.id || !storedResources.has(row.id)
  const dismissUploadNotice = (owner: string): void =>
    setUploadNotice((current) =>
      current?.tab === owner ? { ...current, dismissed: true } : current
    )
  const deleteSavedAttachment = async (
    attachmentId: string,
    owner: AttachmentTab
  ): Promise<void> => {
    if (deleting.current || controller.current || selection.readOnly) return
    deleting.current = true
    setDeletionPending(true)
    pendingWrites.current++
    onBusy(true)
    dismissUploadNotice(owner)
    try {
      await tail.current
      if (saveFailed.current) return
      const result = await window.api.sessions.packageOperation({
        action: 'delete-attachment',
        operationId,
        attachmentId,
        baseRevision: draftRef.current.baseRevision
      })
      const attachments = result?.summary?.packageAttachments
      if (result?.id === operationId && attachments) {
        const next = result.packageAttachmentDraft ?? initial(attachments)
        draftRef.current = next
        setDraft(next)
      }
    } catch (error) {
      setUploadNotice({
        tab: owner,
        message: t('Could not remove the attachment. Try again.'),
        details: error instanceof Error ? error.message : String(error)
      })
    } finally {
      deleting.current = false
      setDeletionPending(false)
      pendingWrites.current--
      onBusy(saveFailed.current || pendingWrites.current > 0)
    }
  }
  const runIntake = async (
    owner: AttachmentTab | 'note',
    work: (signal: AbortSignal, report: (message: string, error?: unknown) => void) => Promise<void>
  ): Promise<void> => {
    if (controller.current || deleting.current || selection.readOnly) return
    const abort = new AbortController()
    controller.current = abort
    onBusy(true)
    if (owner === 'note') setError('')
    else dismissUploadNotice(owner)
    setProgress(0)
    const report = (message: string, error?: unknown): void => {
      if (abort.signal.aborted) return
      const details =
        error instanceof Error ? error.message : error === undefined ? undefined : String(error)
      if (owner === 'note') setError(details ?? message)
      else
        setUploadNotice({
          tab: owner,
          message,
          details: details && redactSensitiveText(details).slice(0, 4096)
        })
    }
    try {
      await work(abort.signal, report)
    } catch (e) {
      const cause = e instanceof Error ? e.message : String(e)
      report(
        t('Check the selected files and try again.'),
        owner === 'note' ? cause : `ATTACHMENT_UPLOAD_FAILED\n${cause}`
      )
    } finally {
      controller.current = null
      setProgress(null)
      onBusy(saveFailed.current || pendingWrites.current > 0)
    }
  }
  const stageAttachment = async (
    file: File,
    name: string,
    signal: AbortSignal
  ): Promise<UploadedAttachment> => {
    const transferId = `pkg-${operationId}-${crypto.randomUUID()}`
    const pending = await stageUploadFile(file, window.api.uploads, {
      transferId,
      name,
      signal,
      onProgress: (p) =>
        setProgress(p.totalBytes ? Math.floor((100 * p.receivedBytes) / p.totalBytes) : 100)
    })
    await window.api.uploads.claimLocalFile?.({ transferId })
    return pending
  }
  const uploadResource = (kind: PackageResourceKind, file: File): Promise<void> =>
    runIntake(kind, async (signal, report) => {
      const limit = packageResourceInputLimit(kind, file.name)
      const formatError = {
        skill: t(
          'This file does not meet the Skill format requirements. Choose another file and try again.'
        ),
        connector: t(
          'This file does not meet the Connector format requirements. Choose another file and try again.'
        ),
        specialist: t(
          'This file does not meet the Specialist format requirements. Choose another file and try again.'
        )
      }[kind]
      const messages: Partial<Record<ResourceUploadErrorCode, string>> = {
        SKILL_NOT_FOUND: t(
          'This ZIP does not contain a Skill. Choose a ZIP containing a SKILL.md file.'
        ),
        SKILL_NAME_MISSING: t(
          'SKILL.md is missing a Skill name. Add a name or choose another file.'
        ),
        ZIP_UNREADABLE: t('This ZIP could not be opened. Create it again or choose another ZIP.'),
        CONNECTOR_JSON_INVALID: t(
          'This file is not valid JSON. Correct it or choose another Connector configuration.'
        ),
        CONNECTOR_CONFIG_INVALID: t(
          'This JSON does not describe a usable Connector. Choose a Connector configuration and try again.'
        ),
        SPECIALIST_PACKAGE_INCOMPLETE: t(
          'This ZIP does not contain a complete Specialist package. Export it again from Specialists and retry.'
        ),
        RESOURCE_CHECK_FAILED: t(
          'Could not check this file. Reopen the export dialog and try again.'
        ),
        RESOURCE_TOO_LARGE: t('Choose a smaller file. The per-file limit is {{limit}}.', {
          limit: formatPackageBytes(limit ?? 0)
        })
      }
      const showProblem = (code: ResourceUploadErrorCode, technicalInfo?: string): void =>
        report(messages[code] ?? formatError, technicalInfo ? `${code}\n${technicalInfo}` : code)
      if (limit === undefined) {
        showProblem(
          'RESOURCE_TYPE_UNSUPPORTED',
          `Supported extensions: ${packageResourceAccept(kind)}.`
        )
        return
      }
      if (file.size > limit) {
        showProblem(
          'RESOURCE_TOO_LARGE',
          `Selected file size ${file.size} bytes exceeds the ${limit}-byte limit.`
        )
        return
      }
      if ((draftRef.current.resourceUploads?.length ?? 0) >= PACKAGE_ATTACHMENT_LIMIT) {
        report(
          t('Too many attachments. You can add {{count}} more.', {
            count: 0,
            defaultValue_one: 'Too many attachments. You can add {{count}} more.'
          })
        )
        return
      }
      const pending = await stageAttachment(file, file.name, signal)
      await tail.current
      signal.throwIfAborted()
      try {
        const result = await window.api.sessions.packageOperation({
          action: 'inspect-attachment-resource',
          operationId,
          kind,
          pendingId: pending.id
        })
        signal.throwIfAborted()
        if (result?.packageResourceProblem) {
          const { code, technicalInfo } = result.packageResourceProblem
          showProblem(code, technicalInfo)
          return
        }
        if (result?.packageResourceInvalidFormat) {
          showProblem('RESOURCE_FORMAT_INVALID')
          return
        }
        const current = draftRef.current
        const resource = result?.packageResourceUpload
        // Older backends validate resources without returning a digest or checking duplicates.
        const name = resource && packageAttachmentKey(resource.name)
        const legacyDuplicate =
          resource &&
          !resource.sha256 &&
          (current.resourceUploads?.some(
            (item) => item.kind === kind && packageAttachmentKey(item.name) === name
          ) ||
            current.files.some(({ id, deleted }) => {
              const saved = id ? storedResources.get(id) : undefined
              return !deleted && saved?.kind === kind && packageAttachmentKey(saved.name) === name
            }))
        const duplicate =
          result?.packageAttachmentDuplicate ?? (legacyDuplicate ? resource?.name : undefined)
        if (duplicate) {
          if (legacyDuplicate)
            await window.api.uploads.deleteUpload({ path: pending.path }).catch(() => undefined)
          signal.throwIfAborted()
          setUploadNotice({
            tab: kind,
            warning: true,
            message: t('Skipped {{name}} because it is already attached.', {
              name: duplicate
            })
          })
          return
        }
        if (!resource) {
          showProblem(
            'RESOURCE_CHECK_FAILED',
            'Inspection returned no resource or validation result.'
          )
          return
        }
        update({
          ...current,
          resourceUploads: [...(current.resourceUploads ?? []), resource]
        })
      } catch (error) {
        const command = parseApplicationCommandError(error)
        const message = command?.message ?? (error instanceof Error ? error.message : String(error))
        const code = legacyResourceErrors.find(([, reason]) => message.trim().endsWith(reason))?.[0]
        showProblem(
          code ?? 'RESOURCE_CHECK_FAILED',
          command ? `${command.code}: ${message}` : message
        )
      }
    })
  const accept = (
    input: Intake[] | ((signal: AbortSignal) => Promise<Intake[]>),
    target: string | null,
    owner: 'files' | 'note' = 'files'
  ): Promise<void> =>
    runIntake(owner, async (signal, report) => {
      const items = typeof input === 'function' ? await input(signal) : input
      signal.throwIfAborted()
      const current = draftRef.current
      const existing = new Set(current.files.filter((f) => !f.deleted && isRegularFile(f)).map(key))
      if (current.markdown === '') existing.delete('attachment.md')
      if (current.markdown) existing.add('attachment.md')
      const chosen = new Map<string, Intake>()
      const seen = new Set(existing)
      const duplicates = new Set<string>()
      for (const item of items) {
        const name = item.replaceNote
          ? 'attachment.md'
          : packageAttachmentKey(safePackageAttachmentName(item.file.name))
        if (name === 'attachment.json') {
          report(t('attachment.json is reserved. Rename the file and try again.'))
          return
        }
        if (seen.has(name) && !item.replaceNote) {
          duplicates.add(item.file.name)
          continue
        }
        seen.add(name)
        chosen.set(name, item)
      }
      if (seen.size > PACKAGE_ATTACHMENT_LIMIT) {
        report(
          t('Too many attachments. You can add {{count}} more.', {
            count: PACKAGE_ATTACHMENT_LIMIT - existing.size,
            defaultValue_one: 'Too many attachments. You can add {{count}} more.'
          })
        )
        return
      }
      let next = structuredClone(current)
      for (const [name, { file, folder, replaceNote }] of chosen) {
        signal.throwIfAborted()
        const pending = await stageAttachment(file, replaceNote ? name : file.name, signal)
        if (name !== 'attachment.md') {
          await tail.current
          signal.throwIfAborted()
          const result = await window.api.sessions.packageOperation({
            action: 'inspect-attachment-upload',
            operationId,
            kind: 'file',
            pendingId: pending.id
          })
          if (result?.packageAttachmentDuplicate) {
            duplicates.add(result.packageAttachmentDuplicate)
            continue
          }
        }
        signal.throwIfAborted()
        let categoryId = target
        if (!target && folder && name !== 'attachment.md') {
          let c = next.categories.find(
            (c) => packageAttachmentKey(c.name) === packageAttachmentKey(folder.trim())
          )
          if (!c) {
            c = { id: `cat_${crypto.randomUUID()}`, name: folder.trim() }
            next.categories.push(c)
          }
          categoryId = c.id
        }
        const old = next.files.find(
          (f) => (f.id || !f.deleted) && isRegularFile(f) && key(f) === name
        )
        if (old) next.files = next.files.filter((f) => f !== old)
        const row: Row = {
          id: old?.id,
          pendingId: pending.id,
          categoryId: name === 'attachment.md' ? null : categoryId,
          originalName: pending.originalName,
          size: pending.size
        }
        next.files.push(row)
        if (!row.id && name !== 'attachment.md') {
          row.canonicalName = packageAttachmentDraftNames(selection.index, next.files).get(row)
        }
        if (name === 'attachment.md') {
          delete next.markdownPages
          setPositions([0])
          delete next.markdown
          next.uploadedMarkdown =
            file.size <= PACKAGE_NOTE_INLINE_BYTES ? await file.text() : undefined
        }
        update(next)
        next = structuredClone(next)
      }
      if (duplicates.size) {
        setUploadNotice({
          tab: 'files',
          warning: true,
          message: t('Skipped files already attached ({{names}}).', {
            names: [...duplicates].join(', ')
          })
        })
      }
    })
  const note = draft.files.find((f) => !f.deleted && isRegularFile(f) && key(f) === 'attachment.md')
  const large = !!note && note.size > PACKAGE_NOTE_INLINE_BYTES && draft.markdown === undefined
  const offset = positions[positions.length - 1]
  const pendingId = note?.pendingId
  const page =
    loadedPage && loadedPage.pendingId === pendingId && loadedPage.page.offset === offset
      ? loadedPage.page
      : undefined
  useEffect(() => {
    if (!large) return
    let live = true
    void window.api.sessions
      .packageOperation({ action: 'read-attachment-note-page', operationId, pendingId, offset })
      .then(
        (result) => {
          if (live && result?.packageNotePage) setPage({ pendingId, page: result.packageNotePage })
        },
        (reason) => {
          if (live) setError(String(reason))
        }
      )
    return () => {
      live = false
    }
  }, [large, operationId, pendingId, offset])
  const markdown = large
    ? (draft.markdownPages?.find((p) => p.offset === offset)?.text ?? page?.text ?? '')
    : (draft.markdown ?? draft.uploadedMarkdown ?? selection.markdown ?? '')
  const files = draft.files.filter(
    (f) =>
      !f.deleted && isRegularFile(f) && (key(f) !== 'attachment.md' || draft.markdown === undefined)
  )
  const atNoteCapacity =
    files.filter((file) => key(file) !== 'attachment.md').length >= PACKAGE_ATTACHMENT_LIMIT
  const noteCapacityError = noteCapacityRejected && atNoteCapacity
  const excludedResources = new Set(draft.excludedResourceKeys)
  const removedResources = new Set(
    draft.files.flatMap((file) => {
      const resource = file.deleted && file.id ? storedResources.get(file.id) : undefined
      return resource ? [packageResourceKey(resource)] : []
    })
  )
  const removableResourceKeys = new Set(
    [...storedResources.values(), ...(draft.resourceUploads ?? [])].map(packageResourceKey)
  )
  const removeResource = (resource: PackageResource): void => {
    const key = packageResourceKey(resource)
    const current = draftRef.current
    const saved = current.files.find(({ id }) => {
      const resource = id ? storedResources.get(id) : undefined
      return resource && packageResourceKey(resource) === key
    })
    if (saved?.id) {
      void deleteSavedAttachment(saved.id, resource.kind)
      return
    }
    update({
      ...current,
      excludedResourceKeys: current.excludedResourceKeys?.filter((item) => item !== key),
      resourceUploads: current.resourceUploads?.filter((item) => packageResourceKey(item) !== key)
    })
  }
  const resourceRows = new Map(
    [
      ...(selection.resources ?? []),
      ...(selection.index?.resourceReferences ?? []).map((resource) => ({
        ...resource,
        referenceOnly: true as const
      })),
      ...storedResources.values(),
      ...(draft.resourceUploads ?? [])
    ].flatMap((resource) => {
      const key = packageResourceKey(resource)
      return removedResources.has(key) ? [] : [[key, resource] as const]
    })
  )
  const size =
    files.reduce((sum, f) => sum + f.size, 0) +
    (selection.index?.files ?? []).reduce(
      (sum, f) =>
        f.resource &&
        !excludedResources.has(packageResourceKey(f.resource)) &&
        !removedResources.has(packageResourceKey(f.resource))
          ? sum + f.size
          : sum,
      0
    ) +
    (draft.resourceUploads ?? []).reduce(
      (sum, resource) =>
        excludedResources.has(packageResourceKey(resource)) ? sum : sum + resource.size,
      0
    ) +
    new TextEncoder().encode(draft.markdown ?? '').length +
    (draft.markdownPages ?? []).reduce(
      (sum, p) => sum + new TextEncoder().encode(p.text).length - (p.end - p.offset),
      0
    )
  useEffect(() => onSize({ operationId, bytes: size }), [onSize, operationId, size])
  const move = (row: Row, categoryId: string | null): void =>
    update({ ...draft, files: draft.files.map((f) => (f === row ? { ...f, categoryId } : f)) })
  const startFileDrag = (event: React.DragEvent<HTMLDivElement>, file: Row): void => {
    const { currentTarget, dataTransfer, clientX, clientY } = event
    dataTransfer.setData(ATTACHMENT_DRAG_TYPE, file.pendingId ?? file.id!)

    const bounds = currentTarget.getBoundingClientRect()
    const preview = currentTarget.cloneNode(true) as HTMLDivElement
    preview.inert = true
    Object.assign(preview.style, {
      position: 'fixed',
      top: '-10000px',
      left: '0',
      width: `${bounds.width}px`,
      clipPath: `inset(0 round ${getComputedStyle(currentTarget).borderRadius})`
    })
    currentTarget.ownerDocument.body.append(preview)
    dataTransfer.setDragImage(preview, clientX - bounds.left, clientY - bounds.top)
    requestAnimationFrame(() => preview.remove())
  }
  const clearDropTarget = (): void => {
    dragDepth.current = 0
    setDropTarget(undefined)
  }
  const trackDropTarget = (event: React.DragEvent<HTMLDivElement>): void => {
    const { currentTarget, target, dataTransfer } = event
    if (!(target instanceof Element) || !currentTarget.contains(target)) return
    event.preventDefault()
    if (selection.readOnly || controller.current || deleting.current) return
    if (!dataTransfer.types.includes('Files') && !dataTransfer.types.includes(ATTACHMENT_DRAG_TYPE))
      return

    // Nested dragenter and dragleave events balance out while the pointer stays inside the pane.
    if (event.type === 'dragenter') dragDepth.current += 1
    const category = target.closest<HTMLElement>('[data-attachment-category-id]')
    setDropTarget(category?.dataset.attachmentCategoryId ?? null)
  }
  const drop = (event: React.DragEvent, target: string | null): void => {
    event.preventDefault()
    event.stopPropagation()
    clearDropTarget()
    if (selection.readOnly || controller.current || deleting.current) return
    const id = event.dataTransfer.getData(ATTACHMENT_DRAG_TYPE)
    if (id) {
      const row = draft.files.find((f) => (f.pendingId ?? f.id) === id)
      if (row) move(row, target)
      return
    }
    const { dataTransfer } = event
    void accept(async (signal) => {
      const cancel = Promise.withResolvers<never>()
      const onAbort = (): void => cancel.reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        const { items, skipped } = await Promise.race([
          droppedFiles(dataTransfer, signal),
          cancel.promise
        ])
        signal.throwIfAborted()
        setSkipped(skipped)
        return items
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
    }, target)
  }
  const editingDisabled = selection.readOnly || progress !== null || deletionPending
  const activeUploadNotice = uploadNotice?.tab === tab ? uploadNotice : undefined
  const showUploadNotice = Boolean(activeUploadNotice && !activeUploadNotice.dismissed)
  const categoryName = category.trim()
  const canCreateCategory =
    categoryName &&
    !editingDisabled &&
    draft.categories.length < 50 &&
    !draft.categories.some(
      (c) => packageAttachmentKey(c.name) === packageAttachmentKey(categoryName)
    )
  const closeCategoryEditor = (): void => {
    setCategory('')
    setCreatingCategory(false)
    newCategoryButton.current?.focus({ preventScroll: true })
  }
  const attachmentsLabel = t('Attachments')
  const uploadLabel = t('Upload files')
  const resourceTabs = [
    { kind: 'skill' as const, label: t('Skills') },
    { kind: 'connector' as const, label: t('Connectors') },
    { kind: 'specialist' as const, label: t('Specialists') }
  ].map(({ kind, label }) => ({
    kind,
    label,
    resources: [...resourceRows.values()].filter((resource) => resource.kind === kind)
  }))
  const attachmentTabs = [
    { kind: 'files', label: t('Files'), count: files.length + Number(!!draft.markdown) },
    ...resourceTabs.map(({ kind, label, resources }) => ({ kind, label, count: resources.length }))
  ]
  const draftNames = packageAttachmentDraftNames(selection.index, draft.files)
  const fileDestinations = new Map(
    files
      .filter((file) => key(file) !== 'attachment.md')
      .map((file) => [file, packageNoteFileDestination(draftNames.get(file)!)] as const)
  )
  const noteCandidates = [
    ...Array.from(fileDestinations, ([file, destination]) => ({
      name: file.originalName,
      detail: draftNames.get(file)!,
      destination,
      group: t('Files'),
      tab: 'files' as const,
      categoryId: file.categoryId
    })),
    ...resourceTabs.flatMap(({ kind, label, resources }) =>
      resources
        .filter((resource) => !excludedResources.has(packageResourceKey(resource)))
        .map((resource) => ({
          name: resource.name,
          detail: resource.id,
          destination: packageNoteResourceDestination(resource),
          group: label,
          tab: kind
        }))
    )
  ]
  const replaceNoteLabel = t('Choose a local .md file to replace the contents of attachment.md')
  const resizePanes = (height: number): void => {
    setPaneHeight(clampPaneHeight(Math.round(height)))
  }

  return (
    <section className={dialogSectionClassName}>
      <div className="relative flex min-h-10 items-center gap-1 ps-3 pe-10">
        <h3 className="pointer-events-none min-w-0">
          <Button
            type="button"
            variant="ghost"
            className={`${dialogSectionTriggerClassName} pointer-events-auto absolute inset-0 h-full justify-end`}
            aria-label={attachmentsLabel}
            aria-expanded={expanded}
            aria-controls={attachmentsId}
            onClick={() => setExpanded((value) => !value)}
          >
            <ChevronDown className={dialogSectionChevronClassName} aria-hidden="true" />
          </Button>
          <span aria-hidden="true" className="relative flex items-center gap-2 py-2 font-medium">
            <Paperclip className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0">{attachmentsLabel}</span>
          </span>
        </h3>
        <span className="relative shrink-0">
          <FieldHelp
            label={attachmentsLabel}
            content={packageAttachmentDescription(t, Boolean(draft.markdown ?? note))}
          />
        </span>
      </div>
      {error && (
        <div className="px-3 pb-3">
          <ErrorNotice
            inline
            role="alert"
            description={error}
            primaryButton={
              showRetry ? { label: t('Retry'), onClick: () => update(draftRef.current) } : undefined
            }
          />
        </div>
      )}
      <div id={attachmentsId} hidden={!expanded} className="px-3 pt-3">
        <div
          id={panesId}
          ref={panesRef}
          className="grid min-w-0 gap-4 @2xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]"
        >
          <div className="flex min-w-0 flex-col gap-2" style={{ height: paneHeight }}>
            <div className="flex min-h-8 shrink-0 flex-wrap items-center justify-between gap-x-2">
              <div className="flex items-center gap-1">
                <span id={markdownId} className="font-mono text-xs font-medium">
                  {'attachment.md'}
                </span>
                <FieldHelp
                  label="attachment.md"
                  content={
                    <div className="space-y-2">
                      <p>
                        {t(
                          'Use attachment.md to explain what is included and how to use it. It opens automatically in the preview sidebar when readers open the imported conversation.'
                        )}
                      </p>
                      <p>{t('Type @ to link to an included file or resource.')}</p>
                      <p>
                        {t(
                          'For images or resources outside the package, use a full HTTPS URL that readers can access.'
                        )}
                      </p>
                    </div>
                  }
                />
              </div>
              <TooltipProvider>
                <div className="flex shrink-0 items-center gap-1">
                  <ToggleGroup.Root
                    type="single"
                    value={preview ? 'preview' : 'source'}
                    aria-labelledby={markdownId}
                    className="flex h-8 shrink-0 items-center rounded-lg bg-muted/30"
                    onValueChange={(value) => {
                      if (value) setPreview(value === 'preview')
                    }}
                  >
                    {[
                      { value: 'source', label: t('Source'), Icon: CodeXml },
                      { value: 'preview', label: t('Preview'), Icon: Eye }
                    ].map(({ value, label, Icon }) => (
                      <Tooltip key={value}>
                        <TooltipTrigger asChild>
                          <ToggleGroup.Item
                            value={value}
                            aria-label={label}
                            className="flex size-8 items-center justify-center text-muted-foreground outline-none first:rounded-s-lg last:rounded-e-lg hover:bg-muted hover:text-foreground focus-visible:keyboard-focus aria-checked:bg-bg-400 aria-checked:text-foreground aria-checked:hover:bg-bg-400"
                          >
                            <Icon className="size-3.5" aria-hidden="true" />
                          </ToggleGroup.Item>
                        </TooltipTrigger>
                        <TooltipContent>{label}</TooltipContent>
                      </Tooltip>
                    ))}
                  </ToggleGroup.Root>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="border-0 bg-muted/30 text-muted-foreground"
                        aria-label={replaceNoteLabel}
                        disabled={editingDisabled}
                        onClick={() => noteInput.current?.click()}
                      >
                        <Upload className="size-3.5" aria-hidden="true" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>{replaceNoteLabel}</TooltipContent>
                  </Tooltip>
                  <input
                    ref={noteInput}
                    type="file"
                    accept=".md"
                    hidden
                    disabled={editingDisabled}
                    onChange={(event) => {
                      const file = event.currentTarget.files?.[0]
                      event.currentTarget.value = ''
                      if (!file) return
                      if (!file.name.toLowerCase().endsWith('.md')) {
                        setError(replaceNoteLabel)
                        return
                      }
                      void accept([{ file, replaceNote: true }], null, 'note')
                    }}
                  />
                </div>
              </TooltipProvider>
            </div>
            {preview ? (
              <div
                className="min-h-0 flex-1 overflow-auto overscroll-contain rounded-lg bg-muted/30 p-3"
                tabIndex={0}
                aria-label={t('Preview')}
                role="region"
              >
                {large ? (
                  // A byte page can begin inside a code fence or end inside a link.
                  <pre className="m-0 font-mono text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap">
                    {markdown}
                  </pre>
                ) : (
                  <PackageNoteMarkdown
                    content={markdown}
                    onOpenLink={(destination) => {
                      const target = parsePackageNoteDestination(destination)
                      if (!target) return false
                      const canonical =
                        'name' in target
                          ? packageNoteFileDestination(target.name)
                          : packageNoteResourceDestination(target)
                      const candidate = noteCandidates.find((row) => row.destination === canonical)
                      if (!candidate) return false
                      setTab(candidate.tab)
                      setReveal({
                        destination: canonical,
                        categoryId: candidate.tab === 'files' ? candidate.categoryId : undefined
                      })
                      return true
                    }}
                  />
                )}
              </div>
            ) : (
              <PackageNoteEditor
                key={JSON.stringify([operationId, pendingId, offset])}
                aria-labelledby={markdownId}
                aria-describedby={noteCapacityError ? markdownErrorId : undefined}
                aria-invalid={noteCapacityError || undefined}
                value={markdown}
                readOnly={editingDisabled || (large && !page)}
                candidates={noteCandidates}
                onEdit={(value) => {
                  const current = draftRef.current
                  if (large && page) {
                    const pages = (current.markdownPages ?? []).filter((p) => p.offset !== offset)
                    if (value !== page.text) pages.push({ ...page, text: value })
                    update({ ...current, markdownPages: pages })
                  } else {
                    if (value && atNoteCapacity) {
                      setNoteCapacityRejected(true)
                      return false
                    }
                    setNoteCapacityRejected(false)
                    update({ ...current, markdown: value })
                  }
                  return true
                }}
              />
            )}
            {noteCapacityError && (
              <p id={markdownErrorId} role="alert" className="shrink-0 text-xs text-destructive">
                {t('Remove a file before adding attachment.md.')}
              </p>
            )}
            {large && (
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={positions.length === 1}
                  onClick={() => setPositions(positions.slice(0, -1))}
                >
                  {t('Previous page')}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!page || page.end >= note.size}
                  onClick={() => page && setPositions([...positions, page.end])}
                >
                  {t('Next page')}
                </Button>
              </div>
            )}
          </div>
          <Tabs.Root
            value={tab}
            onValueChange={setTab}
            className="flex min-w-0 flex-col rounded-lg bg-muted/30"
            style={{ height: paneHeight }}
          >
            <Tabs.List
              ref={tabListRef}
              aria-label={attachmentsLabel}
              className="flex shrink-0 gap-1 overflow-x-auto p-1"
            >
              {attachmentTabs.map(({ kind, label, count }) => (
                <Tabs.Trigger
                  key={kind}
                  value={kind}
                  aria-label={label}
                  aria-describedby={`${panesId}-${kind}-count`}
                  className="flex min-w-fit flex-1 items-baseline justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs leading-4 font-medium whitespace-nowrap text-muted-foreground focus-visible:keyboard-focus data-[state=active]:bg-primary/15 data-[state=active]:text-primary data-[state=inactive]:hover:bg-muted data-[state=inactive]:hover:text-foreground"
                >
                  {label}
                  <span id={`${panesId}-${kind}-count`} className="tabular-nums opacity-75">
                    {count}
                  </span>
                </Tabs.Trigger>
              ))}
            </Tabs.List>
            <div
              data-slot="attachment-upload-error"
              className={cn(
                'grid shrink-0 transition-[grid-template-rows,opacity] duration-150 ease-out motion-reduce:transition-none',
                showUploadNotice ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'
              )}
            >
              <div
                className="min-h-0 overflow-hidden"
                aria-hidden={!showUploadNotice || undefined}
                inert={!showUploadNotice}
              >
                {activeUploadNotice && (
                  <ErrorNotice
                    key={activeUploadNotice.details}
                    inline
                    role="alert"
                    level={activeUploadNotice.warning ? 'warning' : 'error'}
                    className="mx-2 mb-1 max-h-28 overflow-y-auto rounded-md px-3 py-1 text-xs data-[notice-level=warning]:bg-status-warning-surface data-[notice-level=error]:bg-status-failure-surface dark:data-[notice-level=warning]:bg-status-warning-dark-surface dark:data-[notice-level=error]:bg-status-failure-dark-surface [&>details]:border-0 [&>details]:pt-0 [&>div]:items-center"
                    description={activeUploadNotice.message}
                    errorCode={activeUploadNotice.details}
                    diagnosticsLabel={t('Technical details')}
                    dismissButton={{
                      label: t('Dismiss error'),
                      onClick: () => {
                        tabListRef.current
                          ?.querySelector<HTMLButtonElement>('[aria-selected="true"]')
                          ?.focus({ preventScroll: true })
                        dismissUploadNotice(tab)
                      }
                    }}
                  />
                )}
              </div>
            </div>
            <Tabs.Content
              value="files"
              forceMount
              className={cn(
                'flex min-h-0 min-w-0 flex-1 flex-col rounded-b-lg data-[state=inactive]:hidden',
                !editingDisabled && dropTarget !== undefined && DROP_OUTLINE
              )}
              onDragEnter={trackDropTarget}
              onDragOver={trackDropTarget}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.target as Node)) return
                dragDepth.current = Math.max(0, dragDepth.current - 1)
                if (dragDepth.current === 0) clearDropTarget()
              }}
              onDragEnd={clearDropTarget}
              onDrop={(e) => drop(e, null)}
            >
              <div className="flex shrink-0 flex-wrap items-start gap-3 p-2">
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        size="sm"
                        className="relative h-auto min-h-7 max-w-full border-0 whitespace-normal"
                        disabled={editingDisabled}
                        onClick={() => input.current?.click()}
                      >
                        <Upload aria-hidden="true" />
                        {uploadLabel}
                        <span
                          aria-hidden="true"
                          className="absolute -end-1.5 -top-1.5 grid size-4 place-items-center rounded-full bg-primary text-primary-foreground"
                        >
                          <CircleHelp className="size-3" />
                        </span>
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="top" align="end" className="max-w-72 whitespace-normal">
                      {t(
                        'Add supporting files to the research package. Drag in folders to organize files by folder name.'
                      )}
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
                <Button
                  ref={newCategoryButton}
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="h-auto min-h-7 max-w-full border-0 whitespace-normal"
                  aria-expanded={creatingCategory}
                  aria-controls={creatingCategory ? categoryEditorId : undefined}
                  disabled={editingDisabled || draft.categories.length >= 50}
                  onClick={() => {
                    if (creatingCategory) closeCategoryEditor()
                    else setCreatingCategory(true)
                  }}
                >
                  <FolderPlus aria-hidden="true" />
                  {t('New category')}
                </Button>
              </div>
              <fieldset
                disabled={editingDisabled}
                className="min-h-0 min-w-0 flex-1 space-y-1 overflow-y-auto overscroll-contain"
              >
                {creatingCategory && (
                  <form
                    id={categoryEditorId}
                    className="mx-2 flex min-w-0 items-center gap-2 rounded-md bg-background p-2"
                    onSubmit={(event) => {
                      event.preventDefault()
                      if (!canCreateCategory) return
                      const current = draftRef.current
                      update({
                        ...current,
                        categories: [
                          { id: `cat_${crypto.randomUUID()}`, name: categoryName },
                          ...current.categories
                        ]
                      })
                      closeCategoryEditor()
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                        event.preventDefault()
                        closeCategoryEditor()
                      }
                    }}
                  >
                    <Input
                      ref={newCategoryInput}
                      data-attachment-category-editor
                      aria-label={t('Category')}
                      placeholder={t('Category')}
                      value={category}
                      onChange={(event) => setCategory(event.currentTarget.value)}
                      maxLength={64}
                      className={categoryInputClassName}
                    />
                    <Button
                      data-attachment-category-editor
                      type="submit"
                      size="sm"
                      disabled={!canCreateCategory}
                    >
                      {t('Confirm')}
                    </Button>
                  </form>
                )}
                {[...draft.categories, { id: null, name: '' }].map((c) => {
                  const rows = draft.files
                    .filter(
                      (f) =>
                        !f.deleted &&
                        f.categoryId === c.id &&
                        key(f) !== 'attachment.md' &&
                        (!f.id || !storedResources.has(f.id))
                    )
                    .map((f) => (
                      <div
                        className={attachmentItemRowClassName}
                        key={f.id ?? f.pendingId}
                        tabIndex={-1}
                        data-package-note-row={fileDestinations.get(f)}
                        draggable={!editingDisabled}
                        onDragStart={(event) => startFileDrag(event, f)}
                      >
                        <div className={attachmentItemContentClassName}>
                          <FileTypeIcon
                            name={f.originalName}
                            className="size-3.5 border-0 bg-transparent p-0"
                          />
                          <PackageAttachmentRowText
                            name={f.originalName}
                            metadata={[
                              formatPackageBytes(f.size),
                              getFileExtension(f.originalName).toUpperCase() || t('File'),
                              t('Ready')
                            ]}
                          />
                        </div>
                        <div
                          data-slot="attachment-row-actions"
                          className={attachmentRowActionsClassName}
                        >
                          {draft.categories.length > 0 && (
                            <Select
                              disabled={editingDisabled}
                              value={f.categoryId ?? UNCATEGORIZED_VALUE}
                              onValueChange={(value) =>
                                move(f, value === UNCATEGORIZED_VALUE ? null : value)
                              }
                            >
                              <TooltipProvider>
                                <Tooltip>
                                  <TooltipTrigger
                                    asChild
                                    onFocus={(event) => {
                                      if (!event.currentTarget.matches(':focus-visible')) {
                                        event.preventDefault()
                                      }
                                    }}
                                  >
                                    <SelectTrigger
                                      aria-label={t('Move to category')}
                                      indicator={
                                        <FolderInput
                                          className="size-3.5 shrink-0"
                                          aria-hidden="true"
                                        />
                                      }
                                      className="size-7 shrink-0 justify-center rounded-md border-0 bg-transparent p-0 text-muted-foreground hover:bg-foreground/8 hover:text-foreground aria-expanded:bg-foreground/8 aria-expanded:text-foreground dark:hover:bg-foreground/12"
                                    />
                                  </TooltipTrigger>
                                  <TooltipContent>{t('Move to category')}</TooltipContent>
                                </Tooltip>
                              </TooltipProvider>
                              <SelectContent align="end">
                                <SelectItem value={UNCATEGORIZED_VALUE}>
                                  {t('Uncategorized')}
                                </SelectItem>
                                {draft.categories.map((category) => (
                                  <SelectItem key={category.id} value={category.id}>
                                    {category.name}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          )}
                          <AttachmentDeleteButton
                            label={t('Remove attachment {{name}}', { name: f.originalName })}
                            prompt={
                              f.id
                                ? t('Permanently delete “{{filename}}”?', {
                                    filename: f.originalName
                                  })
                                : t('Remove “{{name}}”?', { name: f.originalName })
                            }
                            confirmLabel={t('Remove')}
                            disabled={editingDisabled}
                            onConfirm={() => {
                              if (f.id) {
                                void deleteSavedAttachment(f.id, 'files')
                                return
                              }
                              const current = draftRef.current
                              update({
                                ...current,
                                files: current.files.filter((row) => row.pendingId !== f.pendingId)
                              })
                            }}
                          />
                        </div>
                      </div>
                    ))

                  return (
                    <div
                      key={c.id ?? ''}
                      data-attachment-category-id={c.id ?? undefined}
                      className={cn(
                        'space-y-1',
                        c.id ? 'mx-1 rounded-md px-1' : 'px-2',
                        !editingDisabled && c.id !== null && dropTarget === c.id && DROP_OUTLINE
                      )}
                      onDrop={(e) => drop(e, c.id)}
                    >
                      {c.id ? (
                        <AttachmentCategory
                          name={c.name}
                          disabled={editingDisabled}
                          revealRequest={reveal?.categoryId === c.id ? reveal : undefined}
                          onRename={(name) => {
                            if (
                              !name ||
                              name === c.name ||
                              draft.categories.some(
                                (other) =>
                                  other.id !== c.id &&
                                  packageAttachmentKey(other.name) === packageAttachmentKey(name)
                              )
                            ) {
                              return
                            }
                            update({
                              ...draft,
                              categories: draft.categories.map((category) =>
                                category.id === c.id ? { ...category, name } : category
                              )
                            })
                          }}
                          deleteButton={
                            <AttachmentDeleteButton
                              label={t('Delete category')}
                              prompt={t('Delete “{{name}}”?', { name: c.name })}
                              confirmLabel={t('Delete')}
                              blockedReason={
                                files.some((f) => f.categoryId === c.id)
                                  ? t('Move or delete the files in this category first.')
                                  : undefined
                              }
                              disabled={editingDisabled}
                              onConfirm={() =>
                                update({
                                  ...draft,
                                  categories: draft.categories.filter(
                                    (category) => category.id !== c.id
                                  )
                                })
                              }
                            />
                          }
                        >
                          {rows}
                        </AttachmentCategory>
                      ) : (
                        rows
                      )}
                    </div>
                  )
                })}
                <input
                  type="file"
                  multiple
                  hidden
                  ref={input}
                  onChange={(e) => {
                    void accept(
                      Array.from(e.target.files ?? [], (file) => ({ file })),
                      null
                    )
                    e.target.value = ''
                  }}
                />
              </fieldset>
            </Tabs.Content>
            {resourceTabs.map(({ kind, resources }) => (
              <Tabs.Content
                key={kind}
                value={kind}
                className="flex min-h-0 min-w-0 flex-1 flex-col"
              >
                <PackageAttachmentResourceTab
                  kind={kind}
                  resources={resources}
                  excluded={excludedResources}
                  renderRemoval={(resource) =>
                    removableResourceKeys.has(packageResourceKey(resource)) ? (
                      <div
                        data-slot="attachment-row-actions"
                        className={attachmentRowActionsClassName}
                      >
                        <AttachmentDeleteButton
                          label={t('Remove {{name}}', { name: resource.name })}
                          prompt={t('Remove “{{name}}”?', { name: resource.name })}
                          confirmLabel={t('Remove')}
                          disabled={editingDisabled}
                          onConfirm={() => removeResource(resource)}
                        />
                      </div>
                    ) : null
                  }
                  disabled={editingDisabled}
                  onToggle={(key, included) => {
                    const current = draftRef.current
                    const excluded = new Set(current.excludedResourceKeys)
                    if (included) excluded.delete(key)
                    else excluded.add(key)
                    update({ ...current, excludedResourceKeys: [...excluded] })
                  }}
                  onUpload={(file) => void uploadResource(kind, file)}
                />
              </Tabs.Content>
            ))}
          </Tabs.Root>
        </div>
        <div
          role="separator"
          tabIndex={0}
          aria-label={t('Resize attachments panel')}
          aria-orientation="horizontal"
          aria-controls={panesId}
          aria-valuemin={MIN_PANE_HEIGHT}
          aria-valuemax={MAX_PANE_HEIGHT}
          aria-valuenow={paneHeight}
          aria-valuetext={`${paneHeight}px`}
          className="group mx-auto grid h-6 w-24 cursor-ns-resize touch-none select-none place-items-center rounded-full outline-none focus-visible:keyboard-focus [@media(pointer:coarse)]:h-11"
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0) return
            event.currentTarget.setPointerCapture(event.pointerId)
            resizeDrag.current = {
              pointerId: event.pointerId,
              startY: event.clientY,
              startHeight: paneHeight,
              handle: event.currentTarget,
              scrollBody: event.currentTarget.closest<HTMLElement>('[data-workflow-body]')
            }
          }}
          onPointerMove={(event) => {
            const drag = resizeDrag.current
            if (drag?.pointerId === event.pointerId) {
              resizePanes(drag.startHeight + event.clientY - drag.startY)
            }
          }}
          onLostPointerCapture={(event) => {
            if (resizeDrag.current?.pointerId === event.pointerId) resizeDrag.current = null
          }}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
            event.preventDefault()
            resizePanes(
              paneHeight + (event.key === 'ArrowDown' ? PANE_RESIZE_STEP : -PANE_RESIZE_STEP)
            )
          }}
        >
          <span
            aria-hidden="true"
            className="h-1 w-12 rounded-full bg-muted-foreground/40 transition-colors group-hover:bg-muted-foreground group-focus-visible:bg-muted-foreground group-active:bg-foreground"
          />
        </div>
      </div>
      {progress !== null && (
        <div className="flex items-center gap-2 px-3 py-2">
          <progress aria-label={t('Upload progress')} max="100" value={progress} />
          <Button variant="ghost" size="sm" onClick={() => controller.current?.abort()}>
            {t('Cancel')}
          </Button>
        </div>
      )}
      {skipped > 0 && (
        <div className="px-3 pb-3">
          <InlineNotice>
            {t('{{count}} items were skipped (hidden files, system files or links)', {
              count: skipped,
              defaultValue_one: '{{count}} item was skipped (hidden files, system files or links)'
            })}
          </InlineNotice>
        </div>
      )}
    </section>
  )
}
