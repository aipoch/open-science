import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import * as Dialog from './ui/dialog'
import { Button } from './ui/button'
import { ErrorNotice } from './error-notice'
import { InlineNotice } from './ui/inline-notice'
import { AgentMarkdown } from './streamdown/AgentMarkdown'
import { stageUploadFile } from '@/lib/upload-transfer'
import {
  PACKAGE_NOTE_INLINE_BYTES,
  type PackageNotePage,
  packageAttachmentKey,
  safePackageAttachmentName,
  type PackageAttachmentDraft
} from '../../../shared/package-attachment'
import type { PackageSelectionSummary } from '../../../shared/session-package'

type Selection = NonNullable<PackageSelectionSummary['packageAttachments']>
type Row = PackageAttachmentDraft['files'][number]
type Intake = { file: File; folder?: string }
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
async function droppedFiles(transfer: DataTransfer): Promise<{ items: Intake[]; skipped: number }> {
  const nativeRoots = Array.from(transfer.files)

  const items: Intake[] = []
  let skipped = 0
  const entries = Array.from(transfer.items, (item) => item.webkitGetAsEntry?.()).filter(
    (e): e is FileSystemEntry => !!e
  )
  const allowed = await window.api.packageAttachments?.expandDroppedPaths?.(nativeRoots)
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
  onSize: (size: number) => void
  onBusy: (busy: boolean) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const [draft, setDraft] = useState(() => saved ?? initial(selection))
  const [positions, setPositions] = useState([0])
  const [loadedPage, setPage] = useState<{ pendingId?: string; page: PackageNotePage }>()
  const [category, setCategory] = useState('')
  const [preview, setPreview] = useState(false)
  const [error, setError] = useState('')
  const [progress, setProgress] = useState<number | null>(null)
  const [skipped, setSkipped] = useState(0)

  const [conflicts, setConflicts] = useState<{
    names: string[]
    choices: boolean[]
    resolve: (choices: boolean[]) => void
  }>()
  const controller = useRef<AbortController | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const draftRef = useRef(draft)
  const tail = useRef(Promise.resolve())
  const [showRetry, setShowRetry] = useState(false)
  const saveFailed = useRef(false)
  const pendingWrites = useRef(0)
  useEffect(() => () => controller.current?.abort(), [])
  const update = (next: PackageAttachmentDraft): void => {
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
  const accept = async (items: Intake[], target: string | null): Promise<void> => {
    if (controller.current || selection.readOnly) return
    const abort = new AbortController()
    controller.current = abort
    onBusy(true)
    setError('')
    setProgress(0)
    try {
      const current = draftRef.current
      const existing = new Map(current.files.filter((f) => !f.deleted).map((f) => [key(f), f]))
      if (current.markdown === '') existing.delete('attachment.md')
      if (current.markdown && !existing.has('attachment.md'))
        existing.set('attachment.md', { originalName: 'attachment.md', size: 0, categoryId: null })
      const chosen = new Map<string, Intake>()
      const seen = new Set(existing.keys())
      const collisions: string[] = []
      const names = items.map(({ file }) =>
        packageAttachmentKey(safePackageAttachmentName(file.name))
      )
      if (names.includes('attachment.json'))
        throw new Error(t('attachment.json is reserved. Rename the file and try again.'))
      for (const [i, name] of names.entries()) {
        if (seen.has(name)) collisions.push(items[i].file.name)
        seen.add(name)
      }
      if (seen.size > 50)
        throw new Error(
          t('Too many attachments. You can add {{count}} more.', {
            count: 50 - existing.size,
            defaultValue_one: 'Too many attachments. You can add {{count}} more.'
          })
        )
      const choices = collisions.length
        ? await new Promise<boolean[]>((resolve) =>
            setConflicts({ names: collisions, choices: collisions.map(() => false), resolve })
          )
        : []
      const visited = new Set(existing.keys())
      let choice = 0
      names.forEach((name, i) => {
        if (!visited.has(name) || choices[choice++]) chosen.set(name, items[i])
        visited.add(name)
      })
      let next = structuredClone(current)
      for (const [name, { file, folder }] of chosen) {
        abort.signal.throwIfAborted()
        let categoryId = target
        if (folder && !target && name !== 'attachment.md') {
          let c = next.categories.find(
            (c) => packageAttachmentKey(c.name) === packageAttachmentKey(folder.trim())
          )
          if (!c) {
            c = { id: `cat_${crypto.randomUUID()}`, name: folder.trim() }
            next.categories.push(c)
          }
          categoryId = c.id
        }
        const transferId = `pkg-${operationId}-${crypto.randomUUID()}`
        const pending = await stageUploadFile(file, window.api.uploads, {
          transferId,
          name: file.name,
          signal: abort.signal,
          onProgress: (p) =>
            setProgress(p.totalBytes ? Math.floor((100 * p.receivedBytes) / p.totalBytes) : 100)
        })
        await window.api.uploads.claimLocalFile?.({ transferId })
        const old = existing.get(name) ?? next.files.find((f) => f.id && key(f) === name)
        next.files = next.files.filter((f) => key(f) !== name)
        next.files.push({
          id: old?.id,
          pendingId: pending.id,
          categoryId: name === 'attachment.md' ? null : categoryId,
          originalName: pending.originalName,
          size: pending.size
        })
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
    } catch (e) {
      if (!abort.signal.aborted) setError(e instanceof Error ? e.message : String(e))
    } finally {
      controller.current = null
      setProgress(null)
      onBusy(saveFailed.current || pendingWrites.current > 0)
    }
  }
  const note = draft.files.find((f) => !f.deleted && key(f) === 'attachment.md')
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
    (f) => !f.deleted && (key(f) !== 'attachment.md' || draft.markdown === undefined)
  )
  const size =
    files.reduce((sum, f) => sum + f.size, 0) +
    new TextEncoder().encode(draft.markdown ?? '').length +
    (draft.markdownPages ?? []).reduce(
      (sum, p) => sum + new TextEncoder().encode(p.text).length - (p.end - p.offset),
      0
    )
  useEffect(() => onSize(size), [onSize, size])
  const move = (row: Row, categoryId: string | null): void =>
    update({ ...draft, files: draft.files.map((f) => (f === row ? { ...f, categoryId } : f)) })
  const drop = (event: React.DragEvent, target: string | null): void => {
    event.preventDefault()
    event.stopPropagation()
    if (selection.readOnly) return
    const id = event.dataTransfer.getData('application/x-package-attachment')
    if (id) {
      const row = draft.files.find((f) => (f.pendingId ?? f.id) === id)
      if (row) move(row, target)
      return
    }
    void droppedFiles(event.dataTransfer)
      .then(({ items, skipped }) => {
        setSkipped(skipped)
        return accept(items, target)
      })
      .catch((e) => setError(String(e)))
  }
  return (
    <section
      className="space-y-2 rounded-md border p-3 text-sm"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => drop(e, null)}
    >
      <h3 className="font-medium">
        {t('Attachments (optional)')} <span>{files.length + Number(!!draft.markdown)}/50</span>
      </h3>
      {error && (
        <ErrorNotice
          inline
          role="alert"
          description={error}
          primaryButton={
            showRetry ? { label: t('Retry'), onClick: () => update(draftRef.current) } : undefined
          }
        />
      )}
      <label className="block">
        {'attachment.md'}{' '}
        <Button size="sm" variant="ghost" onClick={() => setPreview(!preview)}>
          {preview ? t('Source') : t('Preview')}
        </Button>
        {preview ? (
          <AgentMarkdown content={markdown} />
        ) : (
          <textarea
            className="block w-full rounded border p-2"
            value={markdown}
            readOnly={selection.readOnly || progress !== null || (large && !page)}
            onChange={(e) => {
              if (large && page) {
                const pages = (draft.markdownPages ?? []).filter((p) => p.offset !== offset)
                if (e.target.value !== page.text) pages.push({ ...page, text: e.target.value })
                update({ ...draft, markdownPages: pages })
              } else update({ ...draft, markdown: e.target.value })
            }}
          />
        )}
      </label>
      {large && (
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={positions.length === 1}
            onClick={() => setPositions(positions.slice(0, -1))}
          >
            {t('Previous page')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!page || page.end >= note.size}
            onClick={() => page && setPositions([...positions, page.end])}
          >
            {t('Next page')}
          </Button>
        </div>
      )}
      <fieldset disabled={selection.readOnly || progress !== null} className="space-y-2">
        <div className="flex gap-2">
          <input
            aria-label={t('New category')}
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            maxLength={64}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={
              !category.trim() ||
              draft.categories.length >= 50 ||
              draft.categories.some(
                (c) => packageAttachmentKey(c.name) === packageAttachmentKey(category.trim())
              )
            }
            onClick={() => {
              update({
                ...draft,
                categories: [
                  ...draft.categories,
                  { id: `cat_${crypto.randomUUID()}`, name: category.trim() }
                ]
              })
              setCategory('')
            }}
          >
            {t('New category')}
          </Button>
        </div>
        {[...draft.categories, { id: null, name: t('Uncategorized') }].map((c) => (
          <div
            key={c.id ?? ''}
            className="space-y-1 rounded border p-2"
            onDrop={(e) => drop(e, c.id)}
          >
            <div className="flex items-center gap-2">
              <strong>{c.name}</strong>
              {c.id && (
                <>
                  <input
                    aria-label={t('Rename category')}
                    key={c.name}
                    defaultValue={c.name}
                    maxLength={64}
                    onBlur={(e) => {
                      const name = e.currentTarget.value.trim()
                      if (
                        name &&
                        name !== c.name &&
                        !draft.categories.some(
                          (other) =>
                            other.id !== c.id &&
                            packageAttachmentKey(other.name) === packageAttachmentKey(name)
                        )
                      )
                        update({
                          ...draft,
                          categories: draft.categories.map((o) =>
                            o.id === c.id ? { ...o, name } : o
                          )
                        })
                    }}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    title={
                      files.some((f) => f.categoryId === c.id)
                        ? t('Move or delete the files in this category first.')
                        : undefined
                    }
                    disabled={files.some((f) => f.categoryId === c.id)}
                    onClick={() =>
                      update({
                        ...draft,
                        categories: draft.categories.filter((o) => o.id !== c.id)
                      })
                    }
                  >
                    {t('Delete category')}
                  </Button>
                </>
              )}
            </div>
            {draft.files
              .filter((f) => f.categoryId === c.id && key(f) !== 'attachment.md')
              .map((f) => (
                <div
                  className="flex flex-wrap items-center gap-2"
                  key={f.id ?? f.pendingId}
                  draggable={!selection.readOnly && !f.deleted}
                  onDragStart={(e) =>
                    e.dataTransfer.setData('application/x-package-attachment', f.pendingId ?? f.id!)
                  }
                >
                  <span>{f.originalName}</span>
                  {f.pendingId && t('Pending export')}
                  {f.deleted ? (
                    t('Delete on export')
                  ) : (
                    <>
                      <select
                        aria-label={t('Move to category')}
                        value={f.categoryId ?? ''}
                        onChange={(e) => move(f, e.target.value || null)}
                      >
                        <option value="">{t('Uncategorized')}</option>
                        {draft.categories.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.name}
                          </option>
                        ))}
                      </select>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          update({
                            ...draft,
                            files: draft.files.flatMap((o) =>
                              o !== f
                                ? [o]
                                : o.id
                                  ? [{ ...o, deleted: true, pendingId: undefined }]
                                  : []
                            )
                          })
                        }
                      >
                        {t('Remove')}
                      </Button>
                    </>
                  )}
                </div>
              ))}
          </div>
        ))}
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
        <Button variant="outline" size="sm" onClick={() => input.current?.click()}>
          {t('Choose files')}
        </Button>{' '}
        {t('Drop files or folders here, or choose files')}
      </fieldset>
      {progress !== null && (
        <div>
          <progress max="100" value={progress} />
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              controller.current?.abort()
              conflicts?.resolve([])
              setConflicts(undefined)
            }}
          >
            {t('Cancel')}
          </Button>
        </div>
      )}
      {skipped > 0 && (
        <InlineNotice>
          {t('{{count}} items were skipped (hidden files, system files or links)', {
            count: skipped,
            defaultValue_one: '{{count}} item was skipped (hidden files, system files or links)'
          })}
        </InlineNotice>
      )}
      {conflicts && (
        <Dialog.Root
          open
          onOpenChange={(open) => {
            if (!open) {
              controller.current?.abort()
              conflicts.resolve([])
              setConflicts(undefined)
            }
          }}
        >
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 bg-black/40" />
            <Dialog.Content
              aria-describedby={undefined}
              className="fixed left-1/2 top-1/2 max-h-[80vh] w-96 max-w-[90vw] -translate-x-1/2 -translate-y-1/2 space-y-3 overflow-auto rounded-lg border bg-background p-4 shadow-lg"
            >
              <Dialog.Title className="font-medium">{t('These files already exist')}</Dialog.Title>
              {(draft.markdown !== undefined || !!draft.markdownPages?.length) &&
                conflicts.names.some((n) => packageAttachmentKey(n) === 'attachment.md') && (
                  <InlineNotice>
                    {t('Replacing attachment.md discards your edits to the description.')}
                  </InlineNotice>
                )}
              {conflicts.names.map((name, i) => (
                <label key={i} className="block">
                  {name}{' '}
                  <select
                    value={Number(conflicts.choices[i])}
                    onChange={(e) =>
                      setConflicts({
                        ...conflicts,
                        choices: conflicts.choices.map((v, j) =>
                          j === i ? !!Number(e.target.value) : v
                        )
                      })
                    }
                  >
                    <option value={0}>{t('Skip')}</option>
                    <option value={1}>{t('Replace')}</option>
                  </select>
                </label>
              ))}
              <Button
                onClick={() => {
                  conflicts.resolve(conflicts.choices)
                  setConflicts(undefined)
                }}
              >
                {t('Confirm')}
              </Button>
              <Dialog.Close asChild>
                <Button variant="ghost">{t('Cancel')}</Button>
              </Dialog.Close>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </section>
  )
}
