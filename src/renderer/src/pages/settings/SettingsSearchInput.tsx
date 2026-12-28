import { Search, X } from 'lucide-react'
import { useRef, useState, type ChangeEvent, type ComponentProps } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

import {
  getSettingsSearchKeyShortcuts,
  useSettingsSearchShortcut,
  type SettingsSearchScope
} from './settings-search-shortcut'

type SettingsSearchInputProps = Omit<ComponentProps<typeof Input>, 'ref' | 'type'> & {
  containerClassName?: string
  // Local fields add Alt so they never advertise or claim the global settings shortcut.
  shortcutScope?: SettingsSearchScope
  showLocalShortcut?: boolean
}

export const SettingsSearchInput = ({
  className,
  containerClassName,
  shortcutScope = 'local',
  showLocalShortcut = false,
  value,
  defaultValue,
  onChange,
  ...props
}: SettingsSearchInputProps): React.JSX.Element => {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLInputElement>(null)
  const isMac = window.api?.platform === 'darwin'
  const localHint = shortcutScope === 'local' && showLocalShortcut
  useSettingsSearchShortcut(inputRef, true, shortcutScope)
  const [uncontrolledText, setUncontrolledText] = useState(
    typeof defaultValue === 'string' ? defaultValue : ''
  )
  const hasText = value !== undefined ? String(value).length > 0 : uncontrolledText.length > 0

  const handleChange = (event: ChangeEvent<HTMLInputElement>): void => {
    setUncontrolledText(event.target.value)
    onChange?.(event)
  }

  const clearQuery = (): void => {
    const input = inputRef.current
    if (!input) return
    // Route the clear through a real input event so controlled and uncontrolled parents both see
    // a normal change, then keep focus in the field for continued typing.
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, '')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    setUncontrolledText('')
    input.focus()
  }

  return (
    <div className={cn('group relative min-w-0 flex-1', containerClassName)}>
      <Search
        className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
        aria-hidden="true"
      />
      <Input
        {...props}
        ref={inputRef}
        type="search"
        // Keep :placeholder-shown available even when callers omit placeholder copy.
        placeholder={props.placeholder || ' '}
        value={value}
        defaultValue={defaultValue}
        onChange={handleChange}
        aria-keyshortcuts={getSettingsSearchKeyShortcuts(shortcutScope)}
        className={cn(
          'peer pl-8 pr-2.5 [&::-webkit-search-cancel-button]:hidden',
          shortcutScope === 'global' && '[&:placeholder-shown:not(:focus)]:pr-20',
          localHint && !hasText && 'pr-24',
          // The clear button needs more room than the text-only padding once the field has text.
          hasText && 'pr-8!',
          className
        )}
      />
      {shortcutScope === 'global' || (localHint && !hasText) ? (
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 items-center gap-1',
            localHint ? 'flex' : 'hidden peer-[:placeholder-shown:not(:focus)]:flex'
          )}
        >
          {[isMac ? '⌘' : 'Ctrl', ...(localHint ? [isMac ? '⌥' : 'Alt'] : []), 'K'].map((key) => (
            <kbd
              key={key}
              className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-border bg-muted px-1 font-mono text-[10px] leading-none text-muted-foreground shadow-sm"
            >
              {key}
            </kbd>
          ))}
        </span>
      ) : null}
      {hasText ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-slot="settings-search-clear"
          aria-label={t('Clear search')}
          title={t('Clear search')}
          className="absolute inset-y-0 right-1.5 my-auto text-muted-foreground hover:text-foreground"
          onMouseDown={(event) => event.preventDefault()}
          onClick={clearQuery}
        >
          <X className="size-3.5" strokeWidth={2} aria-hidden="true" />
        </Button>
      ) : null}
    </div>
  )
}

export function SettingsSearchForm({
  onSearch,
  className,
  ...props
}: SettingsSearchInputProps & { onSearch: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <form
      role="search"
      className="flex h-8 min-w-0 flex-1 items-center rounded-lg border border-input pr-1 transition-colors has-[:focus-visible]:border-ring has-[:focus-visible]:ring-3 has-[:focus-visible]:ring-ring/50 dark:bg-input/30"
      onSubmit={(event) => {
        event.preventDefault()
        if (!props.disabled) onSearch()
      }}
    >
      <SettingsSearchInput
        {...props}
        className={cn('h-7 border-0 focus-visible:ring-0 dark:bg-transparent', className)}
      />
      <Button
        type="submit"
        size="xs"
        className="h-6! shrink-0 bg-primary/10 px-3 text-primary hover:bg-primary/15"
        disabled={props.disabled}
      >
        {t('Search')}
      </Button>
    </form>
  )
}
