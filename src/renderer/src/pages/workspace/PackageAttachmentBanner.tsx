import { useId, useState } from 'react'
import { ChevronDown, Folder, Link2, Paperclip, Plug, ScrollText, Users } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { cn } from '@/lib/utils'
import {
  packageResourceKey,
  type PackageAttachmentIndex
} from '../../../../shared/package-attachment'
import { FileTypeIcon } from './file-type-icon'
import { openPackageAttachment } from './package-attachment-actions'
import { usePackageAttachments } from './use-package-attachments'

const attachmentGrid =
  'grid grid-cols-1 gap-x-2 @lg/attachments:grid-cols-2 @3xl/attachments:grid-cols-3'
const groupHeading = 'flex items-center gap-2 px-2.5 py-1 text-xs font-medium text-muted-foreground'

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

  const files = group.index.files.filter((file) => !file.resource)
  const note = files.find((file) => file.name === 'attachment.md')
  const resourceFiles = group.index.files.filter((file) => file.resource)
  const references = group.index.resourceReferences ?? []
  const resourceCount = resourceFiles.length + references.length
  if (!files.length && !resourceCount) return null
  const categories = [...group.index.categories, { id: null, name: t('Uncategorized') }]
  const resourceGroups = [
    { kind: 'skill', name: t('Skills'), icon: ScrollText },
    { kind: 'connector', name: t('Connectors'), icon: Plug },
    { kind: 'specialist', name: t('Specialists'), icon: Users }
  ]
  const title = t('Science package attachments')

  const renderFile = (
    file: PackageAttachmentIndex['files'][number],
    featured = false
  ): React.JSX.Element => {
    const name = file.resource?.name ?? file.originalName
    return (
      <li key={file.id}>
        <button
          type="button"
          title={name}
          className={cn(
            'flex min-h-9 w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 text-start text-sm text-text-000 hover:bg-primary/10 focus-visible:keyboard-focus focus-visible:-outline-offset-2 [@media(pointer:coarse)]:min-h-11',
            featured && 'bg-background/80 font-medium'
          )}
          onClick={() => openPackageAttachment(group, file)}
        >
          <FileTypeIcon
            name={file.name}
            mimeType={file.mimeType}
            className={cn('size-4 border-0 bg-transparent p-0', featured && 'text-primary')}
          />
          <span className="min-w-0 truncate">{name}</span>
        </button>
      </li>
    )
  }

  return (
    <section aria-label={title} className="mx-auto w-full max-w-4xl shrink-0 px-4 pt-2">
      <div className="@container/attachments rounded-xl bg-primary/8 transition-colors hover:bg-primary/12 motion-reduce:transition-none">
        <h2>
          <button
            type="button"
            className="group flex min-h-10 w-full cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2 text-start text-sm text-text-000 transition-colors hover:bg-primary/8 focus-visible:keyboard-focus focus-visible:-outline-offset-2 motion-reduce:transition-none [@media(pointer:coarse)]:min-h-11"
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
          hidden={!expanded}
          className="max-h-[min(12rem,30dvh)] overflow-y-auto overscroll-contain px-2 pb-2"
        >
          <ul className="space-y-2">
            {note && renderFile(note, true)}
            {resourceGroups.map(({ kind, name, icon: Icon }) => {
              const packaged = resourceFiles.filter((file) => file.resource?.kind === kind)
              const linked = references.filter((resource) => resource.kind === kind)
              if (!packaged.length && !linked.length) return null
              return (
                <li key={kind}>
                  <h3 className={groupHeading}>
                    <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
                  </h3>
                  <ul className={attachmentGrid}>
                    {packaged.map((file) => renderFile(file))}
                    {linked.map((resource) => (
                      <li
                        key={packageResourceKey(resource)}
                        className="flex min-h-9 min-w-0 items-center gap-2 px-2.5 text-sm"
                      >
                        <Link2
                          className="size-4 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <span className="min-w-0 truncate" title={resource.name}>
                          {resource.name}
                        </span>
                      </li>
                    ))}
                  </ul>
                </li>
              )
            })}
            {categories.map(({ id, name }) => {
              const categoryFiles = files.filter((file) => file !== note && file.categoryId === id)
              if (categoryFiles.length === 0) return null
              return (
                <li key={id ?? 'uncategorized'}>
                  <h3 className={groupHeading}>
                    <Folder className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
                  </h3>
                  <ul className={attachmentGrid}>
                    {categoryFiles.map((file) => renderFile(file))}
                  </ul>
                </li>
              )
            })}
          </ul>
        </div>
      </div>
    </section>
  )
}
