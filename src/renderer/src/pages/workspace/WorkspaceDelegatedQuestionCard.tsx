import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, ChevronLeft, ChevronRight } from 'lucide-react'

import { Alert } from '@/components/ui/alert'
import { parseApplicationCommandError } from '../../../../shared/application-command-contract'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { ElicitationOptionDetails } from './ElicitationOptionDetails'
import { ChoiceKindChip } from './ChoiceKindChip'
import type { ElicitationResponse } from '../../../../shared/acp'
import type {
  DelegatedQuestionAnswer,
  DelegatedQuestionRequest
} from '../../../../shared/session-persistence'

// Answer values travel to the agent and are compared against on read-back, so they stay English no
// matter the UI language. Only the buttons' visible labels are translated.
const AGENT_DECIDES_ANSWER = 'Let the agent decide'
const SKIPPED_ANSWER = 'Skipped'
const DRAFT_DEBOUNCE_MS = 300

type Props = Readonly<{
  projectId: string
  sessionId: string
  request: DelegatedQuestionRequest
  onRespond(response: ElicitationResponse): Promise<void>
}>

const WorkspaceDelegatedQuestionCard = ({
  projectId,
  sessionId,
  request,
  onRespond
}: Props): React.JSX.Element => {
  const { t } = useTranslation()
  const optionDetailsId = useId()
  const [answers, setAnswers] = useState<DelegatedQuestionAnswer[]>(() => [...request.draftAnswers])
  const [questionIndex, setQuestionIndex] = useState(request.draftQuestionIndex)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<{ detail: string; draft: boolean }>()
  const [conflict, setConflict] = useState(false)
  const baseline = useRef({
    draftAnswers: request.draftAnswers,
    draftQuestionIndex: request.draftQuestionIndex
  })
  const confirming = useRef(false)
  const confirmationCount = useRef(0)
  const mounted = useRef(true)
  const draftInFlight = useRef(false)
  const pendingDraft = useRef<ElicitationResponse | undefined>(undefined)
  const scheduledDraft = useRef<ElicitationResponse | undefined>(undefined)
  const draftTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const flushScheduledDraftRef = useRef<() => void>(() => undefined)
  const question = request.questions[questionIndex]
  const currentAnswer = answers.find((answer) => answer.questionIndex === questionIndex)?.value

  const responseError = (caught: unknown, draft: boolean): void => {
    if (mounted.current && !(draft && confirming.current)) {
      setError({ detail: caught instanceof Error ? caught.message : String(caught), draft })
    }
  }

  const drainDrafts = (): void => {
    const response = pendingDraft.current
    const draft = response?.delegatedQuestion
    if (draftInFlight.current || !response || !draft || draft.questionIndex === undefined) return
    const draftQuestionIndex = draft.questionIndex
    pendingDraft.current = undefined
    draftInFlight.current = true
    if (mounted.current) setError(undefined)
    const generation = confirmationCount.current
    void Promise.resolve()
      // Bind at dispatch so queued writes include our own last acknowledged save.
      .then(() =>
        onRespond({ ...response, delegatedQuestion: { ...draft, expectedDraft: baseline.current } })
      )
      .then(() => {
        baseline.current = {
          draftQuestionIndex,
          draftAnswers: draft.answers.map(({ questionIndex, value }) => ({
            questionIndex,
            value: typeof value === 'string' ? value.trim() : value
          }))
        }
      })
      .catch((error: unknown) => {
        if (generation !== confirmationCount.current) return
        if (parseApplicationCommandError(error)?.code === 'edit-conflict') {
          pendingDraft.current = undefined
          cancelScheduledDraft()
          if (mounted.current) setConflict(true)
          return
        }
        responseError(error, true)
      })
      .finally(() => {
        draftInFlight.current = false
        drainDrafts()
      })
  }

  const queueDraft = (response: ElicitationResponse): void => {
    pendingDraft.current = response
    drainDrafts()
  }

  const cancelScheduledDraft = (): void => {
    if (draftTimer.current !== undefined) clearTimeout(draftTimer.current)
    draftTimer.current = undefined
    scheduledDraft.current = undefined
  }

  const flushScheduledDraft = (): void => {
    if (draftTimer.current !== undefined) clearTimeout(draftTimer.current)
    draftTimer.current = undefined
    const response = scheduledDraft.current
    scheduledDraft.current = undefined
    if (response) queueDraft(response)
  }

  useEffect(() => {
    flushScheduledDraftRef.current = flushScheduledDraft
  })

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      flushScheduledDraftRef.current()
    }
  }, [])

  const buildResponse = (
    action: 'draft' | 'confirm',
    nextAnswers: readonly DelegatedQuestionAnswer[],
    nextQuestionIndex = questionIndex
  ): ElicitationResponse => ({
    requestId: request.requestId,
    action: 'accept',
    delegatedQuestion: {
      projectId,
      sessionId,
      action,
      answers: nextAnswers,
      ...(action === 'draft' ? { questionIndex: nextQuestionIndex } : {})
    }
  })

  const send = async (
    action: 'draft' | 'confirm',
    nextAnswers: readonly DelegatedQuestionAnswer[],
    nextQuestionIndex = questionIndex
  ): Promise<void> => {
    if (mounted.current) setError(undefined)
    const response = buildResponse(action, nextAnswers, nextQuestionIndex)
    if (action === 'draft') {
      queueDraft(response)
      return
    }
    pendingDraft.current = undefined
    try {
      await onRespond(response)
    } catch (caught) {
      responseError(caught, false)
    }
  }

  const choose = (value: string | string[], debounce = false): void => {
    if (conflict) return
    const next = [
      ...answers.filter((answer) => answer.questionIndex !== questionIndex),
      ...((Array.isArray(value) ? value.length > 0 : value.trim())
        ? [{ questionIndex, value }]
        : [])
    ].sort((left, right) => left.questionIndex - right.questionIndex)
    setAnswers(next)
    cancelScheduledDraft()
    if (debounce) {
      scheduledDraft.current = buildResponse('draft', next)
      draftTimer.current = setTimeout(flushScheduledDraft, DRAFT_DEBOUNCE_MS)
      return
    }
    void send('draft', next).catch(() => undefined)
  }

  const move = (nextIndex: number): void => {
    cancelScheduledDraft()
    setQuestionIndex(nextIndex)
    if (!conflict) void send('draft', answers, nextIndex).catch(() => undefined)
  }

  const confirm = async (): Promise<void> => {
    if (confirming.current || answers.length !== request.questions.length) return
    confirmationCount.current++
    confirming.current = true
    setSubmitting(true)
    cancelScheduledDraft()
    try {
      await send('confirm', answers)
    } finally {
      confirming.current = false
      setSubmitting(false)
    }
  }

  return (
    <section
      data-testid="delegated-question-card"
      className="relative z-10 mb-2 rounded-2xl border border-border-200 bg-bg-000 p-4 text-text-000 shadow-card"
      aria-label={t('Question from {{name}}', { name: request.sourceName })}
    >
      <p className="mb-1 text-xs font-medium text-text-100">
        {t('Asked by {{name}}', { name: request.sourceName })}
      </p>
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <ChoiceKindChip kind={question.kind} />
          <h3 className="min-w-0 flex-1 whitespace-pre-wrap break-words text-base font-semibold">
            {question.question}
          </h3>
        </div>
        <span className="shrink-0 text-xs text-text-300">
          {t('{{current}} of {{total}}', {
            current: questionIndex + 1,
            total: request.questions.length
          })}
        </span>
      </div>
      <div className="mt-3 max-h-[min(24rem,50vh)] overflow-y-auto">
        {question.options.map((option, index) => {
          const selected = Array.isArray(currentAnswer)
            ? currentAnswer.includes(option.label)
            : currentAnswer === option.label
          return (
            <button
              key={option.label}
              type="button"
              disabled={conflict}
              aria-label={option.label}
              aria-describedby={
                option.description || option.pros || option.cons
                  ? `${optionDetailsId}-${questionIndex}-${index}`
                  : undefined
              }
              aria-pressed={selected}
              className={cn(
                'flex w-full items-start gap-3 border-b border-border-200 px-3 py-3 text-left hover:bg-bg-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40',
                selected && 'bg-bg-200'
              )}
              onClick={() => {
                if (question.kind !== 'multi-select') return choose(option.label)
                const previous = Array.isArray(currentAnswer) ? currentAnswer : []
                const next = selected
                  ? previous.filter((value) => value !== option.label)
                  : [...previous, option.label]
                choose(
                  question.options
                    .filter((candidate) => next.includes(candidate.label))
                    .map((candidate) => candidate.label)
                )
              }}
            >
              <span
                className={cn(
                  'grid size-7 shrink-0 place-items-center rounded-lg text-sm shadow-sm',
                  selected ? 'bg-primary text-primary-foreground' : 'bg-bg-000 text-text-100'
                )}
              >
                {selected ? <Check className="size-4" aria-label={t('Selected')} /> : index + 1}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block break-words text-sm font-medium">{option.label}</span>
                <span id={`${optionDetailsId}-${questionIndex}-${index}`}>
                  <ElicitationOptionDetails option={option} />
                </span>
              </span>
            </button>
          )
        })}
        <button
          type="button"
          className="w-full border-b border-border-200 px-3 py-3 text-left text-sm font-medium hover:bg-bg-200"
          disabled={conflict}
          onClick={() => choose(AGENT_DECIDES_ANSWER)}
        >
          {t('Let the agent decide')}
        </button>
        <div className="flex items-start gap-2 border-b border-border-200 px-3 py-2">
          <Textarea
            aria-label={t('Type your own answer')}
            placeholder={t('Or type your own answer…')}
            rows={1}
            readOnly={conflict}
            maxLength={4_000}
            value={
              typeof currentAnswer === 'string' &&
              currentAnswer &&
              currentAnswer !== AGENT_DECIDES_ANSWER &&
              currentAnswer !== SKIPPED_ANSWER &&
              !question.options.some((option) => option.label === currentAnswer)
                ? currentAnswer
                : ''
            }
            className="min-h-9 flex-1 resize-none border-0 bg-transparent shadow-none focus-visible:ring-0"
            onChange={(event) => choose(event.currentTarget.value, true)}
            onBlur={flushScheduledDraft}
          />
          <Button
            type="button"
            variant="ghost"
            disabled={conflict}
            onClick={() => choose(SKIPPED_ANSWER)}
          >
            {t('Skip')}
          </Button>
        </div>
      </div>
      <div className="mt-3 flex items-center justify-end gap-2">
        {questionIndex > 0 ? (
          <Button type="button" variant="ghost" onClick={() => move(questionIndex - 1)}>
            <ChevronLeft className="size-4" aria-hidden="true" />
            {t('Back')}
          </Button>
        ) : null}
        {currentAnswer ? (
          <Button
            type="button"
            disabled={submitting || (conflict && questionIndex === request.questions.length - 1)}
            onClick={() => {
              if (questionIndex === request.questions.length - 1) void confirm()
              else move(questionIndex + 1)
            }}
          >
            {questionIndex === request.questions.length - 1 ? t('Finish') : t('Next')}
            <ChevronRight className="size-4" aria-hidden="true" />
          </Button>
        ) : null}
      </div>
      {conflict ? (
        <Alert
          variant="inline"
          level="warning"
          role="alert"
          className="mt-2"
          description={t(
            'Answers changed elsewhere. Copy your edits before reopening the session.'
          )}
        />
      ) : error ? (
        <div className="mt-2 text-sm">
          <p role="alert">
            {error.draft
              ? t('Could not save the response.')
              : t('Could not confirm that your response was submitted.')}
          </p>
          <details className="text-xs text-muted-foreground">
            <summary>{t('Error details')}</summary>
            {error.detail}
          </details>
        </div>
      ) : null}
    </section>
  )
}

export { WorkspaceDelegatedQuestionCard }
