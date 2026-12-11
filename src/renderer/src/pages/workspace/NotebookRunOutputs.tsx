import type { NotebookCellDisclosure } from './notebook-run-height'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useSettingsStore } from '@/stores/settings-store'
import { Notice } from '@/components/notice'
import type { NotebookOutput, NotebookRunRecord } from '../../../../shared/notebook'
import { resolveNotebookRunFigures } from './notebook-run-figures'
import { NotebookFolderAccessNotice } from './NotebookFolderAccessNotice'

// Shared cell-output area for Notebook, Session dialog, and conversation tool rows. Text and figures
// are intentionally separate: text owns its collapse control, while every figure stays visible in an
// individual frame. Older runs without outputs[] fall back to flattened text streams. ANSI SGR codes
// render as styled spans (terminal-like) rather than raw escape characters.

export const notebookOutputTextClassName =
  'max-h-64 overflow-y-auto whitespace-pre-wrap rounded bg-bg-200 p-2 font-mono text-xs'
const figureImageClassName =
  'block h-auto max-h-[16rem] w-auto max-w-full rounded-lg border border-border-200 object-contain'

// Drops a single trailing newline so streamed text doesn't render an extra blank line.
const trimTrailingNewline = (text: string): string => text.replace(/\n$/u, '')

// Stringifies a json output payload without throwing on circular/non-serializable values.
const safeJson = (data: unknown): string => {
  try {
    return JSON.stringify(data, null, 2)
  } catch {
    return String(data)
  }
}

// --- ANSI SGR -> inline style (dependency-free; XSS-safe: parsed to text tokens, never innerHTML) ---

type AnsiStyle = {
  color?: string
  backgroundColor?: string
  fontWeight?: 'bold'
  fontStyle?: 'italic'
  textDecoration?: 'underline'
  opacity?: number
}

// Standard + bright 16-color foreground palette, resolved against the local Notebook presentation scheme.
const ANSI_FG: Record<number, string> = {
  30: 'var(--notebook-ansi-30)',
  31: 'var(--notebook-ansi-31)',
  32: 'var(--notebook-ansi-32)',
  33: 'var(--notebook-ansi-33)',
  34: 'var(--notebook-ansi-34)',
  35: 'var(--notebook-ansi-35)',
  36: 'var(--notebook-ansi-36)',
  37: 'var(--notebook-ansi-37)',
  90: 'var(--notebook-ansi-90)',
  91: 'var(--notebook-ansi-91)',
  92: 'var(--notebook-ansi-92)',
  93: 'var(--notebook-ansi-93)',
  94: 'var(--notebook-ansi-94)',
  95: 'var(--notebook-ansi-95)',
  96: 'var(--notebook-ansi-96)',
  97: 'var(--notebook-ansi-97)'
}
const ANSI_BG: Record<number, string> = {
  40: 'var(--notebook-ansi-bg-40)',
  41: 'var(--notebook-ansi-bg-41)',
  42: 'var(--notebook-ansi-bg-42)',
  43: 'var(--notebook-ansi-bg-43)',
  44: 'var(--notebook-ansi-bg-44)',
  45: 'var(--notebook-ansi-bg-45)',
  46: 'var(--notebook-ansi-bg-46)',
  47: 'var(--notebook-ansi-bg-47)',
  100: 'var(--notebook-ansi-bg-100)',
  101: 'var(--notebook-ansi-bg-101)',
  102: 'var(--notebook-ansi-bg-102)',
  103: 'var(--notebook-ansi-bg-103)',
  104: 'var(--notebook-ansi-bg-104)',
  105: 'var(--notebook-ansi-bg-105)',
  106: 'var(--notebook-ansi-bg-106)',
  107: 'var(--notebook-ansi-bg-107)'
}

// Applies one SGR sequence's codes to the running style. Reset (0/empty) clears everything.
const applySgr = (style: AnsiStyle, codes: number[]): AnsiStyle => {
  let next: AnsiStyle = { ...style }
  for (const code of codes) {
    if (code === 0) next = {}
    else if (code === 1) next.fontWeight = 'bold'
    // Faint output still needs text contrast; do not fade the entire ANSI span to 70%.
    else if (code === 2) next.opacity = 0.9
    else if (code === 3) next.fontStyle = 'italic'
    else if (code === 4) next.textDecoration = 'underline'
    else if (code === 22) {
      delete next.fontWeight
      delete next.opacity
    } else if (code === 23) delete next.fontStyle
    else if (code === 24) delete next.textDecoration
    else if (code === 39) delete next.color
    else if (code === 49) delete next.backgroundColor
    else if (ANSI_FG[code]) next.color = ANSI_FG[code]
    else if (ANSI_BG[code]) next.backgroundColor = ANSI_BG[code]
  }
  return next
}

// eslint-disable-next-line no-control-regex -- ANSI SGR escapes are literal control chars by definition
const ANSI_SGR = /\[([0-9;]*)m/g

const hasStyle = (style: AnsiStyle): boolean => Object.keys(style).length > 0

// Renders text that may contain ANSI SGR color codes as React nodes (styled spans), stripping the
// escape sequences themselves. Returns the plain string untouched when there are no escapes.
const renderAnsi = (text: string): React.ReactNode => {
  if (!text.includes('[')) return text

  const nodes: React.ReactNode[] = []
  let style: AnsiStyle = {}
  let cursor = 0
  let key = 0
  let match: RegExpExecArray | null
  ANSI_SGR.lastIndex = 0

  const push = (chunk: string): void => {
    if (!chunk) return
    nodes.push(
      hasStyle(style) ? (
        <span key={key++} style={style}>
          {chunk}
        </span>
      ) : (
        chunk
      )
    )
  }

  while ((match = ANSI_SGR.exec(text)) !== null) {
    push(text.slice(cursor, match.index))
    const codes = match[1] === '' ? [0] : match[1].split(';').map((value) => Number(value))
    style = applySgr(style, codes)
    cursor = match.index + match[0].length
  }
  push(text.slice(cursor))

  return nodes
}

// --- output rendering ---

const OutputTextBlock = ({
  text,
  tone = 'text-text-200',
  testId
}: {
  text: string
  tone?: string
  testId?: string
}): React.JSX.Element => {
  const large = text.length >= 64 * 1024
  // Freeze the container during a divider drag. Changing the pre's own width invalidates
  // its line layout at pointer-down even when the measured width is identical.
  return (
    <div className={large ? 'notebook-large-text-output' : undefined}>
      <pre
        data-testid={testId}
        className={`${notebookOutputTextClassName} ${tone} ${large ? '[content-visibility:auto] [contain-intrinsic-block-size:auto_16rem]' : ''}`}
      >
        {renderAnsi(text)}
      </pre>
    </div>
  )
}

// Renders only the textual part of a display bundle. Figure mimes have a separate, always-visible
// surface below the independently collapsible text output.
const NotebookDisplayTextOutput = ({
  data
}: {
  data: Record<string, string>
}): React.JSX.Element | null => {
  const textEntries = Object.entries(data).filter(([mime]) => !mime.startsWith('image/'))

  if (textEntries.length === 0) return null

  return (
    <>
      {textEntries.map(([mime, payload]) => (
        <OutputTextBlock key={mime} text={payload} testId="notebook-output-text" />
      ))}
    </>
  )
}

// Renders one structured output entry, or null when it carries no visible content.
const renderTextOutput = (
  output: NotebookOutput,
  index: number,
  errorClassName: string
): React.JSX.Element | null => {
  switch (output.type) {
    case 'stream': {
      const text = trimTrailingNewline(output.text)

      if (text.trim().length === 0) return null

      return (
        <OutputTextBlock
          key={index}
          text={text}
          tone={output.name === 'stderr' ? errorClassName : undefined}
        />
      )
    }
    case 'text': {
      const text = trimTrailingNewline(output.text)

      if (text.trim().length === 0) return null

      return <OutputTextBlock key={index} text={text} />
    }
    case 'json': {
      const text = safeJson(output.data)
      return <OutputTextBlock key={index} text={text} />
    }
    case 'error': {
      // The traceback already begins with the error type/message, so render it alone; only fall back
      // to name/message when there is no traceback. Prevents a doubled "Traceback …" header (the
      // mapper sets message to the traceback's first line).
      const traceback = output.traceback?.trim() ?? ''
      const body =
        traceback.length > 0
          ? output.traceback
          : [output.name, output.message].filter(Boolean).join(': ')

      if (body.trim().length === 0) return null

      return <OutputTextBlock key={index} text={body} tone={errorClassName} />
    }
    case 'display':
      return <NotebookDisplayTextOutput key={index} data={output.data} />
    default:
      return null
  }
}

// Legacy fallback for runs persisted before outputs[] existed: split stdout and diagnostics.
const LegacyTextOutput = ({ run }: { run: NotebookRunRecord }): React.JSX.Element | null => {
  const stdout = run.text.stdout
  const stderr = [run.text.stderr, run.text.traceback]
    .filter((value) => value.trim().length > 0)
    .join('\n')

  if (stdout.trim().length === 0 && stderr.trim().length === 0) return null

  return (
    <>
      {stdout.trim().length > 0 ? <OutputTextBlock text={stdout} /> : null}
      {stderr.trim().length > 0 ? (
        <OutputTextBlock
          text={stderr}
          tone={run.status === 'failed' ? 'text-danger-000' : undefined}
        />
      ) : null}
    </>
  )
}

const NotebookRunTextOutputs = ({
  run,
  disclosure
}: {
  run: NotebookRunRecord
  disclosure?: NotebookCellDisclosure
}): React.JSX.Element | null => {
  let rendered: React.JSX.Element[]
  const errorClassName = run.status === 'failed' ? 'text-danger-000' : 'text-text-200'

  if (run.outputs.length > 0) {
    rendered = run.outputs
      .map((output, index) => renderTextOutput(output, index, errorClassName))
      .filter((node): node is React.JSX.Element => node !== null)
  } else {
    const legacy = <LegacyTextOutput run={run} />
    const hasLegacyText = [run.text.stdout, run.text.stderr, run.text.traceback].some(
      (value) => value.trim().length > 0
    )
    rendered = hasLegacyText ? [legacy] : []
  }

  if (rendered.length === 0) return null

  return <NotebookTextOutput disclosure={disclosure}>{rendered}</NotebookTextOutput>
}

export const NotebookTextOutput = ({
  children,
  disclosure
}: {
  children: ReactNode
  disclosure?: NotebookCellDisclosure
}): React.JSX.Element => {
  const { t } = useTranslation()
  return (
    <details
      open={disclosure?.get('output') ?? true}
      onToggle={(event) => {
        disclosure?.set('output', event.currentTarget.open)
      }}
      className="group mt-2"
      data-testid="notebook-text-output"
    >
      <summary className="flex cursor-pointer list-none items-center gap-1.5 py-1 text-xs text-text-300">
        <span aria-hidden="true" className="transition-transform group-open:rotate-90">
          ▸
        </span>
        <span className="group-open:hidden">{t('Show output')}</span>
        <span className="hidden group-open:inline">{t('Hide output')}</span>
      </summary>
      <div className="space-y-1 pt-1">{children}</div>
    </details>
  )
}

const NotebookRunFigureOutputs = ({
  run,
  align = 'center'
}: {
  run: NotebookRunRecord
  align?: 'start' | 'center'
}): React.JSX.Element | null => {
  const figures = resolveNotebookRunFigures(run)

  if (figures.length === 0) return null

  return (
    <div className="mt-2 space-y-2" data-testid="notebook-figure-outputs">
      {figures.map((figure) => (
        <div key={figure.key} data-testid="notebook-figure-output" className="w-full">
          <div
            className={`flex min-h-24 w-full items-center ${align === 'start' ? 'justify-start' : 'justify-center'}`}
          >
            <img
              data-testid="notebook-output-image"
              src={`data:${figure.mimeType};base64,${figure.payload}`}
              alt={figure.name}
              className={figureImageClassName}
              loading="lazy"
              decoding="async"
              draggable={false}
            />
          </div>
        </div>
      ))}
    </div>
  )
}

// A Windows protection preflight can fail before the R process receives any code. Keep this
// classification local to the renderer so historical runs gain a useful recovery path without
// changing the durable run schema or exposing the English sandbox error as the primary guidance.
const requiresNotebookNetworkRecovery = (run: NotebookRunRecord): boolean => {
  if (run.kernelKind !== 'r' || run.status !== 'failed' || run.kernelDispatched !== false) {
    return false
  }

  const diagnostics = [
    run.text.stderr,
    run.text.traceback,
    ...run.outputs.flatMap((output) =>
      output.type === 'error' ? [output.message ?? '', output.traceback ?? ''] : []
    )
  ].join('\n')

  return /(?:enable protected mode before (?:authorizing|verifying) r access\.|windows protected mode is not ready for r:|windows protection ownership is inconsistent\.|notebook appcontainer (?:profile|loopback|resources|gateway)|windows sandbox gateway port)/iu.test(
    diagnostics
  )
}

const NotebookNetworkRecoveryNotice = (): React.JSX.Element => {
  const { t } = useTranslation()
  const openSettingsToPanel = useSettingsStore((state) => state.openSettingsToPanel)

  return (
    <Notice
      role="alert"
      level="warning"
      data-testid="notebook-network-recovery-notice"
      className="mt-3 border-status-warning-foreground/30 bg-status-warning-surface/20 dark:border-status-warning-dark-foreground/30 dark:bg-status-warning-dark-surface/20"
      title={t('Notebook execution was blocked')}
      description={t(
        'This R cell was not run because Notebook network protection is not ready. Open Network settings to finish setup, then run the cell again.'
      )}
      primaryButton={{
        label: t('Network settings'),
        onClick: () => openSettingsToPanel('network')
      }}
    />
  )
}

// Composes the two independent output surfaces used by the notebook panel and session dialog.
const NotebookRunOutputs = ({
  run,
  disclosure,
  allowFolderAccess = false
}: {
  run: NotebookRunRecord
  allowFolderAccess?: boolean
  disclosure?: NotebookCellDisclosure
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const networkRecovery = requiresNotebookNetworkRecovery(run)
  const hasText =
    run.outputs.some((output) => {
      if (output.type === 'stream' || output.type === 'text') return output.text.trim().length > 0
      if (output.type === 'json' || output.type === 'error') return true
      return Object.keys(output.data).some((mime) => !mime.startsWith('image/'))
    }) ||
    (run.outputs.length === 0 &&
      [run.text.stdout, run.text.stderr, run.text.traceback].some(
        (value) => value.trim().length > 0
      ))
  const hasFigures = resolveNotebookRunFigures(run).length > 0

  const active = run.status === 'queued' || run.status === 'running'
  const notice =
    active && run.cancellationRequestedAt !== undefined
      ? t('Cancellation requested. Waiting for the executor to confirm the outcome.')
      : run.status === 'queued'
        ? t('Request accepted and queued. Code has not started.')
        : run.status === 'running'
          ? t('Execution is in progress. Background execution still depends on this app process.')
          : run.kernelDispatched === false && !networkRecovery
            ? t('Code was not dispatched to the kernel.')
            : run.interruptionReason === 'app-terminated'
              ? t(
                  'The app stopped before a final outcome was saved. Execution may have had effects; check before retrying.'
                )
              : run.status === 'completed' &&
                  run.environmentCapture?.state === 'unavailable' &&
                  run.environmentCapture.reason !== 'environment-not-supported'
                ? t(
                    'Code completed, but environment evidence could not be saved. This does not mean the code failed.'
                  )
                : undefined

  if (!hasText && !hasFigures && !run.truncated && !notice && !networkRecovery) return null

  return (
    <div data-testid="notebook-run-outputs">
      {allowFolderAccess ? <NotebookFolderAccessNotice run={run} /> : null}
      {networkRecovery ? <NotebookNetworkRecoveryNotice /> : null}
      {notice ? (
        <p className="mt-2 text-xs text-text-300" data-testid="notebook-run-outcome">
          {notice}
        </p>
      ) : null}
      <NotebookRunTextOutputs run={run} disclosure={disclosure} />
      <NotebookRunFigureOutputs run={run} />
      {run.truncated ? (
        <p className="mt-2 text-xs text-text-300" data-testid="notebook-output-truncated">
          {t('Output was truncated to keep this Notebook responsive.')}
        </p>
      ) : null}
    </div>
  )
}

export { NotebookRunFigureOutputs, NotebookRunOutputs, NotebookRunTextOutputs }
