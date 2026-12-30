import type { SourceImport } from '@/components/source-editor/SourceEditor'
import {
  MarkdownDraft,
  MarkdownSwitch,
  PreviewBoundary
} from '@/components/source-editor/MarkdownDraft'
import { SourceReader } from '@/components/source-editor/SourceSurface'
import { AgentMarkdown } from '@/components/streamdown/AgentMarkdown'
import { useRetainedDialogValue } from '@/components/ui/use-retained-dialog-value'
import { fieldErrorClassName } from '@/components/ui/notice-chrome'
import { TooltipProvider } from '@/components/ui/tooltip'
/* Hallmark · pre-emit critique: P5 H5 E4 S5 R5 V4 */
import type { TFunction } from 'i18next'
import { AlertTriangle, ChevronDown, FileUp, Upload, X } from 'lucide-react'
import { Dialog, RadioGroup } from 'radix-ui'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

import type { SkillDetailView } from '../../../../shared/settings'
import type { SkillPackageFileInfo, SkillReference } from '@aipoch/skills/document'
import { serializePersonalSkillDocument } from '@aipoch/skills/document'
import { isSkillPackageBudgetedPath, SKILL_IMPORT_LIMITS } from '@aipoch/skills/document'
import { parseSkillDocument, parseSkillDocumentWithStatus } from '@aipoch/skills/document'
import { Alert } from '@/components/ui/alert'
import { FileDropOverlay } from '@/components/FileDropOverlay'
import { Button } from '@/components/ui/button'
import { isSafeSkillReferenceName } from '@aipoch/skills/document'
import { Input } from '@/components/ui/input'
import {
  dialogBodyClassName,
  dialogDescriptionClassName,
  dialogFooterClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import { Textarea } from '@/components/ui/textarea'
import { useFileDropZone } from '@/hooks/useFileDropZone'
import { useSettingsStore } from '@/stores/settings-store'
import { SettingsEditorActions, SettingsIconAction, SettingsLoadNotice } from './SettingsLayout'

type SkillEditorReference = SkillReference & { sizeBytes?: number }

export type SkillDraft = {
  etag?: string
  id?: string
  name: string
  description: string
  body: string
  metadata?: Record<string, string>
  references?: SkillEditorReference[]
  packageFiles?: SkillPackageFileInfo[]
}

const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SKILL_NAME_MAX_LENGTH = 64

// Reserved name namespaces a user-authored skill may not claim (mirrors the main-process rule):
// `os-` is the app's own materialized prefix, `mcp-` is reserved for MCP-provided skills.
const RESERVED_SKILL_NAME_PREFIXES = ['os-', 'mcp-']

const utf8ByteLength = (value: string): number => new TextEncoder().encode(value).byteLength

const formatBytes = (bytes: number, locale: string): string => {
  const units = [
    { size: 1024 * 1024, suffix: 'MB' },
    { size: 1024, suffix: 'KB' }
  ]
  const unit = units.find((candidate) => bytes >= candidate.size)
  if (!unit) return `${bytes} B`
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(
    bytes / unit.size
  )} ${unit.suffix}`
}

const isEditorManagedPackagePath = (path: string): boolean => {
  if (path === 'SKILL.md') return true
  if (!path.startsWith('references/')) return false
  return !path.slice('references/'.length).includes('/')
}

const getPreservedPackageFiles = (
  packageFiles: readonly SkillPackageFileInfo[]
): SkillPackageFileInfo[] =>
  packageFiles.filter(
    (file) => isSkillPackageBudgetedPath(file.path) && !isEditorManagedPackagePath(file.path)
  )

type SkillBudgetViolation =
  { kind: 'fileSize'; path: string } | { kind: 'fileCount' } | { kind: 'totalSize' }

type SkillBudgetEvaluation = {
  totalBytes: number
  violation: SkillBudgetViolation | null
}

const evaluateSkillBudget = (
  documentBytes: number,
  references: ReadonlyArray<{ path: string; sizeBytes: number }>,
  preservedFiles: readonly SkillPackageFileInfo[]
): SkillBudgetEvaluation => {
  const packageFiles = [
    { path: 'SKILL.md', sizeBytes: documentBytes },
    ...references.map((reference) => ({
      path: `references/${reference.path}`,
      sizeBytes: reference.sizeBytes
    })),
    ...preservedFiles
  ]
  const totalBytes = packageFiles.reduce((total, file) => total + file.sizeBytes, 0)
  let violation: SkillBudgetViolation | null = null

  const oversizedFile = packageFiles.find(
    (file) => file.sizeBytes > SKILL_IMPORT_LIMITS.maxFileBytes
  )
  if (oversizedFile) {
    violation = { kind: 'fileSize', path: oversizedFile.path }
  } else if (packageFiles.length > SKILL_IMPORT_LIMITS.maxFiles) {
    violation = { kind: 'fileCount' }
  } else if (totalBytes > SKILL_IMPORT_LIMITS.maxTotalBytes) {
    violation = { kind: 'totalSize' }
  }

  return { totalBytes, violation }
}

const budgetViolationMessage = (
  violation: SkillBudgetViolation,
  t: TFunction,
  locale: string
): string => {
  switch (violation.kind) {
    case 'fileSize':
      return t('{{file}} exceeds the {{limit}} per-file limit.', {
        file: violation.path,
        limit: formatBytes(SKILL_IMPORT_LIMITS.maxFileBytes, locale)
      })
    case 'fileCount':
      return t('A skill package can contain at most {{limit}} files.', {
        limit: SKILL_IMPORT_LIMITS.maxFiles
      })
    case 'totalSize':
      return t('The skill package exceeds the {{limit}} total size limit.', {
        limit: formatBytes(SKILL_IMPORT_LIMITS.maxTotalBytes, locale)
      })
  }
}

// Reads a File as base64 (for binary-safe reference transport to the main process).
const fileToBase64 = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
    reader.onerror = () => reject(reader.error ?? new Error())
    reader.readAsDataURL(file)
  })

export type SkillEditorLeaveState = { dirty: boolean; busy: boolean }

type SkillEditorProps = {
  onLeaveStateChange?: (state: SkillEditorLeaveState | null) => void
  savingExternally?: boolean
  initial: SkillDraft
  onCancel: () => void
  onSave: (draft: SkillDraft) => Promise<void>
}

const SkillEditorAlert = ({ message }: { message: string }): React.JSX.Element => (
  <Alert level="warning" variant="inline" role="alert" className="mt-2" description={message} />
)

// Create/edit form for a personal skill: Identity (name/description) + Content (SKILL.md body).
// Pasting a full SKILL.md with a frontmatter block auto-fills name/description.
const SkillEditor = ({
  initial,
  onCancel,
  onSave,
  onLeaveStateChange,
  savingExternally = false
}: SkillEditorProps): React.JSX.Element => {
  const { t, i18n } = useTranslation()
  const { t: tCommon } = useTranslation()
  const isCreate = !initial.id
  const skills = useSettingsStore((state) => state.skills)
  const preservedPackageFiles = useMemo(
    () => getPreservedPackageFiles(initial.packageFiles ?? []),
    [initial.packageFiles]
  )
  const maxReferenceFiles = Math.max(
    0,
    SKILL_IMPORT_LIMITS.maxFiles - 1 - preservedPackageFiles.length
  )
  const [name, setName] = useState(initial.name)
  const [description, setDescription] = useState(initial.description)
  // Body history owns auto-filled fields only until the user edits them independently.
  const manualEdits = useRef({ name: 0, description: 0 })
  const [body, setBody] = useState(initial.body)
  const [metadata, setMetadata] = useState(initial.metadata)
  const [frontmatterImportMode, setFrontmatterImportMode] = useState(false)
  const lastValidImportedIdentity = useRef<{ name?: string; description?: string } | undefined>(
    undefined
  )
  const [contentMode, setContentMode] = useState<'write' | 'upload'>('write')
  const [references, setReferences] = useState<SkillEditorReference[]>(() =>
    (initial.references ?? []).map((ref) => ({
      path: ref.path,
      dataBase64: ref.dataBase64,
      sizeBytes: ref.sizeBytes ?? 0
    }))
  )
  const [advancedOpen, setAdvancedOpen] = useState(
    (initial.references?.length ?? 0) > 0 || preservedPackageFiles.length > 0
  )
  const [saving, setSaving] = useState(false)
  const [importingContent, setImportingContent] = useState(false)
  const [addingReferences, setAddingReferences] = useState(false)
  const [referenceProgress, setReferenceProgress] = useState<{
    completed: number
    total: number
  } | null>(null)
  const [referenceError, setReferenceError] = useState<string | null>(null)
  const [contentImportError, setContentImportError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)

  const dirty =
    name !== initial.name ||
    description !== initial.description ||
    body !== initial.body ||
    JSON.stringify(metadata ?? {}) !== JSON.stringify(initial.metadata ?? {}) ||
    references.length !== (initial.references?.length ?? 0) ||
    references.some(
      (reference, index) =>
        reference.path !== initial.references?.[index]?.path ||
        reference.dataBase64 !== initial.references?.[index]?.dataBase64
    )
  const busy = saving || savingExternally || addingReferences || importingContent
  useLayoutEffect(() => {
    onLeaveStateChange?.({ dirty, busy })
  }, [dirty, busy, onLeaveStateChange])
  useLayoutEffect(() => () => onLeaveStateChange?.(null), [onLeaveStateChange])

  const currentName = name.trim()

  // Validates the immutable name against the same rules the main process enforces, plus a live
  // collision check against already-loaded personal skills. Only meaningful when creating.
  const nameError = useMemo((): string | null => {
    if (!isCreate) return null
    if (!currentName) return t('Name is required.')
    if (!SKILL_NAME_PATTERN.test(currentName) || currentName.length > SKILL_NAME_MAX_LENGTH) {
      return t('Use up to 64 lowercase letters, numbers, and single hyphens.')
    }
    if (RESERVED_SKILL_NAME_PREFIXES.some((prefix) => currentName.startsWith(prefix))) {
      // Intl joins the prefixes with the locale's own "or" — a hardcoded ' or ' would leak
      // English into the zh sentence, which uses 「或」 with no surrounding spaces.
      const prefixes = new Intl.ListFormat(i18n.language, {
        style: 'short',
        type: 'disjunction'
      }).format(RESERVED_SKILL_NAME_PREFIXES)
      return t("Can't start with {{prefixes}}.", { prefixes })
    }
    if (skills.some((entry) => entry.id === `personal-${currentName}`)) {
      return t('A skill with this name already exists.')
    }
    return null
  }, [isCreate, currentName, skills, t, i18n.language])

  const importedContent = frontmatterImportMode ? parseSkillDocument(body) : undefined
  const persistedBody = importedContent?.hasFrontmatter ? importedContent.body : body
  const persistedMetadata = importedContent?.hasFrontmatter ? importedContent.metadata : metadata
  const frontmatterEnd = importedContent?.hasFrontmatter
    ? body.length - importedContent.body.length
    : 0
  const metadataEntries = Object.entries(persistedMetadata ?? {})
  const documentBytes = useMemo(
    () =>
      utf8ByteLength(
        serializePersonalSkillDocument({
          name: currentName,
          description: description.trim(),
          body: persistedBody,
          metadata: persistedMetadata
        })
      ),
    [currentName, description, persistedBody, persistedMetadata]
  )
  const budgetEvaluation = useMemo(
    () =>
      evaluateSkillBudget(
        documentBytes,
        references.map((reference) => ({
          path: reference.path,
          sizeBytes: reference.sizeBytes ?? 0
        })),
        preservedPackageFiles
      ),
    [documentBytes, references, preservedPackageFiles]
  )
  const { totalBytes } = budgetEvaluation
  const budgetError = budgetEvaluation.violation
    ? budgetViolationMessage(budgetEvaluation.violation, t, i18n.language)
    : null
  const canSave =
    currentName.length > 0 &&
    persistedBody.trim().length > 0 &&
    !nameError &&
    !budgetError &&
    !saving &&
    !addingReferences

  // Plain source edits are always literal body content and keep the separately displayed metadata.
  // In import mode changed frontmatter fields sync identity; removing it clears derived metadata.
  const handleBodyChange = (value: string): void => {
    if (frontmatterImportMode) {
      const parsed = parseSkillDocumentWithStatus(value)
      if (parsed.hasFrontmatter) {
        if (parsed.frontmatterValid) {
          // A transient YAML error must not erase the comparison baseline for untouched fields.
          const previous = lastValidImportedIdentity.current
          if (
            isCreate &&
            parsed.name !== undefined &&
            (previous ? parsed.name !== previous.name : !name.trim())
          ) {
            setName(parsed.name)
          }
          if (
            parsed.description !== undefined &&
            (previous ? parsed.description !== previous.description : !description.trim())
          ) {
            setDescription(parsed.description)
          }
          lastValidImportedIdentity.current = {
            name: parsed.name,
            description: parsed.description
          }
        }
        setMetadata(parsed.metadata)
      } else {
        lastValidImportedIdentity.current = undefined
        setMetadata(undefined)
        setFrontmatterImportMode(false)
      }
    }
    setBody(value)
  }

  // Explicit paste/upload/drop imports opt into frontmatter semantics. The raw block remains visible
  // in the editor so users can edit or remove it; it is stripped only from the persisted body.
  const importContent = (value: string, revision = manualEdits.current): void => {
    const parsed = parseSkillDocumentWithStatus(value)
    lastValidImportedIdentity.current =
      parsed.hasFrontmatter && parsed.frontmatterValid
        ? { name: parsed.name, description: parsed.description }
        : undefined
    if (parsed.hasFrontmatter) {
      if (revision.name === manualEdits.current.name && isCreate && parsed.name && !name.trim())
        setName(parsed.name)
      if (
        revision.description === manualEdits.current.description &&
        parsed.description &&
        !description.trim()
      )
        setDescription(parsed.description)
      setMetadata(parsed.metadata)
      setFrontmatterImportMode(true)
    } else {
      setMetadata(undefined)
      setFrontmatterImportMode(false)
    }
    setBody(value)
  }

  // Keep history StateEffect callbacks reading current React state instead of
  // stale closures captured when the paste or frontmatter removal occurred.
  const importHandlersRef = useRef({ handleBodyChange, importContent })
  useLayoutEffect(() => {
    importHandlersRef.current = { handleBodyChange, importContent }
  })

  const importTransition = (paste: boolean): SourceImport => {
    const previous = lastValidImportedIdentity.current
    const previousName = name
    const previousDescription = description
    const previousMetadata = metadata
    const previousImportMode = frontmatterImportMode
    const revision = { ...manualEdits.current }
    return {
      apply: paste
        ? (text) => importHandlersRef.current.importContent(text, revision)
        : (text) => importHandlersRef.current.handleBodyChange(text),
      revert: (text) => {
        if (paste && revision.name === manualEdits.current.name) setName(previousName)
        if (paste && revision.description === manualEdits.current.description)
          setDescription(previousDescription)
        setMetadata(previousMetadata)
        setFrontmatterImportMode(previousImportMode)
        lastValidImportedIdentity.current = previous
        setBody(text)
      }
    }
  }

  // Uploads a text/markdown file into the content body, then flips back to the Write editor.
  const importContentFile = async (file: File): Promise<void> => {
    if (busy) return
    setContentImportError(null)
    if (file.size > SKILL_IMPORT_LIMITS.maxFileBytes) {
      setContentImportError(
        t('The selected content file exceeds the {{limit}} per-file limit.', {
          limit: formatBytes(SKILL_IMPORT_LIMITS.maxFileBytes, i18n.language)
        })
      )
      return
    }

    setImportingContent(true)
    try {
      importContent(await file.text())
      setContentMode('write')
    } catch (error) {
      setContentImportError(
        error instanceof Error && error.message
          ? error.message
          : t('Unable to read the selected content file.')
      )
    } finally {
      setImportingContent(false)
    }
  }

  const uploadContent = (): void => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.md,.markdown,.txt,text/*'
    input.onchange = () => {
      const file = input.files?.[0]
      if (file) void importContentFile(file)
    }
    input.click()
  }

  // Loads the first dropped text file into the body — the drop counterpart of uploadContent().
  const dropContent = async (files: File[]): Promise<void> => {
    const file = files[0]
    if (file) await importContentFile(file)
  }

  // Adds one or more supporting files to the references list (base64-encoded), replacing any
  // existing entry with the same name.
  const addReferences = async (files: File[]): Promise<void> => {
    if (busy || files.length === 0) return

    setReferenceError(null)
    if (files.some((file) => !isSafeSkillReferenceName(file.name))) {
      setReferenceError(t('Use a safe filename without path separators or reserved characters.'))
      return
    }
    const selected = new Map<string, File>()
    for (const file of files) selected.set(file.name, file)
    const retained = references.filter((reference) => !selected.has(reference.path))
    const prospectiveBudget = evaluateSkillBudget(
      documentBytes,
      [
        ...retained.map((reference) => ({
          path: reference.path,
          sizeBytes: reference.sizeBytes ?? 0
        })),
        ...[...selected.values()].map((file) => ({
          path: file.name,
          sizeBytes: file.size
        }))
      ],
      preservedPackageFiles
    )
    if (prospectiveBudget.violation) {
      setReferenceError(budgetViolationMessage(prospectiveBudget.violation, t, i18n.language))
      return
    }

    setAddingReferences(true)
    setReferenceProgress({ completed: 0, total: selected.size })
    try {
      const added: SkillEditorReference[] = []
      for (const file of selected.values()) {
        added.push({
          path: file.name,
          sizeBytes: file.size,
          dataBase64: await fileToBase64(file)
        })
        setReferenceProgress({ completed: added.length, total: selected.size })
      }
      setReferences([...retained, ...added])
    } catch (error) {
      setReferenceError(
        error instanceof Error && error.message
          ? error.message
          : t('Unable to read the selected reference files.')
      )
    } finally {
      setAddingReferences(false)
      setReferenceProgress(null)
    }
  }

  // Each content area is its own drop zone with an independent overlay state.
  const contentDrop = useFileDropZone({
    enabled: !busy,
    onFiles: (files) => void dropContent(files)
  })
  const referenceDrop = useFileDropZone({
    enabled: !busy,
    onFiles: (files) => void addReferences(files)
  })

  const handleSave = async (): Promise<void> => {
    if (!canSave || busy) return
    setSaveError(null)
    setSaving(true)
    try {
      await onSave({
        id: initial.id,
        etag: initial.etag,
        name: currentName,
        description: description.trim(),
        body: persistedBody,
        metadata: persistedMetadata,
        references: references.map((ref) => ({ path: ref.path, dataBase64: ref.dataBase64 }))
      })
    } catch (error) {
      setSaveError(
        error instanceof Error && error.message ? error.message : t('Unable to save this skill.')
      )
    } finally {
      setSaving(false)
    }
  }

  return (
    <TooltipProvider delayDuration={200}>
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 overflow-y-auto">
          <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4 p-5">
            <label data-slot="settings-editor-field" className="grid min-w-0 gap-1.5">
              <span className="text-sm font-medium text-foreground">{t('Name')}</span>
              <Input
                aria-label={t('Skill name')}
                value={name}
                onChange={
                  isCreate
                    ? (event) => {
                        manualEdits.current.name++
                        setName(event.target.value)
                      }
                    : undefined
                }
                disabled={!isCreate}
                aria-invalid={nameError ? true : undefined}
                placeholder={t('e.g. changelog-style')}
              />
              {nameError ? <span className={fieldErrorClassName}>{nameError}</span> : null}
            </label>
            <label data-slot="settings-editor-field" className="grid min-w-0 gap-1.5">
              <span className="text-sm font-medium text-foreground">{t('Description')}</span>
              <Textarea
                aria-label={t('Skill description')}
                value={description}
                onChange={(event) => {
                  manualEdits.current.description++
                  setDescription(event.target.value)
                }}
                rows={2}
                placeholder={t(
                  'One sentence — what does this skill teach the agent, and when does it apply?'
                )}
                className="resize-none text-sm"
              />
              <span className="text-xs text-muted-foreground">
                {t('This is how the agent decides when to use the skill — be specific.')}
              </span>
            </label>
            <div data-slot="settings-editor-field" className="grid min-w-0 gap-1.5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-sm font-medium text-foreground">{t('Content')}</p>
                  <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                    {t('Markdown shown to the agent when the skill is invoked.')}
                  </p>
                </div>
                <RadioGroup.Root
                  aria-label={t('Content mode')}
                  value={contentMode}
                  onValueChange={(value) => setContentMode(value as 'write' | 'upload')}
                  orientation="horizontal"
                  className="inline-flex shrink-0 items-center rounded-lg bg-muted p-0.5"
                >
                  <RadioGroup.Item
                    value="write"
                    className={`inline-flex h-7 items-center rounded-md px-2.5 text-sm transition-colors motion-reduce:transition-none ${
                      contentMode === 'write'
                        ? 'bg-card font-medium text-foreground shadow-sm'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {t('Write')}
                  </RadioGroup.Item>
                  <RadioGroup.Item
                    value="upload"
                    className={`inline-flex h-7 items-center rounded-md px-2.5 text-sm transition-colors motion-reduce:transition-none ${
                      contentMode === 'upload'
                        ? 'bg-card font-medium text-foreground shadow-sm'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {t('Upload')}
                  </RadioGroup.Item>
                </RadioGroup.Root>
              </div>

              {/* Keep MarkdownDraft mounted across Write/Upload switches so undo history and preview state survive. */}
              <div hidden={contentMode !== 'write'}>
                <MarkdownDraft
                  documentId={initial.id ?? 'new-skill'}
                  language={frontmatterImportMode ? 'skill' : 'markdown'}
                  hidden={contentMode !== 'write'}
                  contentAttributes={{ 'aria-label': t('Skill body') }}
                  value={body}
                  disabled={busy}
                  previewBody={<AgentMarkdown content={persistedBody} allowMedia={false} />}
                  metadata={
                    frontmatterImportMode && metadataEntries.length > 0 ? (
                      <pre
                        aria-label={t('Skill metadata')}
                        className="mb-3 whitespace-pre-wrap break-words text-xs text-muted-foreground"
                      >
                        {JSON.stringify(persistedMetadata, null, 2)}
                      </pre>
                    ) : undefined
                  }
                  onChange={handleBodyChange}
                  onPasteText={(text) =>
                    parseSkillDocument(text).hasFrontmatter ? importTransition(true) : undefined
                  }
                  onImportChange={
                    frontmatterImportMode
                      ? (getText, changedFrom) =>
                          changedFrom <= frontmatterEnd &&
                          !parseSkillDocument(getText()).hasFrontmatter
                            ? importTransition(false)
                            : undefined
                      : undefined
                  }
                  onFileDrop={(file) => void importContentFile(file)}
                  placeholder={'# Instructions\n\nStep-by-step guidance for the agent…'}
                  className="h-80 min-h-64 flex-none resize-y overflow-hidden rounded-lg border border-input"
                />
                <p className="mt-1.5 text-xs text-muted-foreground">
                  <Trans
                    i18nKey="Paste a full SKILL.md — if it has a <code>---</code> metadata block at the top, the fields above auto-fill."
                    components={{ code: <code className="font-mono" /> }}
                  />
                </p>
                {!frontmatterImportMode && metadataEntries.length > 0 ? (
                  <div
                    aria-label={t('Skill metadata')}
                    className="mt-3 flex items-start justify-between gap-3 rounded-lg border border-border bg-muted/30 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-foreground">{t('Saved metadata')}</p>
                      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        {metadataEntries.map(([key, value]) => (
                          <span key={key} className="break-all">
                            {key}: {value}
                          </span>
                        ))}
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={t('Clear skill metadata')}
                      onClick={() => setMetadata(undefined)}
                    >
                      {t('Clear')}
                    </Button>
                  </div>
                ) : null}
              </div>
              {contentMode === 'upload' ? (
                <button
                  type="button"
                  onClick={uploadContent}
                  {...contentDrop.dropZoneProps}
                  className="relative flex w-full flex-col items-center gap-2 rounded-lg border border-dashed border-border px-6 py-8 text-center transition-colors motion-reduce:transition-none hover:bg-muted/50"
                >
                  {contentDrop.isDragging ? (
                    <FileDropOverlay label={t('Drop to upload')} className="rounded-lg" />
                  ) : null}
                  <Upload className="size-5 text-muted-foreground" aria-hidden="true" />
                  <span className="text-sm font-medium text-foreground">
                    {t('Upload a SKILL.md or text file')}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {t('Its contents fill the editor; switch back to Write to tweak.')}
                  </span>
                </button>
              ) : null}
              {contentImportError ? <SkillEditorAlert message={contentImportError} /> : null}
            </div>

            <div>
              <button
                type="button"
                aria-expanded={advancedOpen}
                aria-controls="skill-advanced-settings"
                onClick={() => setAdvancedOpen((open) => !open)}
                className="flex min-h-8 w-full items-center gap-2 rounded-lg py-1.5 text-left text-sm font-medium whitespace-nowrap text-foreground transition-colors duration-150 outline-none motion-reduce:transition-none hover:text-primary focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <ChevronDown
                  className={`size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none ${
                    advancedOpen ? '' : '-rotate-90'
                  }`}
                  aria-hidden="true"
                />
                {t('Advanced settings')}
              </button>

              {advancedOpen ? (
                <section id="skill-advanced-settings" className="mt-3">
                  <div>
                    <h2 className="text-sm font-medium text-foreground">{t('References')}</h2>
                    <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                      {t(
                        'Supporting files (scripts, templates, data) the skill can read at runtime.'
                      )}
                    </p>
                  </div>

                  <p
                    aria-label={t('Skill package usage')}
                    className="mt-2 text-xs text-muted-foreground"
                  >
                    {t('References: {{count}} / {{limit}}; package: {{size}} / {{total}}', {
                      count: references.length,
                      limit: maxReferenceFiles,
                      size: formatBytes(totalBytes, i18n.language),
                      total: formatBytes(SKILL_IMPORT_LIMITS.maxTotalBytes, i18n.language)
                    })}
                  </p>
                  {preservedPackageFiles.length > 0 ? (
                    <div
                      aria-label={t('Preserved package files')}
                      className="mt-3 rounded-lg border border-border bg-muted/20 px-3 py-2"
                    >
                      <p className="text-xs font-medium text-foreground">
                        {t('Preserved package files')} ({preservedPackageFiles.length})
                      </p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {t('These files stay unchanged when you save in the editor.')}
                      </p>
                      <ul className="mt-1 max-h-36 divide-y divide-border overflow-y-auto">
                        {preservedPackageFiles.map((file) => (
                          <li key={file.path} className="flex items-center gap-2 py-1.5">
                            <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                              {file.path}
                            </span>
                            <span className="shrink-0 text-xs text-muted-foreground">
                              {formatBytes(file.sizeBytes, i18n.language)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {referenceError ? <SkillEditorAlert message={referenceError} /> : null}
                  {referenceProgress ? (
                    <p aria-live="polite" className="mt-2 text-xs text-muted-foreground">
                      {t('Reading reference files... {{completed}} / {{total}}', referenceProgress)}
                    </p>
                  ) : null}

                  <label
                    {...referenceDrop.dropZoneProps}
                    aria-busy={addingReferences}
                    className="relative mt-3 flex cursor-pointer flex-col items-center gap-2 rounded-lg border border-dashed border-border px-6 py-6 text-center transition-colors motion-reduce:transition-none hover:bg-muted/50 focus-within:ring-3 focus-within:ring-ring/50"
                  >
                    {referenceDrop.isDragging ? (
                      <FileDropOverlay label={t('Drop reference files')} className="rounded-lg" />
                    ) : null}
                    <input
                      type="file"
                      multiple
                      aria-label={t('Add reference files')}
                      disabled={addingReferences}
                      className="sr-only"
                      onChange={(event) => void addReferences(Array.from(event.target.files ?? []))}
                    />
                    <FileUp className="size-5 text-muted-foreground" aria-hidden="true" />
                    <span className="text-sm font-medium text-foreground">
                      {t('Drop reference files or click to browse')}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      <Trans
                        i18nKey="Saved under <code>references/</code> in the skill."
                        components={{ code: <code className="font-mono" /> }}
                      />
                    </span>
                  </label>

                  {references.length > 0 ? (
                    <ul className="mt-3 flex flex-col divide-y divide-border">
                      {references.map((ref) => (
                        <li key={ref.path} className="flex items-center gap-2 py-2 text-sm">
                          <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                            references/{ref.path}
                          </span>
                          <span className="shrink-0 text-xs text-muted-foreground">
                            {formatBytes(ref.sizeBytes ?? 0, i18n.language)}
                          </span>
                          <SettingsIconAction
                            label={`Remove ${ref.path}`}
                            icon={X}
                            onClick={() => {
                              setReferences((prev) => prev.filter((item) => item.path !== ref.path))
                              setReferenceError(null)
                            }}
                            className="size-6"
                            danger
                          />
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </section>
              ) : null}
            </div>
            {budgetError ? <SkillEditorAlert message={budgetError} /> : null}
            {saveError ? <SkillEditorAlert message={saveError} /> : null}
          </fieldset>
        </div>

        <SettingsEditorActions busy={busy} className="flex shrink-0 justify-end bg-card px-5 py-3">
          <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
            {tCommon('Cancel')}
          </Button>
          <Button
            type="button"
            onClick={() => void handleSave()}
            disabled={!canSave || busy}
            aria-busy={saving || savingExternally}
          >
            {saving ? t('Saving…') : initial.id ? t('Save changes') : t('Create skill')}
          </Button>
        </SettingsEditorActions>
      </div>
    </TooltipProvider>
  )
}

type SkillEditLoaderProps = {
  onLeaveStateChange?: (state: SkillEditorLeaveState | null) => void
  onSaved?: () => void
  skillId: string
  onDone: () => void
}

const toSkillDraft = (detail: SkillDetailView): SkillDraft => ({
  id: detail.id,
  etag: detail.etag,
  name: detail.name,
  description: detail.description,
  body: detail.body,
  metadata: detail.metadata,
  references: detail.references.map((reference) => ({
    path: reference.path,
    sizeBytes: reference.sizeBytes
  })),
  packageFiles: detail.packageFiles
})

// Loads an existing personal skill's content, then renders the editor pre-filled.
const SkillEditLoader = ({
  skillId,
  onDone,
  onSaved,
  onLeaveStateChange
}: SkillEditLoaderProps): React.JSX.Element => {
  const { t } = useTranslation()
  const updateSkill = useSettingsStore((state) => state.updateSkill)
  const [draft, setDraft] = useState<SkillDraft | null>(null)
  const [conflict, setConflict] = useState<{ draft: SkillDraft; latest: SkillDraft } | null>(null)
  const [previewConflict, setPreviewConflict] = useState(false)
  const dialogConflict = useRetainedDialogValue(conflict)
  const [resolving, setResolving] = useState(false)
  const [conflictError, setConflictError] = useState<string | null>(null)
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error' | 'not-found'>('loading')
  const loadRequestRef = useRef(0)

  const requestDetail = useCallback(
    (requestId: number): void => {
      void window.api.settings.getSkillDetail(skillId).then(
        (detail) => {
          if (loadRequestRef.current !== requestId) return
          if (!detail.etag) {
            setLoadState('error')
            return
          }
          setDraft(toSkillDraft(detail))
          setLoadState('ready')
        },
        (error) => {
          if (loadRequestRef.current !== requestId) return
          const message = error instanceof Error ? error.message : String(error)
          setLoadState(message.includes(`Unknown skill: ${skillId}`) ? 'not-found' : 'error')
        }
      )
    },
    [skillId]
  )

  const loadDetail = useCallback((): void => {
    const requestId = ++loadRequestRef.current
    setDraft(null)
    setLoadState('loading')
    requestDetail(requestId)
  }, [requestDetail])

  useEffect(() => {
    requestDetail(++loadRequestRef.current)
    return () => {
      loadRequestRef.current += 1
    }
  }, [requestDetail])

  if (!draft) {
    if (loadState === 'not-found') {
      return (
        <div role="alert" className="flex min-h-64 justify-center p-5">
          <Alert
            level="error"
            icon={AlertTriangle}
            title={t('This Skill is no longer available.')}
            actions={{ primary: { label: t('Back'), onClick: onDone } }}
          />
        </div>
      )
    }
    return (
      <div className="p-5">
        <SettingsLoadNotice
          state={loadState === 'error' ? 'error' : 'loading'}
          loadingLabel={t('Loading Skill…')}
          errorMessage={t('Open-Science could not load this Skill.')}
          onRetry={loadDetail}
        />
      </div>
    )
  }

  const saveDraft = async (next: SkillDraft): Promise<void> => {
    // Optional API preconditions preserve old clients; the editor never performs a blind write.
    if (!next.etag) throw new Error(t('Open-Science could not load this Skill.'))
    try {
      await updateSkill({
        id: next.id ?? skillId,
        etag: next.etag,
        description: next.description,
        body: next.body,
        metadata: next.metadata,
        references: next.references
      })
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('This Skill changed.')) throw error
      const detail = await window.api.settings.getSkillDetail(skillId)
      if (!detail.etag) throw new Error(t('Open-Science could not load this Skill.'))
      setPreviewConflict(false)
      setConflict({ draft: next, latest: toSkillDraft(detail) })
      setConflictError(null)
      return
    }
    setConflict(null)
    ;(onSaved ?? onDone)()
  }

  const overwrite = async (): Promise<void> => {
    if (!conflict || resolving) return
    setResolving(true)
    setConflictError(null)
    try {
      // Recheck the version that was reviewed; a later change needs another explicit decision.
      await saveDraft({ ...conflict.draft, etag: conflict.latest.etag })
    } catch (error) {
      setConflictError(error instanceof Error ? error.message : t('Unable to save this skill.'))
    } finally {
      setResolving(false)
    }
  }

  return (
    <>
      <SkillEditor
        key={draft.etag}
        initial={draft}
        onCancel={onDone}
        onSave={saveDraft}
        onLeaveStateChange={onLeaveStateChange}
        savingExternally={resolving}
      />
      <Dialog.Root
        open={conflict !== null}
        onOpenChange={(open) => {
          if (!open && !resolving) setConflict(null)
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className={dialogOverlayClassName} />
          <Dialog.Content
            className={dialogPanelClassName(
              'flex max-h-[85vh] w-[min(900px,calc(100vw-2rem))] flex-col p-0'
            )}
            onEscapeKeyDown={(event) => {
              if (resolving) event.preventDefault()
            }}
            onInteractOutside={(event) => event.preventDefault()}
          >
            <div className={dialogHeaderClassName}>
              <div>
                <Dialog.Title className={dialogTitleClassName}>
                  {t('Review Skill changes')}
                </Dialog.Title>
                <Dialog.Description className={dialogDescriptionClassName}>
                  {t('This Skill changed while you were editing. Your draft is preserved.')}
                </Dialog.Description>
              </div>
            </div>
            {dialogConflict ? (
              <div className={`${dialogBodyClassName} min-h-0 overflow-y-auto`}>
                <MarkdownSwitch preview={previewConflict} onChange={setPreviewConflict} />
                <div className="mt-2 grid gap-4 md:grid-cols-2">
                  {[
                    { id: 'draft', label: t('Your draft'), value: dialogConflict.draft },
                    { id: 'latest', label: t('Latest version'), value: dialogConflict.latest }
                  ].map(({ id, label, value }) => (
                    <section
                      key={id}
                      aria-label={label}
                      className="min-w-0 rounded-lg border border-border p-3"
                    >
                      <h3 className="mb-3 text-sm font-medium">{label}</h3>
                      <div hidden={previewConflict}>
                        <SourceReader
                          documentId={JSON.stringify([skillId, id, value.etag])}
                          language="skill"
                          className="h-64 text-xs"
                          value={serializePersonalSkillDocument(value)}
                          contentAttributes={{ 'aria-label': label }}
                          navigation="document"
                        />
                      </div>
                      {previewConflict && (
                        <PreviewBoundary onFailure={() => setPreviewConflict(false)}>
                          <div className="max-h-64 overflow-auto">
                            <pre className="mb-2 whitespace-pre-wrap break-words text-xs">
                              {serializePersonalSkillDocument({ ...value, body: '' })}
                            </pre>
                            <AgentMarkdown content={value.body} allowMedia={false} />
                          </div>
                        </PreviewBoundary>
                      )}
                      <h4 className="mb-1 mt-4 text-sm font-medium">{t('References')}</h4>
                      {value.references?.length ? (
                        <ul className="space-y-1 break-all font-mono text-xs">
                          {value.references.map((reference) => (
                            <li key={reference.path}>{reference.path}</li>
                          ))}
                        </ul>
                      ) : (
                        <p className="text-xs text-muted-foreground">{t('No reference files')}</p>
                      )}
                    </section>
                  ))}
                </div>
                <p className="mt-4 text-sm text-muted-foreground">
                  {t(
                    'Loading the latest version discards your draft. Overwriting replaces the editable content and removes reference files absent from your draft.'
                  )}
                </p>
                {conflictError ? <SkillEditorAlert message={conflictError} /> : null}
              </div>
            ) : null}
            <div className={`${dialogFooterClassName} flex-wrap`}>
              <Button variant="ghost" disabled={resolving} onClick={() => setConflict(null)}>
                {t('Keep editing')}
              </Button>
              <Button
                variant="outline"
                disabled={resolving}
                onClick={() => {
                  if (!conflict) return
                  setDraft(conflict.latest)
                  setConflict(null)
                }}
              >
                {t('Load latest version')}
              </Button>
              <Button disabled={resolving} onClick={() => void overwrite()}>
                {resolving ? t('Saving…') : t('Overwrite with my draft')}
              </Button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  )
}

export { SkillEditor, SkillEditLoader }
