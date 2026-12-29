import {
  openSearchPanel,
  closeSearchPanel,
  findNext,
  findPrevious,
  replaceNext,
  SearchQuery,
  setSearchQuery
} from '@codemirror/search'
import type { EditorView } from '@codemirror/view'
import { ArrowDown, ArrowUp, Search, X } from 'lucide-react'
import { useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../ui/button'
import { Input } from '../ui/input'

export function SourceNavigation({
  view,
  scope,
  firstLine,
  readOnly
}: {
  view: RefObject<EditorView | null>
  scope: 'page' | 'document'
  firstLine: number
  readOnly: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [replacement, setReplacement] = useState('')
  const [miss, setMiss] = useState(false)
  const name = scope === 'page' ? t('Find on this page') : t('Find in document')
  function run(command: typeof findNext): void {
    const editor = view.current
    if (!editor || !query) return
    openSearchPanel(editor)
    editor.dispatch({
      effects: setSearchQuery.of(
        new SearchQuery({ search: query, replace: replacement, literal: true })
      )
    })
    setMiss(!command(editor))
  }
  function close(): void {
    if (view.current) closeSearchPanel(view.current)
    setOpen(false)
    view.current?.focus()
  }
  if (!open)
    return (
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        className="absolute end-2 top-1 z-10 bg-background/90 text-muted-foreground"
        aria-label={name}
        title={name}
        onClick={() => setOpen(true)}
      >
        <Search />
      </Button>
    )
  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border bg-background p-1"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return
        if (
          event.key === 'Escape' ||
          (event.key === 'Enter' && event.target instanceof HTMLInputElement)
        ) {
          event.preventDefault()
          event.stopPropagation()
          if (event.key === 'Escape') close()
        }
      }}
    >
      <Input
        autoFocus
        className="h-7 w-28 flex-1"
        aria-label={name}
        placeholder={name}
        value={query}
        onChange={(e) => {
          if (view.current) closeSearchPanel(view.current)
          setQuery(e.target.value)
          setMiss(false)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing)
            run(e.shiftKey ? findPrevious : findNext)
        }}
      />
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={t('Previous match')}
        disabled={!query}
        onClick={() => run(findPrevious)}
      >
        <ArrowUp />
      </Button>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={t('Next match')}
        disabled={!query}
        onClick={() => run(findNext)}
      >
        <ArrowDown />
      </Button>
      {!readOnly && (
        <>
          <Input
            className="h-7 w-24"
            aria-label={t('Replacement value')}
            placeholder={t('Replacement value')}
            value={replacement}
            onChange={(e) => setReplacement(e.target.value)}
          />
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={!query}
            onClick={() => run(replaceNext)}
          >
            {t('Replace')}
          </Button>
        </>
      )}
      <Input
        type="number"
        min={firstLine}
        className="h-7 w-28"
        aria-label={t('Go to line')}
        placeholder={t('Go to line')}
        onKeyDown={(event) => {
          const editor = view.current
          if (!editor || event.key !== 'Enter' || event.nativeEvent.isComposing) return
          const line = event.currentTarget.valueAsNumber - firstLine + 1
          if (!Number.isInteger(line) || line < 1 || line > editor.state.doc.lines) {
            event.currentTarget.select()
            return
          }
          editor.dispatch({
            selection: { anchor: editor.state.doc.line(line).from },
            scrollIntoView: true
          })
          close()
        }}
      />
      <Button type="button" size="icon-xs" variant="ghost" aria-label={t('Close')} onClick={close}>
        <X />
      </Button>
      {miss && (
        <span role="status" className="text-xs text-muted-foreground">
          {t('No matches found')}
        </span>
      )}
    </div>
  )
}
