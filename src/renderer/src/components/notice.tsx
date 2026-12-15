import {
  noticeSurfaceClassName,
  noticeTitleClassName,
  noticeDescriptionClassName,
  noticeDismissClassName,
  noticeIconClassNames,
  noticeToneClassNames,
  type NoticeLevel
} from './ui/notice-chrome'
import { useId, type ReactNode, type HTMLAttributes } from 'react'
import {
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Info,
  TriangleAlert,
  CircleQuestionMark,
  LoaderCircle,
  X,
  type LucideIcon
} from 'lucide-react'

import { cn } from '@/lib/utils'

import { FlaskLogo } from '@/components/flask-logo'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'

// Contextual messages opt into an unboxed inline presentation; recovery cards keep their surface.
// All copy arrives as final display strings — callers translate.

type NoticeButtonProps = {
  label: string
  ariaLabel?: string
  variant?: 'default' | 'secondary' | 'outline' | 'ghost'
  testId?: string
  description?: string
  onClick: () => void
  disabled?: boolean
  // Shows a spinner beside the label and disables the button while an action is in flight.
  loading?: boolean
  className?: string
}

type NoticeProps = Omit<HTMLAttributes<HTMLElement>, 'title' | 'role' | 'children' | 'content'> & {
  className?: string
  fullPage?: boolean
  // Use inside an existing form, row or panel instead of nesting another card.
  inline?: boolean
  // Announce the summary without reading technical diagnostics or recovery controls.
  role?: 'alert' | 'status' | 'note'
  children?: ReactNode
  icon?: LucideIcon
  level?: NoticeLevel
  content?: ReactNode
  iconClassName?: string
  title?: string
  description?: string
  errorCode?: string
  diagnosticsLabel?: string
  help?: { whyLabel: string; why: string; howLabel: string; how: string }
  issueLink?: { label: string; tooltip: string; onClick: () => void }
  secondaryButton?: NoticeButtonProps
  primaryButton?: NoticeButtonProps
  dismissButton?: { label: string; onClick: () => void; testId?: string }
}

const NoticeButton = ({
  button,
  secondary = false,
  compact
}: {
  button: NoticeButtonProps
  secondary?: boolean
  compact: boolean
}): React.JSX.Element => {
  const descriptionId = useId()
  return (
    <div className={compact && !button.description ? 'contents' : 'min-w-0'}>
      <Button
        type="button"
        data-testid={button.testId}
        aria-label={button.ariaLabel}
        className={cn(
          'focus-visible:transition-none',
          compact && 'h-auto min-h-8 max-w-full whitespace-normal text-left',
          button.className
        )}
        variant={
          button.variant ??
          (compact ? (secondary ? 'ghost' : 'outline') : secondary ? 'secondary' : 'default')
        }
        size={compact ? 'sm' : 'default'}
        onClick={button.onClick}
        disabled={button.disabled || button.loading}
        aria-busy={button.loading || undefined}
        aria-describedby={button.description ? descriptionId : undefined}
      >
        <span key={String(button.loading)} className="button-feedback">
          {button.loading ? (
            <LoaderCircle
              className="size-4 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
          ) : null}
          {button.label}
        </span>
      </Button>
      {button.description ? (
        <p id={descriptionId} className="mt-1.5 text-xs leading-5 text-muted-foreground">
          {button.description}
        </p>
      ) : null}
    </div>
  )
}

// Can be composed beside a notice's structured diagnostics without a second footer.
const NoticeDiagnostics = ({
  errorCode,
  diagnosticsLabel,
  summaryContent,
  children,
  className
}: {
  errorCode: string
  diagnosticsLabel: string
  children?: ReactNode
  summaryContent?: ReactNode
  className?: string
}): React.JSX.Element => (
  <details className={cn('group min-w-0', className)}>
    <summary className="flex min-w-0 cursor-pointer list-none items-center gap-3 rounded-sm text-xs leading-5 text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
      {summaryContent}
      <span className="inline-flex shrink-0 items-center gap-1 underline decoration-dotted underline-offset-4 hover:text-foreground active:text-foreground">
        <ChevronRight className="size-3 shrink-0 group-open:rotate-90" aria-hidden="true" />
        {diagnosticsLabel}
      </span>
    </summary>
    <pre className="mt-2 w-full whitespace-pre-wrap rounded-lg bg-muted px-3 py-2.5 font-mono text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
      {errorCode}
    </pre>
    {children}
  </details>
)

const Notice = ({
  className,
  fullPage = false,
  inline = false,
  role,
  children,
  icon,
  iconClassName,
  level = 'info',
  content,
  title,
  description,
  errorCode,
  diagnosticsLabel,
  help,
  issueLink,
  secondaryButton,
  primaryButton,
  dismissButton,
  ...props
}: NoticeProps): React.JSX.Element => {
  const compact = !fullPage
  const unboxed = compact && inline
  const descriptionClassName = unboxed
    ? 'font-normal text-muted-foreground [overflow-wrap:anywhere]'
    : noticeDescriptionClassName
  const Icon =
    icon ??
    (fullPage
      ? undefined
      : { info: Info, success: CircleCheck, warning: TriangleAlert, error: CircleAlert }[level])
  const Heading = compact ? 'h2' : 'h1'
  // Explanations own the full text row; only title-only notices share it with actions.
  const trailingAction =
    compact &&
    title !== undefined &&
    description === undefined &&
    content === undefined &&
    (primaryButton || secondaryButton) &&
    !primaryButton?.description &&
    !secondaryButton?.description &&
    !dismissButton &&
    !children &&
    !help
  const describedActions = compact && (primaryButton?.description || secondaryButton?.description)
  const diagnosticContent = (
    <pre className="w-full whitespace-pre-wrap rounded-lg bg-muted px-3 py-2.5 font-mono text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
      {errorCode}
    </pre>
  )
  return (
    <section
      {...props}
      data-notice-level={level}
      data-notice-inline={unboxed || undefined}
      className={cn(
        '@container/notice flex min-w-0 flex-col text-left',
        unboxed
          ? 'self-stretch gap-2 text-sm leading-5'
          : compact
            ? cn('w-full gap-3', noticeSurfaceClassName)
            : 'w-full max-w-md gap-4',
        className
      )}
    >
      {fullPage ? <FlaskLogo className="mb-4 size-18 self-center text-text-300" /> : null}

      {title !== undefined || description !== undefined || content !== undefined ? (
        <div className={cn('flex min-w-0 flex-wrap items-start', unboxed ? 'gap-2' : 'gap-3')}>
          {Icon ? (
            <div
              className={cn(
                'flex shrink-0 items-center justify-center',
                compact
                  ? ['h-5 w-4', !unboxed && 'mt-0.5', noticeIconClassNames[level]]
                  : ['size-9 rounded-full', noticeToneClassNames[level]]
              )}
            >
              <Icon className={cn('size-4', iconClassName)} strokeWidth={1.8} aria-hidden="true" />
            </div>
          ) : null}
          <div
            role={role}
            aria-atomic={role ? true : undefined}
            className="flex min-w-0 flex-1 flex-col gap-1"
          >
            {title !== undefined ? (
              <Heading
                className={cn(
                  'font-semibold text-foreground [overflow-wrap:anywhere]',
                  compact ? noticeTitleClassName : 'text-base leading-6'
                )}
              >
                {title}
              </Heading>
            ) : null}
            {description !== undefined ? (
              <p className={cn('whitespace-pre-wrap', descriptionClassName)}>{description}</p>
            ) : null}
            {content !== undefined ? (
              <div className={cn('space-y-1', descriptionClassName)}>{content}</div>
            ) : null}
          </div>
          {trailingAction ? (
            <div className="ml-auto flex w-full max-w-full flex-wrap items-center justify-end gap-2 sm:@min-[24rem]/notice:w-auto">
              {secondaryButton ? <NoticeButton button={secondaryButton} secondary compact /> : null}
              {primaryButton ? <NoticeButton button={primaryButton} compact /> : null}
            </div>
          ) : null}
          {dismissButton ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className={noticeDismissClassName}
              aria-label={dismissButton.label}
              data-testid={dismissButton.testId}
              onClick={dismissButton.onClick}
            >
              <X aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      ) : null}

      {children ? (
        <div className={cn('min-w-0', compact && Icon && (unboxed ? 'pl-6' : 'pl-7'))}>
          {children}
        </div>
      ) : null}

      {fullPage && errorCode !== undefined ? diagnosticContent : null}

      {help ? (
        <div className="flex w-full min-w-0 flex-col gap-4 rounded-lg bg-muted p-4 [overflow-wrap:anywhere]">
          <div className="flex flex-col gap-1">
            <p className="text-xs font-medium text-muted-foreground">{help.whyLabel}</p>
            <p className="text-[13px] leading-6 text-foreground/90">{help.why}</p>
          </div>
          <div className="flex flex-col gap-1">
            <p className="text-xs font-medium text-muted-foreground">{help.howLabel}</p>
            <p className="text-[13px] leading-6 text-foreground/90">{help.how}</p>
          </div>
        </div>
      ) : null}

      {!trailingAction && (secondaryButton || primaryButton) ? (
        <div
          className={cn(
            describedActions
              ? 'grid gap-3 border-t border-border pt-3 sm:grid-cols-2'
              : 'flex flex-wrap items-center justify-end gap-2',
            compact && Icon && (unboxed ? 'sm:ml-6' : 'sm:ml-7')
          )}
        >
          {describedActions && primaryButton ? (
            <NoticeButton button={primaryButton} compact />
          ) : null}
          {secondaryButton ? (
            <NoticeButton button={secondaryButton} secondary compact={compact} />
          ) : null}
          {!describedActions && primaryButton ? (
            <NoticeButton button={primaryButton} compact={compact} />
          ) : null}
        </div>
      ) : null}

      {compact && errorCode !== undefined ? (
        diagnosticsLabel ? (
          <NoticeDiagnostics
            errorCode={errorCode}
            diagnosticsLabel={diagnosticsLabel}
            className={cn('border-t border-border pt-2.5', Icon && (unboxed ? 'ml-6' : 'ml-7'))}
          />
        ) : (
          diagnosticContent
        )
      ) : null}

      {issueLink ? (
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                className="inline-flex max-w-full items-center gap-1.5 self-end rounded-sm text-xs text-muted-foreground underline decoration-dotted underline-offset-4 hover:text-foreground focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                onClick={issueLink.onClick}
              >
                <CircleQuestionMark className="size-3.5 shrink-0" aria-hidden="true" />
                {issueLink.label}
              </button>
            </TooltipTrigger>
            <TooltipContent>{issueLink.tooltip}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      ) : null}
    </section>
  )
}

export { Notice, NoticeDiagnostics }
export type { NoticeButtonProps, NoticeProps, NoticeLevel }
