import { Fragment } from 'react'

export const attachmentItemRowClassName =
  'group/attachment-row flex min-w-0 items-center rounded-md pe-2 text-xs hover:not-focus:bg-muted focus:bg-primary/15 focus:outline-none has-[:focus-visible]:bg-muted has-[>div[data-slot=attachment-row-actions]_button[aria-expanded=true]]:bg-muted dark:hover:not-focus:bg-muted/50 dark:has-[:focus-visible]:bg-muted/50 dark:has-[>div[data-slot=attachment-row-actions]_button[aria-expanded=true]]:bg-muted/50 forced-colors:focus:bg-[Highlight] forced-colors:focus:text-[HighlightText]'

export const attachmentItemContentClassName =
  'flex min-w-0 flex-1 items-center gap-2 px-2 py-1 [@media(pointer:coarse)]:min-h-11'

export function PackageAttachmentRowText({
  name,
  metadata,
  metadataId
}: {
  name: string
  metadata: readonly (string | undefined)[]
  metadataId?: string
}): React.JSX.Element {
  return (
    <span className="min-w-0 flex-1">
      <span className="block truncate font-medium" title={name}>
        {name}
      </span>
      <span
        id={metadataId}
        className="flex min-w-0 items-center gap-0.75 text-[11px] leading-tight text-muted-foreground tabular-nums"
      >
        {metadata.filter(Boolean).map((value, index) => (
          <Fragment key={`${index}:${value}`}>
            {index > 0 && (
              <>
                <span aria-hidden="true" className="h-2 w-px shrink-0 bg-border" />
                <span className="sr-only">{' · '}</span>
              </>
            )}
            <span className={index === 0 ? 'shrink-0 whitespace-nowrap' : 'min-w-0 truncate'}>
              {value}
            </span>
          </Fragment>
        ))}
      </span>
    </span>
  )
}
