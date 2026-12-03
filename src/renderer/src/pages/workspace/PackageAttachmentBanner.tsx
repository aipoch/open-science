import { useId, useState } from 'react'
import { ChevronDown, Folder, Link2, Paperclip } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { cn } from '@/lib/utils'
import type { PackageAttachmentIndex } from '../../../../shared/package-attachment'
import { FileTypeIcon } from './file-type-icon'
import { openPackageAttachment } from './package-attachment-actions'
import { usePackageAttachments } from './use-package-attachments'

export function PackageAttachmentBanner({
  projectId,
  sessionId
}: {
  projectId: string
  sessionId: string
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const listId = useId()
  const countId = useId()
  const [expanded, setExpanded] = useState(true)
  const { groups } = usePackageAttachments(projectId)
  const group = groups.find((candidate) => candidate.index.sessionId === sessionId)
  if (!group) return null

  const note = group.index.files.find((file) => file.name === 'attachment.md')
  const files = group.index.files.filter((file) => file !== note)
  const references = group.index.resourceReferences ?? []
  if (!files.length && !note && !references.length) return null
  const categories = [...group.index.categories, { id: null, name: t('Uncategorized') }]
  const title = t('Science package attachments')

  const renderFile = (
    file: PackageAttachmentIndex['files'][number],
    featured = false
  ): React.JSX.Element => (
    <li key={file.id}>
      <button
        type="button"
        title={file.originalName}
        className={cn(
          'flex min-h-9 w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 text-start text-sm text-text-000 hover:bg-bg-200 focus-visible:keyboard-focus focus-visible:-outline-offset-2 [@media(pointer:coarse)]:min-h-11',
          featured && 'bg-bg-000 font-medium'
        )}
        onClick={() => openPackageAttachment(group, file)}
      >
        <FileTypeIcon
          name={file.name}
          mimeType={file.mimeType}
          className={cn('size-4 border-0 bg-transparent p-0', featured && 'text-primary')}
        />
        <span className="min-w-0 truncate">{file.originalName}</span>
      </button>
    </li>
  )

  return (
    <section aria-label={title} className="mx-auto w-full max-w-4xl shrink-0 px-4 pt-2">
      <div className="@container/attachments rounded-xl bg-bg-100">
        <h2>
          <button
            type="button"
            className="group flex min-h-10 w-full cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2 text-start text-sm text-text-000 hover:bg-bg-200 focus-visible:keyboard-focus focus-visible:-outline-offset-2 [@media(pointer:coarse)]:min-h-11"
            aria-label={title}
            aria-describedby={countId}
            aria-expanded={expanded}
            aria-controls={listId}
            onClick={() => setExpanded((value) => !value)}
          >
            <Paperclip className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3">
              <span className="min-w-0 font-semibold [overflow-wrap:anywhere]">{title}</span>
              <span id={countId} className="text-xs text-muted-foreground tabular-nums">
                {[
                  group.index.files.length
                    ? t('{{count}} files', {
                        count: group.index.files.length,
                        defaultValue_one: '{{count}} file'
                      })
                    : '',
                  references.length
                    ? t('{{count}} resources', {
                        count: references.length,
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
          hidden={!expanded}
          className="max-h-[min(12rem,30dvh)] overflow-y-auto overscroll-contain px-2 pb-2"
        >
          <ul className="space-y-2">
            {note && renderFile(note, true)}
            {categories.map(({ id, name }) => {
              const categoryFiles = files.filter((file) => file.categoryId === id)
              if (categoryFiles.length === 0) return null
              return (
                <li key={id ?? 'uncategorized'}>
                  <p className="flex items-start gap-2 px-2.5 py-1 text-xs font-medium text-muted-foreground">
                    <Folder className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
                  </p>
                  <ul className="grid grid-cols-1 gap-x-2 @lg/attachments:grid-cols-2 @3xl/attachments:grid-cols-3">
                    {categoryFiles.map((file) => renderFile(file))}
                  </ul>
                </li>
              )
            })}
            {references.map(({ kind, id, name }) => (
              <li key={`${kind}:${id}`} className="flex min-h-9 items-center gap-2 px-2.5 text-sm">
                <Link2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 truncate">{name}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  )
}
