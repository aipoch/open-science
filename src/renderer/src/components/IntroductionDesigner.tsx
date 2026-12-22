import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { LayoutTemplate, Sparkles, X } from 'lucide-react'
import type {
  IntroductionTemplate,
  TemplateCommand,
  TemplateResult
} from '../../../shared/introduction-template'
import { PackageIntroductionFrame } from '@/pages/workspace/previews/PackageIntroductionFrame'
import { Alert } from './ui/alert'
import { Button } from './ui/button'
import { Textarea } from './ui/textarea'
import { ProgressBar } from './ui/progress-bar'
import { Select, SelectContent, SelectItem, SelectTrigger } from './ui/select'
import { matchReferences } from './package-note-check'
import { parseReferences } from './package-note-references'

type Props = {
  operationId: string
  command: TemplateCommand
  source: string
  resources: { name: string; destination: string; detail: string; image?: boolean }[]
  frame: Omit<React.ComponentProps<typeof PackageIntroductionFrame>, 'content'>
  preview: boolean
  editing: boolean
  disabled: boolean
  onPreview: (value: boolean) => void
  onAdopt: (html: string) => void
  onClose: () => void
  onStart: () => void
}
type Failure = Extract<TemplateResult, { kind: 'error' }>['reason'] | 'links'
type Round = { source: string; instruction: string }

export function IntroductionDesigner({
  operationId,
  command,
  source,
  resources,
  frame,
  preview,
  editing,
  disabled,
  onPreview,
  onAdopt,
  onClose,
  onStart
}: Props): React.JSX.Element {
  const { t } = useTranslation()
  const [catalog, setCatalog] = useState<IntroductionTemplate[]>()
  const [reload, setReload] = useState(0)
  const [template, setTemplate] = useState<IntroductionTemplate>()
  const [versions, setVersions] = useState<string[]>([])
  const [index, setIndex] = useState(0)
  const [input, setInput] = useState('')
  const [progress, setProgress] = useState('')
  const [failure, setFailure] = useState<{ reason: Failure; details?: string }>()
  const [candidate, setCandidate] = useState<string>()
  const current = useRef<string | undefined>(undefined)
  const last = useRef<Round>({ source, instruction: '' })
  const busy = Boolean(progress)
  const pending = busy || !!failure
  const latest = index === versions.length
  const content = versions[Math.min(index, versions.length - 1)] ?? source
  const messages: Record<Failure, string> = {
    timeout: t('Generation timed out. Check your connection and try again.'),
    links: t(
      'Some links are still missing after two repairs. Specify another resource or remove the link.'
    ),
    invalid: t('The generated page could not be previewed.'),
    catalog: t('Could not load the template.'),
    model: t('Check the Session model and try again.'),
    cancelled: t('Generation stopped.')
  }
  useEffect(() => {
    let ignore = false
    void command({ action: 'list' })
      .then((result) => {
        if (!ignore) setCatalog(result.kind === 'catalog' ? result.templates : [])
      })
      .catch(() => {
        if (!ignore) setCatalog([])
      })
    return () => {
      ignore = true
    }
  }, [command, reload])
  useEffect(
    () => () => {
      const id = current.current
      current.current = undefined
      if (id) void command({ action: 'cancel', id }).catch(() => undefined)
    },
    [command]
  )

  function fail(reason: Failure, details?: string): void {
    current.current = undefined
    setCandidate(undefined)
    setProgress('')
    setFailure({ reason, details })
  }
  function prepared(ok: boolean): void {
    if (!candidate || !current.current) return
    if (!ok) {
      fail('invalid')
      return
    }
    current.current = undefined
    setVersions([...versions, candidate])
    setCandidate(undefined)
    setProgress('')
  }
  useEffect(() => {
    if (!candidate) return
    const timer = setTimeout(() => fail('invalid'), 15000)
    return () => clearTimeout(timer)
  }, [candidate])

  async function generate(item: IntroductionTemplate, round: Round): Promise<void> {
    if (current.current || disabled) return
    last.current = round
    onStart()
    setTemplate(item)
    setIndex(versions.length)
    setFailure(undefined)
    setProgress(t('Generating…'))
    let html = round.source
    let instruction = round.instruction
    for (let attempt = 0; attempt <= 2; attempt++) {
      const id = crypto.randomUUID()
      current.current = id
      try {
        const result = await command({
          action: 'generate',
          operationId,
          id,
          template: item.id,
          version: item.version,
          source: html,
          instruction,
          resources: resources.slice(0, 200).map(({ name, destination, image }) => ({
            name: name.slice(0, 512),
            destination,
            image: !!image
          }))
        })
        if (current.current !== id) return
        if (result.kind !== 'generated') {
          fail(result.kind === 'error' ? result.reason : 'invalid')
          return
        }
        html = result.html
        const issues = matchReferences(
          parseReferences('html', html),
          resources.map(({ detail, image }) => ({ detail, image: !!image }))
        )
        if (!issues.length) {
          setProgress(t('Preview'))
          setCandidate(html)
          return
        }
        const paths = issues
          .slice(0, 12)
          .map((issue) => issue.path.slice(0, 160))
          .join('\n')
        if (attempt === 2) {
          fail('links', paths)
          return
        }
        setProgress(t('Repairing links ({{attempt}}/2)…', { attempt: attempt + 1 }))
        instruction =
          'Replace these broken links using the provided destinations or remove them:\n' + paths
      } catch {
        if (current.current === id) fail('invalid')
        return
      }
    }
  }
  function adopt(): void {
    const id = current.current
    current.current = undefined
    if (id) void command({ action: 'cancel', id }).catch(() => undefined)
    setCandidate(undefined)
    setFailure(undefined)
    setProgress('')
    onAdopt(content)
  }
  const close = (
    <Button type="button" size="icon" variant="ghost" aria-label={t('Close')} onClick={onClose}>
      <X className="size-4" />
    </Button>
  )
  if (!template)
    return (
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto">
        <div className="flex items-center justify-between text-sm font-medium">
          {t('Choose a template')}
          {close}
        </div>
        {!catalog ? (
          t('Loading…')
        ) : !catalog.length ? (
          <Alert
            level="error"
            role="alert"
            description={messages.catalog}
            actions={{
              primary: {
                label: t('Retry'),
                onClick: () => {
                  setCatalog(undefined)
                  setReload(reload + 1)
                }
              }
            }}
          />
        ) : (
          catalog.map((item) => (
            <div
              key={item.id}
              className="flex flex-wrap items-center gap-3 rounded-xl border bg-card p-3 text-xs"
            >
              <div className="grid size-14 place-items-center rounded-lg bg-primary/10 text-primary">
                <LayoutTemplate className="size-6" />
              </div>
              <div className="min-w-32 flex-1 space-y-1 break-words">
                <strong>{item.bytes ? item.title : t('Research overview')}</strong>{' '}
                <span className="text-muted-foreground">v{item.version}</span>
                <p className="text-muted-foreground">
                  {item.bytes
                    ? item.description
                    : t('Present the research question, key findings and supporting materials.')}
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                disabled={disabled}
                onClick={() => void generate(item, { source, instruction: '' })}
              >
                {t('Use template')}
              </Button>
            </div>
          ))
        )}
        <p className="text-xs text-muted-foreground">
          {t(
            'The model receives the Session title and description, HTML, and resource names and links.'
          )}
        </p>
      </div>
    )
  return (
    <div
      className={
        editing ? 'order-last shrink-0' : 'flex min-h-0 flex-1 flex-col gap-2 overflow-auto'
      }
    >
      {!editing && (
        <>
          <div className="flex items-center gap-2">
            <Sparkles className="size-4 shrink-0 text-primary" />
            <strong className="min-w-0 flex-1 truncate text-xs">
              {template.bytes ? template.title : t('Research overview')}
            </strong>
            <Select value={String(index)} onValueChange={(value) => setIndex(Number(value))}>
              <SelectTrigger aria-label={t('Version')} className="h-7 w-auto gap-2 text-xs">
                v{index + 1}
              </SelectTrigger>
              <SelectContent>
                {Array.from({ length: versions.length + Number(pending) }, (_, i) => i)
                  .reverse()
                  .map((i) => (
                    <SelectItem key={i} value={String(i)}>
                      v{i + 1}{' '}
                      {i === versions.length
                        ? busy
                          ? t('Generating…')
                          : t('Generation failed')
                        : ''}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
            {close}
          </div>
          <div className="flex min-h-36 flex-1 overflow-auto flex-col gap-2 rounded-xl border border-primary/25 bg-card p-2">
            <div className="min-h-16 flex-1 overflow-auto rounded-lg bg-muted/30">
              {preview && content ? (
                <PackageIntroductionFrame {...frame} content={content} />
              ) : (
                <pre className="whitespace-pre-wrap break-all p-2 font-mono text-xs">
                  {content || 'introduction.html'}
                </pre>
              )}
            </div>
            {latest && failure ? (
              <Alert
                level="error"
                role="alert"
                title={t('Generation failed')}
                description={messages[failure.reason]}
                diagnostics={
                  failure.details
                    ? { mode: 'disclosure', label: t('Technical details'), text: failure.details }
                    : undefined
                }
                actions={{
                  primary: {
                    label: t('Regenerate'),
                    onClick: () => void generate(template, last.current)
                  }
                }}
              />
            ) : latest && busy ? (
              <div role="status" className="space-y-2 text-xs text-primary">
                {progress}
                <ProgressBar label={progress} />
              </div>
            ) : (
              <div className="flex flex-wrap justify-end gap-2">
                <Button type="button" size="sm" variant="outline" onClick={() => onPreview(true)}>
                  {t('Preview')}
                </Button>
                <Button type="button" size="sm" disabled={disabled} onClick={adopt}>
                  {t('Use this version')}
                </Button>
              </div>
            )}
          </div>
          {candidate && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute size-px overflow-hidden opacity-0"
            >
              <PackageIntroductionFrame
                {...frame}
                content={candidate}
                onOpenLink={() => undefined}
                onPrepared={prepared}
              />
            </div>
          )}
        </>
      )}
      <div className="flex shrink-0 items-end gap-2 border-t border-border pt-2">
        <Textarea
          className="min-h-12 resize-none text-xs"
          rows={2}
          disabled={busy || disabled}
          maxLength={4096}
          aria-label={t('Describe changes')}
          placeholder={t('Describe changes')}
          value={input}
          onChange={(event) => setInput(event.target.value)}
        />
        <Button
          type="button"
          size="sm"
          disabled={!input.trim() || busy || disabled}
          onClick={() => {
            void generate(template, {
              source: editing ? source : content,
              instruction: input.trim()
            })
            setInput('')
          }}
        >
          {t('Send')}
        </Button>
        {editing && close}
      </div>
    </div>
  )
}
