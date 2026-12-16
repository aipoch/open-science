import { CircleHelp } from 'lucide-react'
import type { ComponentProps, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'

type FieldHelpProps = {
  label?: string
  content: ReactNode
  delayDuration?: number
  contentClassName?: string
  contentLabel?: string
  onOpenChange?: (open: boolean) => void
  triggerProps?: Pick<ComponentProps<typeof Button>, 'aria-keyshortcuts' | 'onKeyDown'>
}

// Keeps field guidance compact and consistent while callers retain ownership of the help content.
const FieldHelp = ({
  content,
  label,
  delayDuration = 200,
  contentClassName,
  contentLabel,
  onOpenChange,
  triggerProps
}: FieldHelpProps): React.JSX.Element => {
  const { t } = useTranslation()

  return (
    <TooltipProvider delayDuration={delayDuration}>
      <Tooltip onOpenChange={onOpenChange}>
        <TooltipTrigger asChild>
          <Button
            {...triggerProps}
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={label ? t('Help for {{field}}', { field: label }) : t('More information')}
            data-slot="field-help"
            className="size-6 rounded-full bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:text-foreground data-[state=delayed-open]:bg-muted data-[state=delayed-open]:text-foreground data-[state=instant-open]:bg-muted data-[state=instant-open]:text-foreground"
          >
            <CircleHelp className="size-3" aria-hidden="true" />
          </Button>
        </TooltipTrigger>
        <TooltipContent
          aria-label={contentLabel}
          side="top"
          sideOffset={6}
          className={cn(
            'max-w-[280px] px-3 py-2 text-xs leading-5 whitespace-normal',
            contentClassName
          )}
        >
          {content}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

export { FieldHelp }
