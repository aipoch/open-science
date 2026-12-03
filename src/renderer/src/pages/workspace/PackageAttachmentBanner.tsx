import { useId, useState } from 'react'
import { ChevronDown, FileText, Paperclip } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { PackageAttachmentIndex } from '../../../../shared/package-attachment'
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
  const [expanded, setExpanded] = useState(true)
  const { groups } = usePackageAttachments(projectId)
  const group = groups.find((candidate) => candidate.index.sessionId === sessionId)
  if (!group?.index.files.length) return null

  const note = group.index.files.find((file) => file.name === 'attachment.md')
  const files = group.index.files.filter((file) => file !== note)
  const categories = [...group.index.categories, { id: null, name: t('Uncategorized') }]
  const title = t('Science package attachments')

  const renderFile = (file: PackageAttachmentIndex['files'][number]): React.JSX.Element => (
    <li key={file.id}>
      <button
        type="button"
        title={file.originalName}
        className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-start text-sm text-text-000 hover:bg-primary/10 focus-visible:keyboard-focus"
        onClick={() => openPackageAttachment(group, file)}
      >
        <FileText className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
        <span className="min-w-0 truncate">{file.originalName}</span>
      </button>
    </li>
  )

  return (
    <section aria-label={title} className="mx-auto w-full max-w-4xl shrink-0 px-4 pt-2">
      <div className="rounded-lg border border-primary/25 bg-primary/10">
        <button
          type="button"
          className="group flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 text-start text-sm font-medium text-primary hover:bg-primary/10 focus-visible:keyboard-focus"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded((value) => !value)}
        >
          <Paperclip className="size-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">{title}</span>
          <ChevronDown
            className="size-4 shrink-0 group-aria-expanded:rotate-180"
            aria-hidden="true"
          />
        </button>
        <div
          id={listId}
          hidden={!expanded}
          className="max-h-[min(12rem,30dvh)] overflow-y-auto overscroll-contain border-t border-primary/20 px-2 py-1"
        >
          <ul>
            {note && renderFile(note)}
            {categories.map(({ id, name }) => {
              const categoryFiles = files.filter((file) => file.categoryId === id)
              if (categoryFiles.length === 0) return null
              return (
                <li key={id ?? 'uncategorized'}>
                  <p className="px-2 pt-1 text-xs text-text-100 [overflow-wrap:anywhere]">{name}</p>
                  <ul>{categoryFiles.map(renderFile)}</ul>
                </li>
              )
            })}
          </ul>
        </div>
      </div>
    </section>
  )
}
