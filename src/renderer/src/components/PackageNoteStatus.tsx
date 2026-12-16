import { ChevronDown, FileWarning, LoaderCircle, TriangleAlert } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Popover, PopoverPanel, PopoverTrigger } from './ui/popover'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './ui/tooltip'
import type { NoteIssue } from './package-note-check'
import type { Reference } from './package-note-references'
import { cn } from '@/lib/utils'

export function NoteCheckIndicator({ checking }: { checking: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div className="size-4">
      {checking && (
        <TooltipProvider delayDuration={0}>
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                role="status"
                tabIndex={0}
                aria-label={t('Checking local attachment links')}
                className="block text-muted-foreground"
              >
                <LoaderCircle
                  className="size-4 animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              </span>
            </TooltipTrigger>
            <TooltipContent>{t('Checking local attachment links')}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}
    </div>
  )
}

type Props = { issues: NoteIssue[]; checking: boolean; onJump: (ref: Reference) => void }
const surface =
  'bg-[color-mix(in_srgb,var(--color-status-warning-surface)_50%,var(--popover))] dark:bg-[color-mix(in_srgb,var(--color-status-warning-dark-surface)_42%,var(--bg-400))]'
const action =
  'cursor-pointer rounded-md hover:bg-foreground/5 focus-visible:keyboard-focus disabled:pointer-events-none disabled:opacity-60'
function IssueRow({
  issue,
  checking,
  onJump
}: { issue: NoteIssue } & Omit<Props, 'issues'>): React.JSX.Element {
  const { t } = useTranslation()
  const [all, setAll] = useState(false)
  const [showPath, setShowPath] = useState(false)
  const pathLabel = useRef<HTMLSpanElement>(null)
  const { path, locations, reason } = issue
  const split = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1
  const hint = {
    missing: t('Upload the file or choose another with @.'),
    absolute: t('Absolute paths only work on this device. Choose a file with @.'),
    invalid: t('Use @ to insert a package link.'),
    case: t('File name case differs. Choose the file with @.'),
    unsupported: t('Attached, but this type of link cannot load package files.')
  }[reason]
  const lines = new Set<number>()
  const repeated = new Set<number>()
  for (const { line } of locations) {
    if (lines.has(line)) repeated.add(line)
    lines.add(line)
  }
  return (
    <li className="flex flex-wrap items-center gap-x-2 rounded-lg px-2 py-1 hover:bg-foreground/[0.035] focus-within:bg-foreground/[0.035]">
      <Tooltip
        open={showPath}
        onOpenChange={(open) =>
          setShowPath(
            open &&
              !!pathLabel.current &&
              Array.from(pathLabel.current.children).some(
                (part) => part.scrollWidth > part.clientWidth
              )
          )
        }
      >
        <TooltipTrigger asChild>
          <button
            type="button"
            disabled={checking}
            onClick={() => onJump(locations[0])}
            className={cn(
              action,
              'flex min-w-0 flex-[1_1_9rem] items-start gap-2 text-start hover:bg-transparent'
            )}
          >
            <FileWarning
              aria-hidden="true"
              className="mt-0.5 size-3.5 shrink-0 text-status-warning-foreground dark:text-status-warning-dark-foreground"
            />
            <span className="min-w-0">
              <span ref={pathLabel} className="flex font-mono text-xs" dir="ltr">
                <span className="truncate text-muted-foreground">{path.slice(0, split)}</span>
                <strong className="max-w-full shrink-0 truncate font-semibold">
                  {path.slice(split)}
                </strong>
              </span>
              <span className="block text-xs leading-5 text-muted-foreground">{hint}</span>
            </span>
          </button>
        </TooltipTrigger>
        <TooltipContent className="wrap-anywhere">{path}</TooltipContent>
      </Tooltip>
      <div
        className={cn(
          'ms-auto flex max-w-full flex-wrap justify-end text-xs font-medium text-status-info-foreground dark:text-status-info-dark-foreground',
          all && 'basis-full'
        )}
      >
        {locations.slice(0, all ? undefined : 2).map((loc, i) => (
          <button
            key={i}
            type="button"
            className={cn(action, 'min-h-7 px-1.5')}
            disabled={checking}
            onClick={() => onJump(loc)}
          >
            {loc.useLine
              ? t('Line {{use}} → definition {{line}}', { use: loc.useLine, line: loc.line })
              : repeated.has(loc.line)
                ? t('Line {{line}}, column {{column}}', { line: loc.line, column: loc.column })
                : t('Line {{line}}', { line: loc.line })}
          </button>
        ))}
        {!all && locations.length > 2 && (
          <button
            type="button"
            className={cn(action, 'min-h-7 px-1.5')}
            onClick={() => setAll(true)}
          >
            +{locations.length - 2}
          </button>
        )}
      </div>
    </li>
  )
}

export function PackageNoteStatus({ issues, checking, onJump }: Props): React.JSX.Element {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const jumping = useRef(false)
  const total = issues.reduce((sum, issue) => sum + issue.locations.length, 0)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            surface,
            'flex min-h-9 w-full shrink-0 cursor-pointer items-center gap-2 rounded-lg px-3 py-1 text-start text-xs focus-visible:keyboard-focus data-[state=open]:rounded-b-none'
          )}
        >
          <TriangleAlert
            className="size-4 shrink-0 text-status-warning-foreground dark:text-status-warning-dark-foreground"
            aria-hidden="true"
          />
          <span aria-live="polite" className="flex flex-wrap items-baseline gap-x-2">
            <strong className="font-medium">
              {t('Local resources to check ({{total}})', { total: issues.length })}
            </strong>
            <span className="text-muted-foreground">
              {checking ? t('Rechecking…') : t('Links that may fail ({{total}})', { total })}
            </span>
          </span>
          <ChevronDown
            aria-hidden="true"
            className={cn('ms-auto size-4 shrink-0', open && 'rotate-180')}
          />
        </button>
      </PopoverTrigger>
      <PopoverPanel
        layout="custom"
        aria-label={t('Local attachment links')}
        align="start"
        sideOffset={0}
        avoidCollisions={false}
        onKeyDownCapture={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            setOpen(false)
          }
        }}
        onCloseAutoFocus={(event) => {
          if (jumping.current) event.preventDefault()
          jumping.current = false
        }}
        className={cn(
          surface,
          'relative w-(--radix-popover-trigger-width) rounded-t-none rounded-b-lg p-0 shadow-none before:pointer-events-none before:absolute before:inset-x-0 before:bottom-0 before:top-[calc(-1*var(--radix-popover-trigger-height))] before:rounded-lg before:shadow-menu dark:shadow-none'
        )}
      >
        <TooltipProvider>
          <ul className="max-h-[min(220px,var(--radix-popover-content-available-height))] overflow-auto overscroll-contain px-1.5 pb-1.5">
            {issues.map((issue) => (
              <IssueRow
                key={issue.reason + issue.path}
                issue={issue}
                checking={checking}
                onJump={(loc) => {
                  jumping.current = true
                  setOpen(false)
                  onJump(loc)
                }}
              />
            ))}
          </ul>
        </TooltipProvider>
      </PopoverPanel>
    </Popover>
  )
}
