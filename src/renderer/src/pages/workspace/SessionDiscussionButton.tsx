import { useEffect, useRef, useState } from 'react'
import { LoaderCircle, MessageSquare } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import { loadSessionDiscussionContext, openDiscussionDraft } from './workspace-session-actions'

export const SessionDiscussionButton = ({
  projectId,
  sessionId
}: {
  projectId: string
  sessionId: string
}): React.JSX.Element => {
  const { t } = useTranslation()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string>()
  const request = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => request.current?.abort(), [projectId, sessionId])
  const open = async (): Promise<void> => {
    if (request.current && !request.current.signal.aborted) return
    const abort = new AbortController()
    request.current = abort
    setPending(true)
    setError(undefined)
    try {
      const selection = await loadSessionDiscussionContext(projectId, sessionId, abort.signal)
      if (abort.signal.aborted) return
      if (!selection) throw new Error(t('No recorded steps are available.'))
      if (!openDiscussionDraft(selection))
        throw new Error(
          t(
            'Could not open the discussion. Check that the source project is available and try again.'
          )
        )
    } catch (reason) {
      if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (!abort.signal.aborted) {
        request.current = undefined
        setPending(false)
      }
    }
  }
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        className="px-2 text-xs"
        disabled={pending}
        onClick={() => void open()}
      >
        {pending ? (
          <LoaderCircle
            className="size-4 animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
        ) : (
          <MessageSquare className="size-4" aria-hidden="true" />
        )}
        {t('Discuss')}
      </Button>
      {error ? (
        <Alert
          level="warning"
          variant="inline"
          description={error}
          actions={{
            primary: { label: t('Retry'), onClick: () => void open(), disabled: pending }
          }}
        />
      ) : null}
    </>
  )
}
