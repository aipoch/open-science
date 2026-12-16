import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { Cloud, ExternalLink } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { TeamLiteratureLookupMatch } from '../../../../../shared/team-literature'

// Show the uploader in a tooltip to leave room for titles in narrow tables.
export function TeamLibraryBadge({
  match,
  onView
}: Readonly<{ match: TeamLiteratureLookupMatch; onView?: () => void }>): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <span className="inline-flex items-center gap-1">
      <TooltipProvider disableHoverableContent>
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge variant="outline" className="gap-1 border-primary/30 text-primary" tabIndex={0}>
              <Cloud className="size-3" aria-hidden="true" />
              {t('Already in team library')}
            </Badge>
          </TooltipTrigger>
          <TooltipContent>
            {t('Added by {{name}}', { name: match.owner.display_name || match.owner.id })}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      {onView ? (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="h-6 gap-1 px-1.5 text-xs text-primary"
          onClick={onView}
        >
          <ExternalLink className="size-3" aria-hidden="true" />
          {t('View in team library')}
        </Button>
      ) : null}
    </span>
  )
}
