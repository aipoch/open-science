import { VisibleSource } from '@/components/source-editor/VisibleSource'
import { cn } from '@/lib/utils'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { useTranslation } from 'react-i18next'

const NotebookCodeBlock = ({
  code,
  language,
  highlightLine
}: {
  code: string
  language?: string
  highlightLine?: number
}): React.JSX.Element => {
  const { t } = useTranslation()
  const id = useId()
  const [copied, setCopied] = useState(false)
  const resetTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const lines = useMemo(() => {
    const normalized = code.replace(/\0/g, '').replace(/\r\n?/g, '\n')
    return normalized.length > 0 ? normalized.split('\n') : ['']
  }, [code])
  const lineNumberWidth = `${String(lines.length).length + 2}ch`

  useEffect(() => () => clearTimeout(resetTimer.current), [])

  const copyCode = (): void => {
    if (!navigator.clipboard?.writeText) return

    void navigator.clipboard
      .writeText(code)
      .then(() => {
        setCopied(true)
        clearTimeout(resetTimer.current)
        resetTimer.current = setTimeout(() => setCopied(false), 1500)
      })
      .catch(() => {})
  }

  return (
    <div className="group relative w-full bg-bg-200">
      <button
        type="button"
        className="absolute right-2 top-2 z-10 rounded bg-bg-300/80 p-1.5 text-text-300 opacity-60 backdrop-blur-sm transition-[background-color,color,opacity] duration-150 hover:bg-bg-300 hover:text-text-100 focus-visible:opacity-100 focus-visible:keyboard-focus active:bg-bg-300 disabled:cursor-not-allowed disabled:opacity-40 motion-reduce:transition-none group-hover:opacity-100"
        aria-label={copied ? t('Copied') : t('Copy to clipboard')}
        disabled={!navigator.clipboard?.writeText}
        onClick={copyCode}
      >
        <span key={String(copied)} className="button-feedback">
          {copied ? (
            <Check className="size-3.5" aria-hidden="true" />
          ) : (
            <Copy className="size-3.5" aria-hidden="true" />
          )}
        </span>
      </button>
      <VisibleSource
        documentId={id}
        value={code}
        language={language}
        label={t('Code')}
        errorLine={highlightLine}
      >
        <div className="scrollbar-auto-hide h-full overflow-auto">
          <pre className="m-0 w-max min-w-full p-4 font-mono text-[13px] leading-[1.5]">
            <code>
              {lines.map((line, index) => (
                <div
                  key={index}
                  className={cn('flex min-w-max', highlightLine === index + 1 && 'bg-danger-900')}
                >
                  <span
                    data-testid="source-line-number"
                    className="inline-block select-none pr-4 text-right text-text-300"
                    style={{ minWidth: lineNumberWidth }}
                    aria-hidden="true"
                  >
                    {index + 1}
                  </span>
                  <span className="min-w-0 flex-1 whitespace-pre break-normal text-text-000">
                    {line || '\u00a0'}
                  </span>
                </div>
              ))}
            </code>
          </pre>
        </div>
      </VisibleSource>
    </div>
  )
}

export { NotebookCodeBlock }
