import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { CopyMinus, CopyPlus, Search, SlidersHorizontal, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { sessionGroups, type SidebarSessionList } from './use-sidebar-session-list'

export function SessionListControls({ list }: { list: SidebarSessionList }): React.JSX.Element {
  const { t } = useTranslation()
  const trigger = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const labels = list.sections.map((section) => section.label)
  const canCollapse = labels.some((label) => !list.collapsed.has(label))
  const FoldIcon = canCollapse ? CopyMinus : CopyPlus
  function closeSearch(): void {
    list.changeQuery(null)
    trigger.current?.focus()
  }
  return (
    <div className="shrink-0 px-2">
      <div className="flex items-center gap-1">
        <Button
          size="sm"
          variant="ghost"
          className="me-auto min-w-0 gap-1.5 px-1.5 text-xs text-muted-foreground"
          disabled={!labels.length}
          onClick={() => list.toggleGroups(labels, canCollapse)}
        >
          <FoldIcon className="size-3.5" />
          {canCollapse ? t('Collapse all') : t('Expand all')}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className={
                list.hidden.length ? 'relative bg-primary/10 text-primary' : 'text-muted-foreground'
              }
              title={t('Session view options')}
              aria-label={t('Session view options')}
            >
              <SlidersHorizontal className="size-3.5" />
              {list.hidden.length > 0 && (
                <span
                  className="absolute end-1 top-1 size-1 rounded-full bg-primary"
                  aria-hidden="true"
                />
              )}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-44">
            <DropdownMenuLabel>{t('Sort by')}</DropdownMenuLabel>
            {(['updated', 'title'] as const).map((mode) => (
              <DropdownMenuCheckboxItem
                key={mode}
                role="menuitemradio"
                checked={list.sort === mode}
                onCheckedChange={() => list.changeSort(mode)}
              >
                {mode === 'title' ? t('Title A–Z') : t('Last updated')}
              </DropdownMenuCheckboxItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t('Show groups')}</DropdownMenuLabel>
            {sessionGroups.map((group) => (
              <DropdownMenuCheckboxItem
                key={group}
                checked={!list.hidden.includes(group)}
                onSelect={(event) => event.preventDefault()}
                onCheckedChange={() => list.toggleFilter(group)}
              >
                {t(group)}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <Button
          ref={trigger}
          variant={list.query === null ? 'ghost' : 'secondary'}
          size="icon-sm"
          title={t('Search session titles')}
          aria-label={t('Search session titles')}
          aria-expanded={list.query !== null}
          onClick={() => (list.query === null ? list.changeQuery('') : closeSearch())}
        >
          <Search className="size-3.5" />
        </Button>
      </div>
      {list.query !== null && (
        <div className="relative mt-1">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            autoFocus
            ref={input}
            type="search"
            aria-label={t('Search session titles')}
            placeholder={t('Search session titles')}
            value={list.query}
            onChange={(event) => list.changeQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                event.preventDefault()
                event.stopPropagation()
                closeSearch()
              }
            }}
            className="h-8 rounded-full border-transparent bg-muted ps-8 pe-8 [&::-webkit-search-cancel-button]:hidden"
          />
          {list.query && (
            <Button
              size="icon-sm"
              variant="ghost"
              className="absolute inset-y-0 end-1 my-auto size-6"
              aria-label={t('Clear search')}
              onClick={() => {
                list.changeQuery('')
                input.current?.focus()
              }}
            >
              <X className="size-3.5" />
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
