import { cn } from '@/lib/utils'

const dialogOverlayClassName =
  'fixed inset-0 z-50 bg-black/50 data-[state=closed]:pointer-events-none data-[state=closed]:animate-out data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:fill-mode-forwards motion-reduce:data-[state=closed]:animate-none motion-reduce:data-[state=open]:animate-none'

const dialogPanelClassName = (...className: Array<string | false | null | undefined>): string =>
  cn(
    'fixed left-1/2 top-[var(--windows-content-center-y)] z-50 -translate-x-1/2 -translate-y-1/2 max-h-[var(--windows-content-max-height)] overflow-y-auto rounded-xl border border-border bg-card p-5 text-foreground shadow-dialog outline-none data-[state=closed]:pointer-events-none data-[state=closed]:animate-out data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[state=closed]:fill-mode-forwards motion-reduce:data-[state=closed]:animate-none motion-reduce:data-[state=open]:animate-none',
    ...className
  )

const dialogHeaderClassName =
  'flex shrink-0 items-center justify-between gap-3 border-b border-border-300/90 px-5 py-3.5'
const dialogBodyClassName = 'min-w-0 p-5 [overflow-wrap:anywhere]'
const dialogTitleClassName = 'min-w-0 text-lg font-semibold text-text-000 [overflow-wrap:anywhere]'
const dialogDescriptionClassName = 'mt-1 text-sm leading-relaxed text-muted-foreground'
const dialogFooterClassName =
  'flex shrink-0 flex-wrap justify-end gap-3 [&_button]:h-auto [&_button]:min-h-8 [&_button]:max-w-full [&_button]:whitespace-normal [&_button]:[overflow-wrap:anywhere] border-t border-border-300/90 px-5 py-3.5 [&_button:enabled]:cursor-pointer'
const dialogCloseButtonClassName = 'cursor-pointer rounded-lg text-muted-foreground'
const dialogFormLabelClassName = 'block text-sm font-medium text-foreground mb-1'
const dialogFormHelpClassName = 'text-xs leading-relaxed text-foreground/90 mb-2'
const dialogFormInputClassName =
  'rounded-lg border border-input bg-bg-000 text-foreground shadow-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25'
const dialogFormTextareaClassName = `${dialogFormInputClassName} w-full resize-none px-3 py-2 text-sm outline-none`
const dialogCancelButtonClassName =
  'cursor-pointer border-0 shadow-none hover:bg-bg-200 hover:text-foreground'
const dialogSectionClassName = '@container rounded-lg border border-border text-sm'
const dialogSectionTriggerClassName =
  'h-auto min-h-10 w-full justify-start gap-2 rounded-[calc(var(--radius-lg)-1px)] bg-clip-border px-3 py-2 text-start whitespace-normal aria-expanded:rounded-b-none aria-expanded:border-b-border aria-expanded:bg-transparent aria-expanded:hover:bg-muted dark:aria-expanded:hover:bg-muted/50'
const dialogSectionChevronClassName =
  'size-4 shrink-0 text-muted-foreground transition-transform group-aria-expanded/button:rotate-180 motion-reduce:transition-none'

export {
  dialogBodyClassName,
  dialogCancelButtonClassName,
  dialogCloseButtonClassName,
  dialogDescriptionClassName,
  dialogFooterClassName,
  dialogFormHelpClassName,
  dialogFormInputClassName,
  dialogFormLabelClassName,
  dialogFormTextareaClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogSectionChevronClassName,
  dialogSectionClassName,
  dialogSectionTriggerClassName,
  dialogTitleClassName
}
