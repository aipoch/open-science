import { Alert } from '@/components/ui/alert'
import {
  createContext,
  useContext,
  useLayoutEffect,
  type ComponentProps,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import { LoaderCircle, Plus, type LucideIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

export type SettingsEditorLeaveState = { dirty: boolean; busy: boolean }

// The shell supplies placement; editors keep ownership of validation and mutations.
type EditorActionsTarget = {
  container: HTMLElement | null
  onBusyChange: (busy: boolean) => void
}

const SettingsEditorActionsTarget = createContext<EditorActionsTarget | null>(null)

export const SettingsEditorActionsProvider = ({
  target,
  children
}: {
  target: EditorActionsTarget | null
  children: ReactNode
}): React.JSX.Element => (
  <SettingsEditorActionsTarget.Provider value={target}>
    {children}
  </SettingsEditorActionsTarget.Provider>
)

export const SettingsEditorActions = ({
  children,
  busy,
  className
}: {
  children: ReactNode
  busy: boolean
  className?: string
}): React.JSX.Element => {
  const target = useContext(SettingsEditorActionsTarget)
  const onBusyChange = target?.onBusyChange
  useLayoutEffect(() => {
    onBusyChange?.(busy)
    return () => onBusyChange?.(false)
  }, [busy, onBusyChange])
  const actions = <div className="flex shrink-0 items-center gap-2">{children}</div>
  return target?.container ? (
    createPortal(actions, target.container)
  ) : (
    <div className={className}>{actions}</div>
  )
}

type SettingsSectionProps = Omit<ComponentProps<'section'>, 'title'> & {
  title: ReactNode
  titleAccessory?: ReactNode
  titleId?: string
  headingAs?: 'h2' | 'h3'
  // Optional decorative glyph rendered just before the title (e.g. a language logo).
  icon?: ReactNode
  description?: ReactNode
  action?: ReactNode
  separated?: boolean
  headerClassName?: string
  actionClassName?: string
  contentClassName?: string
}

// Keeps first-level settings groups aligned without turning every group into a card.
const SettingsSection = ({
  title,
  titleAccessory,
  titleId,
  headingAs: Heading = 'h3',
  icon,
  description,
  action,
  separated = false,
  headerClassName,
  actionClassName,
  contentClassName,
  className,
  children,
  ...props
}: SettingsSectionProps): React.JSX.Element => {
  const heading = (
    <Heading
      id={titleId}
      className="flex min-w-0 items-center gap-2 break-words text-[17px] leading-6 font-medium text-foreground"
    >
      {icon ? (
        <span
          className="inline-flex size-5 shrink-0 items-center justify-center"
          aria-hidden="true"
        >
          {icon}
        </span>
      ) : null}
      {title}
    </Heading>
  )
  return (
    <section
      data-slot="settings-section"
      className={cn(separated && 'border-t border-border pt-5', className)}
      {...props}
    >
      <div
        className={cn('flex flex-wrap items-start justify-between gap-3 sm:gap-4', headerClassName)}
      >
        <div className="min-w-0 flex-1">
          {titleAccessory ? (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {heading}
              {titleAccessory}
            </div>
          ) : (
            heading
          )}
          {description ? (
            <p className="mt-0.5 max-w-2xl break-words text-[13px] leading-5 text-muted-foreground">
              {description}
            </p>
          ) : null}
        </div>
        {action ? <div className={cn('shrink-0', actionClassName)}>{action}</div> : null}
      </div>
      <div className={cn('mt-3 min-w-0', contentClassName)}>{children}</div>
    </section>
  )
}

// Shared provider-list affordance; keeps the add action next to the resources it creates.
const SettingsListAddAction = ({
  children,
  className,
  ...props
}: ComponentProps<'button'>): React.JSX.Element => (
  <button
    type="button"
    className={cn(
      'mt-2 flex h-10 w-full items-center justify-center gap-2 rounded-lg border border-dashed border-border text-sm text-muted-foreground transition-colors duration-150 motion-reduce:transition-none hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50',
      className
    )}
    {...props}
  >
    <Plus className="size-4" aria-hidden="true" />
    {children}
  </button>
)

const SettingsFormFooter = ({
  children,
  className,
  ...props
}: ComponentProps<'div'>): React.JSX.Element => (
  <div className={cn('shrink-0 border-t border-border bg-card', className)} {...props}>
    <div className="mx-auto max-w-[880px] space-y-3 px-5 py-4">{children}</div>
  </div>
)

type SettingsRowProps = ComponentProps<'div'> & {
  label?: ReactNode
  description?: ReactNode
  controlClassName?: string
  layout?: 'standard' | 'model-effort'
}

// Aligns descriptive copy and controls to a stable two-column settings grid.
const SettingsRow = ({
  label,
  description,
  controlClassName,
  layout = 'standard',
  className,
  children,
  ...props
}: SettingsRowProps): React.JSX.Element => (
  <div
    data-slot="settings-row"
    className={cn(
      layout === 'standard'
        ? 'grid min-h-14 grid-cols-1 items-center gap-2 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(12rem,20rem)] sm:gap-6'
        : 'grid grid-cols-1 gap-3 py-3 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]',
      className
    )}
    {...props}
  >
    {layout === 'standard' ? (
      <>
        <div className="min-w-0">
          <div className="text-sm font-medium text-foreground">{label}</div>
          {description ? (
            <div className="mt-0.5 text-[13px] leading-5 text-muted-foreground">{description}</div>
          ) : null}
        </div>
        <div className={cn('flex min-w-0 justify-end', controlClassName)}>{children}</div>
      </>
    ) : (
      children
    )}
  </div>
)

type SettingsFieldProps = ComponentProps<'label'> & { label: ReactNode }

const SettingsField = ({
  label,
  className,
  children,
  ...props
}: SettingsFieldProps): React.JSX.Element => (
  <label
    data-slot="settings-field"
    className={cn('grid min-w-0 gap-1.5 text-sm font-medium', className)}
    {...props}
  >
    {label}
    {children}
  </label>
)

type SettingsToggleProps = Omit<ComponentProps<typeof Switch>, 'checked' | 'onCheckedChange'> & {
  enabled: boolean
  onToggle: () => void
}

// The Switch's own ::after hit-area expansion is absorbed by the row and panel padding, so the
// toggle's visible edge stays flush with the other controls in the row's control column.
const SettingsToggle = ({
  enabled,
  onToggle,
  className,
  ...props
}: SettingsToggleProps): React.JSX.Element => (
  <Switch checked={enabled} onCheckedChange={onToggle} className={className} {...props} />
)

type SettingsLoadNoticeProps = {
  state: 'loading' | 'error'
  loadingLabel: string
  errorMessage: string
  onRetry: () => void
  className?: string
}

// Keeps request loading and failure visually distinct from a successful empty Settings surface.
const SettingsLoadNotice = ({
  state,
  loadingLabel,
  errorMessage,
  onRetry,
  className
}: SettingsLoadNoticeProps): React.JSX.Element => {
  const { t } = useTranslation()

  if (state === 'loading') {
    return (
      <div
        role="status"
        className={cn(
          'flex min-h-32 items-center justify-center gap-2 text-sm text-muted-foreground',
          className
        )}
      >
        <LoaderCircle
          className="size-4 animate-spin motion-reduce:animate-none"
          aria-hidden="true"
        />
        <span>{loadingLabel}</span>
      </div>
    )
  }

  return (
    <Alert
      level="warning"
      role="alert"
      className={className}
      description={errorMessage}
      actions={{ primary: { label: t('Retry'), onClick: onRetry } }}
    />
  )
}

export function SettingsListCard({
  name,
  badge,
  indicators,
  detail,
  actions
}: {
  name: string
  badge: ReactNode
  indicators?: ReactNode
  detail: ReactNode
  actions: ReactNode
}): React.JSX.Element {
  return (
    <li data-slot="settings-list-row" className="rounded-lg border border-border bg-card p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium text-foreground">{name}</span>
            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              {badge}
            </span>
            {indicators}
          </div>
          <div className="mt-1 space-y-0.5 text-xs text-muted-foreground">{detail}</div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">{actions}</div>
      </div>
    </li>
  )
}

type SettingsIconActionProps = Omit<
  ComponentProps<typeof Button>,
  'aria-label' | 'children' | 'size' | 'variant'
> & {
  label: string
  icon: LucideIcon
  danger?: boolean
  tooltip?: string | false
}

// Keeps compact settings actions consistent and gives every icon-only control a visible name.
const SettingsIconAction = ({
  label,
  icon: Icon,
  danger = false,
  tooltip,
  className,
  ...props
}: SettingsIconActionProps): React.JSX.Element => {
  const button = (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      className={cn(
        'shrink-0 text-muted-foreground',
        danger && 'hover:bg-destructive/10 hover:text-destructive',
        className
      )}
      {...props}
    >
      <Icon className="size-3.5" strokeWidth={2} aria-hidden="true" />
    </Button>
  )
  if (tooltip === false) return button
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent>{tooltip ?? label}</TooltipContent>
    </Tooltip>
  )
}

export {
  SettingsField,
  SettingsFormFooter,
  SettingsListAddAction,
  SettingsIconAction,
  SettingsLoadNotice,
  SettingsRow,
  SettingsSection,
  SettingsToggle
}
