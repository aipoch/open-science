import {
  noticeTitleClassName,
  noticeDescriptionClassName,
  noticeDismissClassName,
  noticeIconClassNames,
  type AlertLevel
} from '../notice-chrome'
import { useTranslation } from 'react-i18next'
import { useState, useId, type ReactNode, type HTMLAttributes } from 'react'
import { ChevronRight, CircleQuestionMark, LoaderCircle, X, type LucideIcon } from 'lucide-react'

import { alertIcons } from './alert-icons'
import { AlertBanner, type BannerAlertProps } from './alert-banner'
import { cn } from '@/lib/utils'

import { FlaskLogo } from '@/components/flask-logo'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'

// Contextual messages opt into an unboxed inline presentation; recovery cards keep their surface.
// Owners translate business copy. The shared controls translate their default labels.

type AlertAction = {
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

type AlertDismissReason = 'user' | 'timeout'
type AlertDiagnosticsProps = { text: string | undefined } & (
  | { mode: 'visible' }
  | { mode: 'disclosure'; label?: string; summary?: ReactNode; children?: ReactNode }
)

type StandardAlertProps = Omit<
  HTMLAttributes<HTMLElement>,
  'title' | 'role' | 'children' | 'content'
> & {
  className?: string
  variant?: 'inline' | 'card' | 'page'
  density?: 'default' | 'compact'
  shadow?: boolean
  // Announce the summary without reading technical diagnostics or recovery controls.
  role?: 'alert' | 'status' | 'note'
  children?: ReactNode
  icon?: LucideIcon
  level?: AlertLevel
  iconClassName?: string
  title?: string
  description?: ReactNode
  diagnostics?: AlertDiagnosticsProps
  footer?: ReactNode
  actions?: { primary?: AlertAction; secondary?: AlertAction; extra?: ReactNode }
  onDismiss?: (reason: AlertDismissReason) => void
  dismissLabel?: string
  dismissTestId?: string
}

const AlertActionButton = ({
  button,
  secondary = false,
  compact
}: {
  button: AlertAction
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
        variant={button.variant ?? (secondary ? 'ghost' : 'default')}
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

const AlertDiagnostics = (
  diagnostics: Extract<AlertDiagnosticsProps, { mode: 'disclosure' }>
): React.JSX.Element => {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const panelId = useId()
  return (
    <details
      className="alert-disclosure group contents"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary
        aria-controls={panelId}
        aria-expanded={expanded}
        className="flex min-h-8 max-w-full cursor-pointer list-none items-center gap-1 rounded-md px-2 text-sm font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden"
      >
        {diagnostics.summary}
        {expanded ? t('Hide details') : (diagnostics.label ?? t('Details'))}
        <ChevronRight aria-hidden="true" className="size-3 group-open:rotate-90" />
      </summary>
      <div
        id={panelId}
        className="alert-diagnostic rounded-lg bg-alert-diagnostic p-3 text-foreground"
      >
        <pre
          tabIndex={0}
          className="whitespace-pre-wrap font-mono text-xs leading-5 select-text [overflow-wrap:anywhere]"
        >
          {diagnostics.text}
        </pre>
        {diagnostics.children}
      </div>
    </details>
  )
}

const AlertHelp = (help: {
  whyLabel: string
  why: string
  howLabel: string
  how: string
}): React.JSX.Element => (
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
)

const AlertSupportLink = (issueLink: {
  label: string
  tooltip: string
  onClick: () => void
}): React.JSX.Element => (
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
)

type AlertProps = StandardAlertProps | BannerAlertProps

function Alert(props: StandardAlertProps): React.JSX.Element
function Alert(props: BannerAlertProps): React.JSX.Element
// Keep the full union available to wrappers and React.ComponentProps.
function Alert(props: AlertProps): React.JSX.Element
function Alert(props: AlertProps): React.JSX.Element {
  return props.variant === 'banner' ? <AlertBanner {...props} /> : <StandardAlert {...props} />
}

const StandardAlert = ({
  className,
  variant = 'card',
  density,
  shadow = true,
  role,
  children,
  icon,
  iconClassName,
  level = 'info',
  title,
  description,
  diagnostics,
  footer,
  actions,
  onDismiss,
  dismissLabel,
  dismissTestId,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  ...props
}: StandardAlertProps): React.JSX.Element => {
  const { t } = useTranslation()
  const compact = variant !== 'page'
  const unboxed = variant === 'inline'
  const compactCard = variant === 'card' && density === 'compact'
  const { primary, secondary, extra } = actions ?? {}
  const hasDiagnostics = diagnostics?.text !== undefined
  const closeLabel = dismissLabel ?? t('Close')
  const descriptionClassName = unboxed
    ? 'font-normal text-muted-foreground [overflow-wrap:anywhere]'
    : noticeDescriptionClassName
  const Icon = icon ?? (compact ? alertIcons[level] : undefined)
  const Heading = compact ? 'h2' : 'h1'
  const describedActions = primary?.description || secondary?.description
  const controls = (
    <>
      {primary && <AlertActionButton button={primary} compact={compact} />}
      {secondary && <AlertActionButton button={secondary} secondary compact={compact} />}
      {extra}
      {hasDiagnostics && diagnostics.mode === 'disclosure' && <AlertDiagnostics {...diagnostics} />}
    </>
  )
  const trailingActions =
    compact &&
    ((title !== undefined && description === undefined) ||
      (compactCard && description !== undefined && primary && !secondary && !extra)) &&
    !children &&
    !onDismiss &&
    !hasDiagnostics &&
    !footer &&
    !describedActions &&
    (primary || secondary || extra)
  return (
    <section
      {...props}
      aria-label={role ? undefined : ariaLabel}
      aria-labelledby={role ? undefined : ariaLabelledBy}
      data-alert-level={level}
      data-alert-variant={variant}
      className={cn(
        '@container/notice flex min-w-0 flex-col text-left',
        unboxed
          ? 'self-stretch gap-2 text-sm leading-5'
          : compact
            ? 'alert-card w-full gap-3 rounded-2xl p-4 text-sm text-foreground'
            : 'w-full max-w-md gap-4',
        compactCard && 'rounded-md px-3 py-1',
        variant === 'card' && shadow && 'shadow-xs',
        className
      )}
    >
      {!compact ? <FlaskLogo className="mb-4 size-18 self-center text-text-300" /> : null}

      {title !== undefined || description !== undefined || onDismiss ? (
        <div className={cn('flex min-w-0 flex-wrap items-start', unboxed ? 'gap-2' : 'gap-3')}>
          {Icon ? (
            <div
              className={cn(
                'flex shrink-0 items-center justify-center',
                compact
                  ? [
                      'w-4',
                      compactCard ? 'h-8' : ['h-5', !unboxed && 'mt-0.5'],
                      noticeIconClassNames[level]
                    ]
                  : ['size-9 rounded-full alert-level-tile', noticeIconClassNames[level]]
              )}
            >
              <Icon className={cn('size-4', iconClassName)} strokeWidth={1.8} aria-hidden="true" />
            </div>
          ) : null}
          <div
            role={role}
            aria-label={role ? ariaLabel : undefined}
            aria-labelledby={role ? ariaLabelledBy : undefined}
            aria-atomic={role ? true : undefined}
            className={cn('flex min-w-0 flex-1 flex-col gap-1', compactCard && 'my-1')}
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
            {typeof description === 'string' ? (
              <p className={cn('whitespace-pre-wrap', descriptionClassName)}>{description}</p>
            ) : (
              description !== undefined && (
                <div className={cn('space-y-1 whitespace-pre-wrap', descriptionClassName)}>
                  {description}
                </div>
              )
            )}
          </div>
          {trailingActions && (
            <div
              className={cn(
                'ml-auto flex flex-wrap justify-end gap-2',
                compactCard
                  ? 'max-w-[40%] items-start'
                  : 'w-full max-w-full items-center sm:@min-[24rem]/notice:w-auto'
              )}
            >
              {controls}
            </div>
          )}
          {onDismiss && (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className={noticeDismissClassName}
                    aria-label={closeLabel}
                    data-testid={dismissTestId}
                    onClick={() => onDismiss('user')}
                  >
                    <X aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{closeLabel}</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
        </div>
      ) : null}

      {children ? (
        <div className={cn('min-w-0', compact && Icon && (unboxed ? 'pl-6' : 'pl-7'))}>
          {children}
        </div>
      ) : null}

      {!trailingActions && (primary || secondary || extra || hasDiagnostics) && (
        <div className={cn('min-w-0', compact && Icon && (unboxed ? 'sm:ml-6' : 'sm:ml-7'))}>
          <div
            className={
              describedActions
                ? 'grid items-start gap-3 sm:grid-cols-2'
                : 'flex flex-wrap items-center gap-2'
            }
          >
            {controls}
          </div>
          {hasDiagnostics && diagnostics.mode === 'visible' && (
            <pre className="mt-2 whitespace-pre-wrap rounded-lg bg-alert-diagnostic p-3 font-mono text-xs leading-5 text-foreground [overflow-wrap:anywhere]">
              {diagnostics.text}
            </pre>
          )}
        </div>
      )}

      {footer}
    </section>
  )
}

export { Alert, AlertDiagnostics, AlertHelp, AlertSupportLink }
export type {
  AlertAction,
  AlertProps,
  StandardAlertProps,
  BannerAlertProps,
  AlertDiagnosticsProps,
  AlertDismissReason,
  AlertLevel
}
