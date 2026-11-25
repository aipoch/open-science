import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { validLink } from './manuscript-link'

export function ManuscriptLinkForm({
  link,
  onApply,
  onCancel
}: {
  link: string | null
  onApply: (url: string | null) => void
  onCancel: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const [url, setUrl] = useState(link ?? '')
  const input = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true })
    input.current?.select()
  }, [])
  return (
    <form
      className="ms-link-dialog"
      onSubmit={(event) => {
        event.preventDefault()
        if (validLink(url.trim())) onApply(url.trim())
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onCancel()
        }
      }}
    >
      <input
        type="url"
        ref={input}
        aria-label={t('URL')}
        placeholder={t('Paste or enter a link')}
        value={url}
        onChange={(event) => setUrl(event.target.value)}
        required
      />
      <button type="submit" disabled={!validLink(url.trim())}>
        {t('Confirm')}
      </button>
      {link !== null && (
        <button type="button" onClick={() => onApply(null)}>
          {t('Remove link')}
        </button>
      )}
    </form>
  )
}
