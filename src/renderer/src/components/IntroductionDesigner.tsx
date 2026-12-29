import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CircleHelp, LayoutTemplate, PencilLine, Sparkles, X } from 'lucide-react'
import type {
  IntroductionTemplate,
  TemplateCommand,
  TemplateResult
} from '../../../shared/introduction-template'
import { PackageIntroductionFrame } from '@/pages/workspace/previews/PackageIntroductionFrame'
import { PreviewLoadingContent } from '@/pages/workspace/previews/PreviewFallback'
import { Alert } from './ui/alert'
import { Button } from './ui/button'
import { Card, CardContent } from './ui/card'
import * as Dialog from './ui/dialog'
import {
  dialogCloseButtonClassName,
  dialogFooterClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from './ui/dialog-chrome'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './ui/tooltip'
import { Textarea } from './ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger } from './ui/select'
import { Popover, PopoverClose, PopoverPanel, PopoverTrigger } from './ui/popover'
import { matchReferences } from './package-note-check'
import { parseReferences } from './package-note-references'

type Props = {
  operationId: string
  command: TemplateCommand
  source: string
  assetPaths?: readonly string[]
  resources: { name: string; destination: string; detail: string; image?: boolean }[]
  frame: Omit<React.ComponentProps<typeof PackageIntroductionFrame>, 'content'>
  preview: boolean
  renderPreview: (content: string) => React.JSX.Element
  editing: boolean
  disabled: boolean
  onPreview: (value: boolean) => void
  onAdopt: (html: string) => void
  onClose: () => void
  onStart: () => void
}
type Failure = Extract<TemplateResult, { kind: 'error' }>['reason'] | 'links'
type Round = { source: string; instruction: string }

function TemplatePreview({
  item,
  command
}: {
  item: IntroductionTemplate
  command: TemplateCommand
}): React.JSX.Element {
  const { t } = useTranslation()
  const [html, setHtml] = useState<string | null>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let closed = false
    void command({ action: 'preview', template: item.id, version: item.version })
      .then((result) => {
        if (!closed) setHtml(result.kind === 'preview' ? result.html : null)
      })
      .catch(() => {
        if (!closed) setHtml(null)
      })
    return () => {
      closed = true
    }
  }, [command, item, attempt])
  if (html === undefined) return <PreviewLoadingContent />
  if (!html)
    return (
      <Alert
        level="warning"
        variant="inline"
        description={t("HTML couldn't be read for preview")}
        actions={{
          primary: {
            label: t('Retry'),
            onClick: () => {
              setHtml(undefined)
              setAttempt(attempt + 1)
            }
          }
        }}
      />
    )
  return <PackageIntroductionFrame content={html} attachmentsKey={0} onOpenLink={() => undefined} />
}

function TemplateCard({
  item,
  command,
  cover,
  loadCover,
  disabled,
  onUse
}: {
  item: IntroductionTemplate
  command: TemplateCommand
  cover?: string
  loadCover: (item: IntroductionTemplate) => void
  disabled: boolean
  onUse: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const ref = useRef<HTMLDivElement>(null)
  const label = useId()
  useEffect(() => {
    if (!item.bytes || !ref.current) return
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return
      observer.disconnect()
      loadCover(item)
    })
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [loadCover, item])

  const title = item.bytes ? item.title : t('Research overview')
  const description = item.bytes
    ? item.description
    : t('Present the research question, key findings and supporting materials.')
  return (
    <Card
      ref={ref}
      size="sm"
      className="group/template min-w-0 pt-0 ring-border hover:ring-primary/60 hover:shadow-sm focus-within:ring-primary motion-safe:transition-shadow"
    >
      <div className="grid aspect-video w-full place-items-center overflow-hidden bg-primary/5 text-primary">
        {cover ? (
          <img
            src={cover}
            alt=""
            className="size-full object-cover motion-safe:transition-transform motion-safe:duration-300 motion-safe:group-hover/template:scale-105 motion-safe:group-focus-within/template:scale-105"
          />
        ) : (
          <LayoutTemplate className="size-8" aria-hidden="true" />
        )}
      </div>
      <CardContent className="flex flex-1 flex-col gap-1.5">
        <div id={label} className="flex flex-wrap items-baseline gap-x-2">
          <strong className="min-w-0 break-words font-semibold">{title}</strong>
          <span className="text-xs text-muted-foreground">v{item.version}</span>
        </div>
        <p className="line-clamp-2 text-xs break-words text-muted-foreground">{description}</p>
        <div className="mt-auto grid grid-cols-2 gap-2 pt-1 [&_button]:h-auto [&_button]:min-h-7 [&_button]:whitespace-normal [&_button]:[overflow-wrap:anywhere]">
          <Dialog.Root>
            <Dialog.Trigger asChild>
              <Button type="button" size="sm" variant="outline" aria-describedby={label}>
                {t('Preview')}
              </Button>
            </Dialog.Trigger>
            <Dialog.Portal>
              <Dialog.Overlay className={dialogOverlayClassName} />
              <Dialog.Content
                className={dialogPanelClassName(
                  'flex h-[min(880px,calc(100svh-2rem))] w-[min(1180px,calc(100vw-2rem))] flex-col overflow-hidden p-0'
                )}
              >
                <div className={dialogHeaderClassName}>
                  <Dialog.Title className={dialogTitleClassName}>
                    {title}{' '}
                    <span className="text-sm font-normal text-muted-foreground">
                      v{item.version}
                    </span>
                  </Dialog.Title>
                  <Dialog.Close asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className={dialogCloseButtonClassName}
                      aria-label={t('Close')}
                    >
                      <X aria-hidden="true" />
                    </Button>
                  </Dialog.Close>
                </div>
                <div className="min-h-0 flex-1 overflow-hidden">
                  <TemplatePreview item={item} command={command} />
                </div>
                <div className={dialogFooterClassName}>
                  <Dialog.Description className="min-w-0 flex-1 text-sm break-words text-muted-foreground line-clamp-2">
                    {description}
                  </Dialog.Description>
                  <Button type="button" disabled={disabled} onClick={onUse}>
                    {t('Use')}
                  </Button>
                </div>
              </Dialog.Content>
            </Dialog.Portal>
          </Dialog.Root>
          <Button
            type="button"
            size="sm"
            aria-describedby={label}
            disabled={disabled}
            onClick={onUse}
          >
            {t('Use')}
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}

function PromptPopover({
  value,
  disabled,
  onOpen,
  onChange,
  onCancel,
  onSubmit
}: {
  value: string
  disabled: boolean
  onOpen: () => void
  onChange: (value: string) => void
  onCancel: () => void
  onSubmit: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <Popover
      onOpenChange={(next) => {
        if (next) onOpen()
        else onCancel()
      }}
    >
      <PopoverTrigger asChild>
        <Button type="button" size="sm" variant="outline" disabled={disabled}>
          <PencilLine className="size-3.5" aria-hidden="true" />
          {t('Adjust prompt')}
        </Button>
      </PopoverTrigger>
      <PopoverPanel
        aria-label={t('Adjust prompt')}
        side="top"
        align="end"
        className="w-[min(360px,calc(100vw-2rem))]"
        bodyClassName="space-y-2"
        footer={
          <>
            <PopoverClose asChild>
              <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
                {t('Cancel')}
              </Button>
            </PopoverClose>
            <PopoverClose asChild>
              <Button
                type="button"
                size="sm"
                disabled={!value.trim() || disabled}
                onClick={onSubmit}
              >
                {t('Regenerate')}
              </Button>
            </PopoverClose>
          </>
        }
      >
        <Textarea
          autoFocus
          className="min-h-20 max-h-36 resize-none text-sm"
          rows={3}
          disabled={disabled}
          maxLength={4096}
          aria-label={t('Describe changes')}
          placeholder={t('Describe changes')}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      </PopoverPanel>
    </Popover>
  )
}

export function IntroductionDesigner({
  operationId,
  command,
  source,
  resources,
  assetPaths,
  frame,
  preview,
  renderPreview,
  editing,
  disabled,
  onPreview,
  onAdopt,
  onClose,
  onStart
}: Props): React.JSX.Element {
  const { t } = useTranslation()
  const [catalog, setCatalog] = useState<IntroductionTemplate[]>()
  const [covers, setCovers] = useState(() => new Map<IntroductionTemplate, string>())
  const loadCover = useCallback(
    (item: IntroductionTemplate) => {
      void command({ action: 'cover', template: item.id, version: item.version })
        .then((result) => {
          if (result.kind === 'cover')
            setCovers((previous) => new Map(previous).set(item, result.dataUrl))
        })
        .catch(() => undefined)
    },
    [command]
  )
  const [reload, setReload] = useState(0)
  const [template, setTemplate] = useState<IntroductionTemplate>()
  const selectedCover = template && covers.get(template)
  const [versions, setVersions] = useState<{ html: string; instruction: string }[]>([])
  const [index, setIndex] = useState(0)
  const [prompt, setPrompt] = useState<{ index: number; value: string }>()
  const [repairAttempt, setRepairAttempt] = useState<number>()
  const [failure, setFailure] = useState<{ reason: Failure; details?: string }>()
  const [candidate, setCandidate] = useState<string>()
  const [largePreviewOpen, setLargePreviewOpen] = useState(false)
  const current = useRef<string | undefined>(undefined)
  const last = useRef<Round>({ source, instruction: '' })
  const busy = repairAttempt !== undefined
  const progress = candidate
    ? t('Preview')
    : repairAttempt
      ? t('Repairing links ({{attempt}}/2)…', { attempt: repairAttempt })
      : t('Generating…')
  const pending = busy || !!failure
  const latest = index === versions.length
  const content = (versions[index] ?? versions.at(-1))?.html ?? source
  const failed = latest && failure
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
    setRepairAttempt(undefined)
    setFailure({ reason, details })
    onPreview(true)
  }
  function prepared(ok: boolean): void {
    if (!candidate || !current.current) return
    if (!ok) {
      fail('invalid')
      return
    }
    current.current = undefined
    setVersions([...versions, { html: candidate, instruction: last.current.instruction }])
    setCandidate(undefined)
    setRepairAttempt(undefined)
    onPreview(true)
  }

  async function generate(item: IntroductionTemplate, round: Round): Promise<void> {
    if (current.current || disabled) return
    last.current = round
    setPrompt(undefined)
    setLargePreviewOpen(false)
    onStart()
    setTemplate(item)
    setIndex(versions.length)
    setFailure(undefined)
    let html = round.source
    let instruction = round.instruction
    for (let attempt = 0; attempt <= 2; attempt++) {
      setRepairAttempt(attempt)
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
          resources.map(({ detail, image }) => ({ detail, image: !!image })),
          assetPaths
        )
        if (!issues.length) {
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
    setRepairAttempt(undefined)
    setPrompt(undefined)
    onAdopt(content)
  }
  const close = (
    <Button type="button" size="icon" variant="ghost" aria-label={t('Close')} onClick={onClose}>
      <X className="size-4" />
    </Button>
  )
  const adjust = !busy && (
    <PromptPopover
      value={prompt?.value ?? ''}
      disabled={disabled}
      onOpen={() =>
        setPrompt({ index, value: versions[index]?.instruction ?? last.current.instruction })
      }
      onChange={(value) => setPrompt({ index, value })}
      onCancel={() => setPrompt(undefined)}
      onSubmit={() => {
        if (!template || !prompt?.value.trim()) return
        const instruction = prompt.value.trim()
        setPrompt(undefined)
        void generate(template, {
          source: editing ? source : failed ? last.current.source : content,
          instruction
        })
      }}
    />
  )
  if (!template)
    return (
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto rounded-lg bg-muted/30 p-3">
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
          <div className="grid grid-cols-2 gap-3">
            {catalog.map((item) => (
              <TemplateCard
                key={item.id}
                item={item}
                command={command}
                cover={covers.get(item)}
                loadCover={loadCover}
                disabled={disabled}
                onUse={() => void generate(item, { source, instruction: '' })}
              />
            ))}
          </div>
        )}
      </div>
    )
  if (editing)
    return (
      <div className="order-last mt-1 flex shrink-0 items-center justify-end gap-2">
        {adjust}
        {close}
      </div>
    )

  function regenerate(): void {
    if (!template) return
    void generate(template, last.current)
  }

  const actions = (largePreview: boolean): React.JSX.Element => (
    <div className="flex flex-wrap justify-end gap-2">
      {!largePreview && !failed && (
        <Dialog.Trigger asChild>
          <Button type="button" size="sm" variant="outline">
            {t('Preview')}
          </Button>
        </Dialog.Trigger>
      )}
      {adjust}
      {failed ? (
        <Button type="button" size="sm" disabled={disabled} onClick={regenerate}>
          {t('Regenerate')}
        </Button>
      ) : (
        <Button type="button" size="sm" disabled={disabled} onClick={adopt}>
          {t('Use this version')}
        </Button>
      )}
    </div>
  )

  return (
    <Dialog.Root open={largePreviewOpen} onOpenChange={setLargePreviewOpen}>
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        <div className="relative flex min-h-0 flex-1 flex-col gap-2 overflow-auto rounded-lg bg-muted/30 p-3">
          <div className="flex items-center gap-2">
            <Sparkles className="mt-0.5 size-4 shrink-0 self-start text-primary" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1">
                <h3 className="text-sm font-semibold">
                  {t('Generate a Session package introduction page')}
                </h3>
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-5 shrink-0 text-muted-foreground"
                        aria-label={t('How generation works')}
                      >
                        <CircleHelp className="size-3.5" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {t(
                        'Generation uses the model and reasoning settings of the main agent in this Session.'
                      )}
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              </div>
              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                {template.bytes ? template.title : t('Research overview')}
              </p>
            </div>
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
          <div className="flex min-h-36 flex-1 flex-col gap-3 overflow-auto">
            {failed && (
              <Alert
                level="error"
                role="alert"
                title={t('Generation failed')}
                description={messages[failed.reason]}
                diagnostics={
                  failed.details
                    ? { mode: 'disclosure', label: t('Technical details'), text: failed.details }
                    : undefined
                }
                shadow={false}
              />
            )}
            {latest && pending ? (
              <div
                aria-hidden="true"
                className="grid min-h-16 flex-1 place-items-center [container-type:size]"
              >
                <div className="relative overflow-hidden rounded-lg">
                  {selectedCover ? (
                    <img src={selectedCover} alt="" className="max-h-[100cqh] max-w-[100cqw]" />
                  ) : (
                    <div className="grid h-[100cqh] w-[100cqw] place-items-center bg-primary/5">
                      <LayoutTemplate className="size-12 text-primary/60" />
                    </div>
                  )}
                  {busy && (
                    <div className="absolute inset-y-0 left-0 hidden w-1/3 motion-safe:block motion-safe:animate-[install-progress-indeterminate_2.6s_ease-in-out_infinite]">
                      <div className="absolute inset-y-0 inset-x-[15%] -skew-x-12 bg-linear-to-r from-transparent via-white/55 to-transparent" />
                    </div>
                  )}
                </div>
              </div>
            ) : preview ? (
              <div className="min-h-16 flex-1 overflow-auto rounded-lg bg-muted/30 p-2">
                {renderPreview(content)}
              </div>
            ) : (
              <div className="min-h-16 flex-1 overflow-auto rounded-lg bg-muted/30">
                <pre className="whitespace-pre-wrap break-all p-2 font-mono text-xs">
                  {content || 'introduction.html'}
                </pre>
              </div>
            )}
            {latest && busy && (
              <div className="space-y-2 px-1 py-1.5">
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs">
                  <span role="status" className="font-medium text-primary">
                    {progress}
                  </span>
                  {!candidate && (
                    <span className="text-muted-foreground">{t('Estimated wait: 1–5 min')}</span>
                  )}
                </div>
                <div
                  role="progressbar"
                  aria-label={progress}
                  className="h-2 overflow-hidden rounded-full bg-primary/10"
                >
                  <div className="h-full w-1/3 rounded-full bg-linear-to-r from-primary/30 via-primary to-primary/60 motion-safe:animate-[install-progress-indeterminate_1.8s_ease-in-out_infinite] motion-reduce:mx-auto" />
                </div>
              </div>
            )}
            {!busy && actions(false)}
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
        </div>
      </div>
      <Dialog.Portal>
        <Dialog.Overlay className={dialogOverlayClassName} />
        <Dialog.Content
          className={dialogPanelClassName(
            'flex h-[min(900px,calc(100svh-2rem))] w-[min(1280px,calc(100vw-2rem))] flex-col overflow-hidden p-0'
          )}
        >
          <div className={dialogHeaderClassName}>
            <Dialog.Title className={dialogTitleClassName}>
              {t('Preview')} {' · '}
              <span className="text-sm font-normal text-muted-foreground">{template.title}</span>
            </Dialog.Title>
            <Dialog.Close asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className={dialogCloseButtonClassName}
                aria-label={t('Close')}
              >
                <X aria-hidden="true" />
              </Button>
            </Dialog.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-auto bg-muted/30 p-3">
            {renderPreview(content)}
          </div>
          <div className={dialogFooterClassName}>{actions(true)}</div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
