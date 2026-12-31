import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Ellipsis, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { Alert } from '@/components/ui/alert'
import { SettingsRow } from './SettingsLayout'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem
} from '@/components/ui/dropdown-menu'
import { Popover, PopoverPanel, PopoverTrigger } from '@/components/ui/popover'
import {
  Select,
  SelectTrigger,
  SelectContent,
  SelectValue,
  SelectItem
} from '@/components/ui/select'

export type MenuAction = {
  icon: LucideIcon
  label: string
  run: () => void
  destructive?: boolean
}

export function Hint({
  label,
  children
}: {
  label: string
  children: React.ReactElement
}): React.JSX.Element {
  return (
    <Tooltip>
      <TooltipTrigger
        asChild
        onFocus={(event) => {
          if (!event.target.matches(':focus-visible')) event.preventDefault()
        }}
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

export function SectionMenu({
  action: { label, icon: Icon, run, destructive },
  disabled
}: {
  action: MenuAction
  disabled: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <DropdownMenu>
      <Hint label={t('More actions')}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            disabled={disabled}
            aria-label={t('More actions')}
            className="text-muted-foreground"
          >
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end" className="min-w-44">
        <DropdownMenuItem
          className={cn(
            'gap-2',
            destructive &&
              'text-destructive data-[highlighted]:bg-destructive/10 data-[highlighted]:text-destructive'
          )}
          onSelect={run}
        >
          <Icon className="size-4 shrink-0" aria-hidden="true" />
          {label}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function Choice({
  label,
  value,
  options,
  onChange
}: {
  label: string
  value: string
  options: string[][]
  onChange: (value: string) => void
}): React.JSX.Element {
  return (
    <SettingsRow label={label} className="first:pt-0">
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger aria-label={label}>
          <SelectValue />
        </SelectTrigger>

        <SelectContent>
          {options.map(([v, title]) => (
            <SelectItem value={v} key={v}>
              {title}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingsRow>
  )
}

export function RowActions({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div
      data-browser-row-actions=""
      className="flex shrink-0 items-center gap-0.5 rounded-lg bg-card p-0.5 shadow-sm [@media(hover:hover)_and_(pointer:fine)]:absolute end-2 [@media(hover:hover)_and_(pointer:fine)]:pointer-events-none [@media(hover:hover)_and_(pointer:fine)]:opacity-0 group-hover/entry:pointer-events-auto group-hover/entry:opacity-100 group-data-[selected=true]/entry:pointer-events-auto group-data-[selected=true]/entry:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100 has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100"
    >
      {children}
    </div>
  )
}

export function ConfirmPopover({
  title,
  description,
  cancelLabel,
  confirmLabel,
  disabled,
  children,
  details,
  inspect,
  onConfirm
}: {
  title: string
  description: string
  cancelLabel: string
  confirmLabel: string
  disabled?: boolean
  children: React.ReactElement
  details?: React.ReactNode
  inspect?: () => Promise<string[][]>
  onConfirm: (tabs: string[][]) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [pages, setPages] = useState<string[][] | null>()
  const revision = useRef(0)
  useEffect(
    () => () => {
      revision.current++
    },
    []
  )
  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen && disabled) return
        const id = ++revision.current
        setPages(undefined)
        if (nextOpen && inspect)
          void inspect().then(
            (tabs) => {
              if (id === revision.current) setPages(tabs)
            },
            () => {
              if (id === revision.current) setPages(null)
            }
          )
        setOpen(nextOpen)
      }}
    >
      <Tooltip>
        <TooltipTrigger
          asChild
          onFocus={(event) => {
            if (!event.target.matches(':focus-visible')) event.preventDefault()
          }}
        >
          <PopoverTrigger asChild data-state={open ? 'open' : 'closed'}>
            {children}
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>{title}</TooltipContent>
      </Tooltip>
      <PopoverPanel
        side="left"
        align="end"
        aria-label={title}
        bodyClassName="space-y-2.5"
        footer={
          <>
            <Button type="button" size="xs" variant="ghost" onClick={() => setOpen(false)}>
              {cancelLabel}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="destructive"
              disabled={disabled || Boolean(inspect && !pages)}
              onClick={() => {
                setOpen(false)
                onConfirm(pages ?? [])
              }}
            >
              {confirmLabel}
            </Button>
          </>
        }
      >
        <div className="text-sm font-medium">{title}</div>
        <p className="text-sm leading-5 text-muted-foreground">{description}</p>
        {details}
        {pages === null ? (
          <Alert
            level="warning"
            variant="inline"
            role="alert"
            description={t('Could not update browser data. Try again.')}
          />
        ) : (
          pages && (
            <div className="max-h-32 overflow-auto [overflow-wrap:anywhere]">
              {pages.flat().map((name, index) => (
                <div key={index}>{name}</div>
              ))}
            </div>
          )
        )}
      </PopoverPanel>
    </Popover>
  )
}
