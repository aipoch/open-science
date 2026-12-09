import { scheduleToolPresentation } from './schedules/schedule-tool-presentation'
import {
  findImageToolSourceName,
  imageToolOperation,
  readImageToolSource,
  type ImageSourceSession
} from './image-tool-presentation'
import { WorkspaceImageToolCard } from './WorkspaceImageToolCard'
import { formatNetworkHostname } from '../../../../shared/notebook-network-settings'
import {
  SplitButton,
  SplitButtonContent,
  SplitButtonGroup,
  SplitButtonPrimary,
  SplitButtonTrigger
} from '@/components/ui/split-button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { ScopeDropdown, type PermissionScope } from './PermissionScopeButton'
/* Hallmark · pre-emit critique: P5 H5 E5 S5 R5 V4 */

import type { TFunction } from 'i18next'
import { Check, ChevronDown, ChevronRight, Info, Search, TriangleAlert } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { dialogTitleClassName } from '@/components/ui/dialog-chrome'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import type { AcpPermissionRequest } from '../../../../shared/acp-permission-contract'
import type { GrantedLocalRootAccess } from '../../../../shared/local-fs'
import type { NotebookSessionRequest } from '../../../../shared/notebook'
import { isEnvEnabled } from '../../../../shared/notebook-runtime'
import { resolveProjectId } from '../../../../shared/project-scope'
import {
  buildLiteratureLibraryToolSummary,
  buildLiteratureToolSummary
} from './literature-tool-presentation'
import { resolveNotebookLanguage, resolveNotebookRunToolName } from './notebook-tool-names'
import {
  buildNotebookToolSummary,
  notebookInput,
  readNotebookCodeReview,
  type NotebookCodeReview,
  type ToolSummary
} from './notebook-tool-presentation'
import {
  describePermissionRequest,
  getLiteratureLibraryRequestAction,
  getNotebookFolderAccessApproval,
  getNotebookNetworkApproval,
  isArtifactWriteRequest,
  isLiteratureReadRequest,
  isMcpPermissionRequest,
  isNotebookFolderAccessRequest,
  isNotebookNetworkApprovalRequest,
  isSpecialistDeleteRequest,
  isSpecialistSwitchRequest,
  type NotebookRuntime,
  type PermissionPresentation
} from './permission-request-presentation'
import {
  PermissionScopeConfirmationDialog,
  type BroadPermissionScope,
  type PermissionScopeConfirmation
} from './PermissionScopeConfirmationDialog'
import { SpecialistDeleteDetail } from './SpecialistDeleteDetail'
import { SpecialistSwitchDetail } from './SpecialistSwitchDetail'
import { useSkillDocument } from './use-skill-document'
import { getSkillLoadPermissionSkillName } from './workspace-skill-load'
import { WorkspaceLiteratureToolCard } from './WorkspaceLiteratureToolCard'
import { SkillDocumentSheet } from './WorkspaceSkillLoadRow'
import { WorkspaceToolCodeBlock } from './WorkspaceToolCodeBlock'
import { WorkspaceToolSummaryCard } from './WorkspaceToolSummaryCard'
import { searchInputSchema } from '../../../../shared/web-tools'
import { WebSearchPermissionCard } from './WebSearchPermissionCard'

type PermissionApprovalControlsProps = {
  requests: AcpPermissionRequest[]
  onRespond: (requestId: string, optionId?: string) => void | Promise<void>
  disabled?: boolean
  embedded?: boolean
  // Session locator for the notebook env badge; optional so the controls render standalone
  // (isolation tests, sessions without notebook context).
  notebookLookup?: NotebookSessionRequest
  imageSourceSession?: ImageSourceSession
}

type PermissionApprovalCardProps = Omit<PermissionApprovalControlsProps, 'requests'> & {
  request: AcpPermissionRequest
  onSubmitted(requestId: string): void
}

type PermissionOption = AcpPermissionRequest['options'][number]
type PendingScopeConfirmation = PermissionScopeConfirmation & {
  requestId: string
  optionId: string
}

const PERMISSION_SCOPES: PermissionScope[] = ['once', 'session', 'project', 'global']

// The ACP option kind that backs each scope. A scope is only offered when the request
// actually carries that exact kind — we never substitute one for the other, since that
// would grant a wider (or narrower) permission than the label promises.
const SCOPE_KIND: Partial<Record<PermissionScope, string>> = {
  once: 'allow_once',
  session: 'allow_always'
}

const getOptionScope = (option: PermissionOption): PermissionScope | undefined => {
  if (option.scope && PERMISSION_SCOPES.includes(option.scope)) return option.scope
  if (option.scope !== undefined) return undefined

  const kind = option.kind.toLowerCase()
  if (kind === SCOPE_KIND.once) return 'once'
  if (kind === SCOPE_KIND.session) return 'session'
  return undefined
}

// The subset of scopes the request can actually satisfy, derived from its exact option kinds.
const getAvailableScopes = (options: PermissionOption[]): Set<PermissionScope> => {
  const scopes = new Set<PermissionScope>()
  for (const option of options) {
    const scope = getOptionScope(option)
    if (scope) scopes.add(scope)
  }
  return scopes
}

// Returns the optionId for Allow at the chosen scope — matched by exact kind only, no fallback.
const getAllowOptionId = (
  options: PermissionOption[],
  scope: PermissionScope
): string | undefined => options.find((option) => getOptionScope(option) === scope)?.optionId

// Returns the optionId to use for Deny, or undefined to cancel. Prefer the one-time reject so a
// single Deny never silently applies a permanent `reject_always` just because the provider listed
// it first; fall back to any reject kind only when reject_once is absent.
const getDenyOptionId = (options: PermissionOption[]): string | undefined =>
  options.find((o) => o.kind.toLowerCase() === 'reject_once')?.optionId ??
  options.find((o) => o.kind.toLowerCase().startsWith('reject_'))?.optionId

// The optionIds the Allow split-button can reach across both scopes (allow_once + allow_always).
// The scope toggle chooses between them, so both count as reachable for the extra-options diff.
const allowOptionIds = (options: PermissionOption[]): string[] =>
  PERMISSION_SCOPES.map((scope) => getAllowOptionId(options, scope)).filter(
    (id): id is string => id !== undefined
  )

// Options the primary Allow/Deny controls can't reach, rendered as their own labeled buttons so a
// protocol-offered choice is never silently dropped (which would leave Allow disabled and Deny
// sending cancel). Reachable = both Allow scopes + the single reject the Deny control sends. So an
// extra is a non-canonical kind, a SECOND same-scope allow option (e.g. two allow_always with
// different provider scopes), or an unrepresented reject option (e.g. reject_always when Deny sent
// reject_once) — all kept selectable.
const getExtraOptions = (
  options: PermissionOption[],
  reachableAllowIds: string[],
  denyOptionId: string | undefined
): PermissionOption[] => {
  const reachable = new Set<string>(reachableAllowIds)
  if (denyOptionId) reachable.add(denyOptionId)
  return options.filter((option) => !reachable.has(option.optionId))
}

// Canonical, protocol-derived action word for a known option kind; undefined for unknown kinds.
// The kind is trusted protocol semantics; the provider-supplied name is NOT, so an untrusted
// allow_always named "Reject" must still read as an Allow action.
// `as const` keeps the values as literal catalog keys so the t() lookup below stays type-checked.
const CANONICAL_ACTION_LABEL_KEY = {
  allow_once: 'Allow once',
  allow_always: 'Allow always',
  reject_once: 'Reject once',
  reject_always: 'Reject always'
} as const

// Label for an extra-option button. For a known kind, use the canonical action word and append the
// provider name only to disambiguate (never as the action itself). For an unknown kind, the
// provider name is all we have, so show it verbatim.
const getExtraOptionLabel = (option: PermissionOption, t: TFunction): string => {
  const kind = option.kind.toLowerCase()
  if (!(kind in CANONICAL_ACTION_LABEL_KEY)) return option.name
  const canonicalKey = CANONICAL_ACTION_LABEL_KEY[kind as keyof typeof CANONICAL_ACTION_LABEL_KEY]
  const canonical = t(canonicalKey)
  const provider = option.name.trim()
  return provider && provider.toLowerCase() !== canonicalKey.toLowerCase()
    ? `${canonical} · ${provider}`
    : canonical
}

const getScopeConfirmationSubject = (
  presentation: PermissionPresentation,
  request: AcpPermissionRequest
): Omit<PermissionScopeConfirmation, 'scope'> => {
  const networkApproval = getNotebookNetworkApproval(request)
  if (networkApproval) {
    return {
      subject: `${networkApproval.protocol}://${formatNetworkHostname(networkApproval.hostname)}:${networkApproval.port ?? (networkApproval.protocol === 'http' ? 80 : 443)}`,
      codeExecution: false,
      settingsTarget: 'network'
    }
  }
  if (presentation.notebookRuntime) {
    return { subject: presentation.notebookRuntime, codeExecution: true }
  }

  switch (presentation.categoryLabel) {
    case 'Command execution':
      return {
        subject: request.commandPrefix?.length ? 'this command group' : 'this command',
        codeExecution: true
      }
    case 'File access':
      return { subject: 'this file read', codeExecution: false }
    case 'File change':
      return { subject: 'this file change', codeExecution: false }
    case 'Network access':
      return { subject: 'this network request', codeExecution: false }
    case 'Artifact save':
      return { subject: 'this artifact save', codeExecution: false }
    case 'External service':
      return {
        subject: request.mcpIdentity
          ? (presentation.actionDetail ?? 'this external service')
          : 'this external service',
        codeExecution: false
      }
    case 'Notebook control':
      return { subject: 'this notebook action', codeExecution: false }
    default:
      return { subject: 'this tool', codeExecution: false }
  }
}

type PermissionCode = { code: string; language?: string }

// Whether a tool is one of the notebook server's kernel-run tools whose input we can preview as
// code. Requiring the notebook server segment (not just the suffix) keeps a lookalike tool from
// another MCP server — e.g. a `notebook_execute` that takes a production target — on the generic
// JSON path so all its arguments stay reviewable. Shared with the transcript renderer.
// Resolves a request's notebook tool name from EITHER identity field. The broker can send a
// namespaced title (mcp.open-science-notebook.notebook_execute) alongside a bare leaf
// providerToolName (notebook_execute); only the namespaced field carries the server segment the
// identity check needs, so we return whichever field matches (or undefined for non-notebook tools).
const resolveNotebookToolName = (request: AcpPermissionRequest): string | undefined =>
  isMcpPermissionRequest(request) ? resolveNotebookRunToolName(request.mcpIdentity) : undefined

// Derives displayable code and language from the tool's raw input.
const extractPermissionCode = (request: AcpPermissionRequest): PermissionCode | undefined => {
  if (isNotebookNetworkApprovalRequest(request) || isNotebookFolderAccessRequest(request))
    return undefined
  const raw = request.rawInput
  const rawInput =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}

  const isExecute = request.toolKind === 'execute' || request.providerToolName === 'Bash'

  // Notebook / kernel execute: check code > command > script. Preserve the value verbatim —
  // this is the exact code about to run, so leading indentation / trailing newlines must not
  // be stripped from what the user reviews. Checked before the execute branch because notebook
  // runs also report kind:execute, and their namespaced identity may live only in `title`.
  const notebookToolName = resolveNotebookToolName(request)
  if (notebookToolName) {
    const input =
      rawInput.arguments &&
      typeof rawInput.arguments === 'object' &&
      !Array.isArray(rawInput.arguments)
        ? (rawInput.arguments as Record<string, unknown>)
        : rawInput
    for (const key of ['code', 'command', 'script'] as const) {
      const v = input[key]
      if (typeof v === 'string' && v.trim()) {
        return { code: v, language: resolveNotebookLanguage(notebookToolName, input, v) }
      }
    }
    // No code field present; return nothing rather than showing raw kernel metadata as JSON.
    return undefined
  }

  // Shell execute: prefer the structured command field (verbatim), then use the title only for
  // the known Bash provider. Other execute titles can be generic labels, not concrete commands.
  // MCP execute inputs are arbitrary tool arguments and must not be reinterpreted as local shell.
  if (isExecute && !isMcpPermissionRequest(request)) {
    const cmd = rawInput.command
    if (typeof cmd === 'string' && cmd.trim()) return { code: cmd, language: 'bash' }
    if (request.providerToolName === 'Bash' && request.title?.trim()) {
      return { code: request.title, language: 'bash' }
    }
  }

  // All other tools: pretty-print input as JSON.
  try {
    const serialized = JSON.stringify(rawInput, null, 2)
    if (serialized && serialized !== '{}') return { code: serialized, language: 'json' }
  } catch {
    /* non-serializable */
  }

  return undefined
}

// A friendly action title for the code card header, matching the transcript's activity phrasing.
const getPermissionActionTitle = (
  request: AcpPermissionRequest,
  fallback: string,
  t: TFunction
): string => {
  if (resolveNotebookToolName(request)) return t('Start Notebook run')
  if (isArtifactWriteRequest(request)) return t('Artifact file input')
  if (isMcpPermissionRequest(request)) return t('External service input')
  if (request.toolKind === 'execute' || request.providerToolName === 'Bash') return t('Run command')
  return fallback
}

// Activity-style collapsible card that shows the code about to run, defaulting to expanded.
const PermissionCodeSection = ({
  title,
  code,
  language
}: PermissionCode & { title: string }): React.JSX.Element => {
  const [expanded, setExpanded] = useState(true)

  return (
    <div className="w-full overflow-hidden rounded-lg bg-muted/60 px-2 py-1.5">
      <button
        type="button"
        data-testid="permission-code-toggle"
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 rounded-lg px-1.5 py-1.5 text-[13px] transition-colors hover:bg-muted"
        onClick={() => setExpanded((e) => !e)}
      >
        <span
          className={cn(
            'inline-flex w-4 shrink-0 items-center justify-center text-muted-foreground transition-transform duration-200',
            expanded && 'rotate-90'
          )}
        >
          <ChevronRight className="size-3.5" strokeWidth={2.2} aria-hidden="true" />
        </span>
        <span className="min-w-0 truncate text-left font-medium text-foreground">{title}</span>
        {language ? (
          <span className="ml-auto shrink-0 whitespace-nowrap text-xs text-muted-foreground">
            {language}
          </span>
        ) : null}
      </button>
      {expanded && (
        <div className="mx-1 mb-1.5 md:ml-[30px]">
          <WorkspaceToolCodeBlock code={code} language={language} copyable />
        </div>
      )}
    </div>
  )
}

const NotebookCodeReviewDetail = ({
  review
}: {
  review: NotebookCodeReview
}): React.JSX.Element => {
  const { t } = useTranslation()
  const [revealLine, setRevealLine] = useState<{ line: number }>()
  return (
    <div data-testid="notebook-code-review" className="min-w-0 space-y-3">
      <div className="space-y-2 rounded-md bg-status-warning-surface/60 px-3 py-2.5 text-status-warning-foreground dark:bg-status-warning-dark-surface/60 dark:text-status-warning-dark-foreground">
        <p className="text-sm">
          {review.uncertain
            ? t('This code could not be fully checked. Review it before execution.')
            : t('This code may make irreversible changes.')}
        </p>
        <ul className="space-y-2 text-xs">
          {review.risks.map((risk, index) => (
            <li key={index} className="min-w-0 space-y-1">
              <div className="flex items-baseline justify-between gap-3">
                <code className="min-w-0 whitespace-pre-wrap break-all font-medium">
                  {risk.source || risk.operation}
                </code>
                <button
                  type="button"
                  className="shrink-0 rounded-sm underline decoration-dotted underline-offset-4 hover:decoration-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  onClick={() => setRevealLine({ line: risk.line })}
                >
                  {t('Line {{line}}', { line: risk.line })}
                </button>
              </div>
              {risk.source && !risk.source.includes(risk.operation) ? (
                <p>{risk.operation}</p>
              ) : null}
            </li>
          ))}
        </ul>
      </div>
      {(review.riskCount ?? 0) > review.risks.length ? (
        <p className="text-xs text-muted-foreground">
          {t('Showing {{shown}} of {{total}} findings. Review the full code below.', {
            shown: review.risks.length,
            total: review.riskCount
          })}
        </p>
      ) : null}
      <div className="min-w-0 space-y-2">
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>{t('Code')}</span>
          <span>{review.language}</span>
        </div>
        <WorkspaceToolCodeBlock
          code={review.code}
          language={review.language}
          copyable
          highlightedLines={review.risks.map((risk) => risk.line)}
          revealLine={revealLine}
        />
      </div>
    </div>
  )
}

// Activity-style collapsible card for a skills/load_skill approval. The request carries only the
// skill's invocation name, so — like the transcript's load_skill rows — the SKILL.md body is
// resolved through useSkillDocument: the managed catalog when listed, the main-process
// connector-aware resolver otherwise. It defaults to expanded and fetches on mount (rather than on
// first expand) because the document IS the payload under review. When no source provides the
// name, the raw JSON input stays reviewable as the fallback block.
const PermissionSkillSection = ({
  skillName,
  fallback
}: {
  skillName: string
  fallback?: PermissionCode
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(true)
  const document = useSkillDocument(skillName)

  if (document.status === 'unavailable' && !fallback) return null

  return (
    <div className="w-full overflow-hidden rounded-lg bg-muted/60 px-2 py-1.5">
      <button
        type="button"
        data-testid="permission-skill-toggle"
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 rounded-lg px-1.5 py-1.5 text-[13px] transition-colors hover:bg-muted"
        onClick={() => setExpanded((e) => !e)}
      >
        <span
          className={cn(
            'inline-flex w-4 shrink-0 items-center justify-center text-muted-foreground transition-transform duration-200',
            expanded && 'rotate-90'
          )}
        >
          <ChevronRight className="size-3.5" strokeWidth={2.2} aria-hidden="true" />
        </span>
        <span className="min-w-0 truncate text-left font-medium text-foreground">
          {document.status === 'ready' ? document.title : skillName}
        </span>
        <span className="ml-auto shrink-0 whitespace-nowrap text-xs text-muted-foreground">
          {t('Skill')}
        </span>
      </button>
      {expanded && (
        // The sheet caps at a quarter of its own width (25cqw against this container),
        // so the preview scales with the card instead of a fixed pixel ceiling.
        <div className="@container mx-1 mb-1.5 md:ml-[30px]">
          {document.status === 'ready' ? (
            <SkillDocumentSheet markdown={document.markdown} maxHeightClassName="max-h-[25cqw]" />
          ) : document.status === 'failed' ? (
            <button
              type="button"
              className="rounded-md px-1 py-1 text-[12px] text-text-300 transition-colors hover:text-text-100"
              onClick={document.retry}
            >
              {t('Retry')}
            </button>
          ) : document.status === 'unavailable' && fallback ? (
            <WorkspaceToolCodeBlock code={fallback.code} language={fallback.language} copyable />
          ) : (
            <div className="px-1 py-1 text-[12px] text-text-300">{t('Loading preview…')}</div>
          )}
        </div>
      )}
    </div>
  )
}

const NotebookFolderAccessApprovalDetail = ({
  request
}: {
  request: AcpPermissionRequest
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const approval = getNotebookFolderAccessApproval(request)
  if (!approval) return null

  return (
    <div className="space-y-2 text-xs leading-5 text-muted-foreground">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
        <dt>{t('Requested folder')}</dt>
        <dd className="break-all font-mono text-foreground">{approval.targetFolder}</dd>
        {approval.requestedPath !== approval.targetFolder ? (
          <>
            <dt>
              {approval.source === 'command-diagnostic' ? t('Reported path') : t('Blocked path')}
            </dt>
            <dd className="break-all font-mono text-foreground">{approval.requestedPath}</dd>
          </>
        ) : null}
        {approval.existingAccess === 'ro' ? (
          <>
            <dt>{t('Current access')}</dt>
            <dd className="font-mono text-foreground">{t('Read-only')}</dd>
          </>
        ) : null}
      </dl>
      {approval.source === 'command-diagnostic' ? (
        <p>
          {t(
            'The command reported an access error for this path. This path has not been verified by the sandbox. Check the folder and access mode before approving.'
          )}
        </p>
      ) : null}
      {approval.missingFolder ? (
        <div className="flex items-start gap-2 rounded-md bg-status-warning-surface/60 p-3 text-status-warning-foreground dark:bg-status-warning-dark-surface/60 dark:text-status-warning-dark-foreground">
          <Info className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <p>{t('This folder does not exist yet. Approving will create it.')}</p>
        </div>
      ) : null}
      {approval.sensitive ? (
        <div className="flex items-start gap-2 rounded-md bg-status-warning-surface/60 p-3 text-status-warning-foreground dark:bg-status-warning-dark-surface/60 dark:text-status-warning-dark-foreground">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <p>
            {t(
              'Sensitive folder: this may contain credentials, keys, or private configuration. Approve only if you trust this access.'
            )}
          </p>
        </div>
      ) : null}
      <p>
        {t(
          'Access applies across Sessions and can be changed or revoked anytime in the Files view.'
        )}
      </p>
      <p>
        {t(
          'Approval does not replay the command. The agent must check side effects and retry explicitly.'
        )}
      </p>
    </div>
  )
}

const FolderAccessDropdown = ({
  selected,
  onSelect,
  onClose
}: {
  selected: GrantedLocalRootAccess
  onSelect: (access: GrantedLocalRootAccess) => void
  onClose: (restoreTriggerFocus?: boolean) => void
}): React.JSX.Element => {
  const { t } = useTranslation()
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const options: ReadonlyArray<{
    access: GrantedLocalRootAccess
    label: string
    subtitle: string
  }> = [
    {
      access: 'rw',
      label: t('Read & write'),
      subtitle: t('Read, create, and modify files in this folder')
    },
    {
      access: 'ro',
      label: t('Read-only'),
      subtitle: t('Read files in this folder without modifying them')
    }
  ]
  const selectedIndex = options.findIndex((item) => item.access === selected)

  return (
    <SplitButtonContent
      role="menu"
      aria-label={t('Folder access mode')}
      side="top"
      align="end"
      onOpenAutoFocus={(event) => {
        event.preventDefault()
        itemRefs.current[selectedIndex]?.focus()
      }}
      onCloseAutoFocus={(event) => event.preventDefault()}
      onEscapeKeyDown={() => onClose(true)}
      className="min-w-52 p-1.5"
    >
      {options.map(({ access, label, subtitle }, index) => (
        <button
          key={access}
          ref={(item) => {
            itemRefs.current[index] = item
          }}
          type="button"
          role="menuitemradio"
          aria-checked={selected === access}
          className={cn(
            'flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left transition-colors hover:bg-muted',
            selected === access && 'bg-muted'
          )}
          onClick={() => {
            onSelect(access)
            onClose(true)
          }}
          onKeyDown={(event) => {
            const lastIndex = options.length - 1
            let nextIndex: number | undefined
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              onSelect(access)
              onClose(true)
              return
            }
            if (event.key === 'ArrowDown') nextIndex = index === lastIndex ? 0 : index + 1
            if (event.key === 'ArrowUp') nextIndex = index === 0 ? lastIndex : index - 1
            if (event.key === 'Home') nextIndex = 0
            if (event.key === 'End') nextIndex = lastIndex
            if (nextIndex !== undefined) {
              event.preventDefault()
              itemRefs.current[nextIndex]?.focus()
            }
          }}
        >
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="text-xs font-medium text-foreground">{label}</span>
            <span className="text-[11px] leading-tight text-muted-foreground">{subtitle}</span>
          </div>
          <span className="flex w-3.5 shrink-0 justify-center text-primary">
            {selected === access ? <Check className="size-3.5" strokeWidth={2.5} /> : null}
          </span>
        </button>
      ))}
    </SplitButtonContent>
  )
}

const NotebookNetworkApprovalDetail = ({
  request
}: {
  request: AcpPermissionRequest
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const approval = getNotebookNetworkApproval(request)
  if (!approval) return null

  return (
    <div className="space-y-2 text-xs leading-5 text-muted-foreground">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
        <dt>{t('Requested domain')}</dt>
        <dd className="break-all font-mono text-foreground">
          {formatNetworkHostname(approval.hostname)}
        </dd>
        <dt>{t('Network protocol')}</dt>
        <dd className="font-mono text-foreground">{approval.protocol.toUpperCase()}</dd>
        <dt>{t('Port')}</dt>
        <dd className="font-mono text-foreground">
          {approval.port ?? (approval.protocol === 'http' ? 80 : 443)}
        </dd>
        {approval.addresses?.length ? (
          <>
            <dt>{t('Resolved IP addresses')}</dt>
            <dd className="break-all font-mono text-foreground">{approval.addresses.join(', ')}</dd>
          </>
        ) : null}
      </dl>
      <div className="flex items-start gap-2 rounded-md bg-status-warning-surface/60 p-3 text-status-warning-foreground dark:bg-status-warning-dark-surface/60 dark:text-status-warning-dark-foreground">
        <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <p>
          {t(
            'This access may involve local services, private networks, cloud credentials, or a Mihomo Fake-IP.'
          )}
        </p>
      </div>
      <p>
        {t(
          'Approval does not replay the command. The agent must check side effects and retry explicitly.'
        )}
      </p>
      {approval.runtime &&
      approval.runtime !== 'bash' &&
      request.options.some((option) => option.kind === 'allow_once') ? (
        <p>
          {t(
            'Allow once applies to the next execution of the same command in this session and runtime. It allows multiple connections to this domain during that execution.'
          )}
        </p>
      ) : null}
      <button
        type="button"
        aria-expanded={expanded}
        className="inline-flex items-center gap-1 font-medium text-foreground hover:text-primary"
        onClick={() => setExpanded((current) => !current)}
      >
        <ChevronRight
          className={cn('size-3.5 transition-transform', expanded && 'rotate-90')}
          aria-hidden="true"
        />
        {t('Details')}
      </button>
      {expanded ? (
        <div className="space-y-2" role="region">
          {approval.blockReason === 'addresses-changed' ? (
            <p>{t('Addresses changed. Review the new addresses before approving again.')}</p>
          ) : null}
          {approval.risks?.includes('sensitive') ? (
            <p>
              {t(
                'Sensitive destination: this may expose local services, private networks, or cloud credentials. Approve only if you trust this access.'
              )}
            </p>
          ) : null}
          {approval.risks?.includes('local') ? (
            <p>{t('This address may reach the local computer or a loopback service.')}</p>
          ) : null}
          {approval.risks?.includes('metadata') ? (
            <p>{t('This address may expose cloud metadata or credentials.')}</p>
          ) : null}
          {approval.risks?.includes('fake-ip') ? (
            <p>
              {t('Possible Mihomo Fake-IP: this virtual address is not the final server address.')}
            </p>
          ) : null}
          {approval.reason ? <p>{t('Reason: {{reason}}', { reason: approval.reason })}</p> : null}
          <p>
            {t(
              'This lets Notebook code read from and send data to {{domain}}. Only allow domains you trust. You can revoke saved access anytime in Settings > Network > Agent & Notebook network.',
              { domain: formatNetworkHostname(approval.hostname) }
            )}
          </p>
        </div>
      ) : null}
    </div>
  )
}

// Resolves the environment a session's notebook kernel of the requested kind runs in, best-known
// first: the matching live kernel, then the latest matching run, and finally the enabled runtime
// from Settings → Runtimes (what a kernel of that kind started now would bind).
// Sessions with no notebook history and no bridge (tests) resolve to undefined — no badge.
const lookupNotebookEnvironment = async (
  request: NotebookSessionRequest,
  kernelKind: 'python' | 'r'
): Promise<string | undefined> => {
  const notebookApi = window.api?.notebook
  if (notebookApi) {
    try {
      const state = await notebookApi.state(request)
      const live = state.environments.find(
        (environment) => environment.kind === kernelKind && environment.environment
      )?.environment
      if (live) return live
      const latestDurable = state.latestRunEnvironments?.[kernelKind]
      if (latestDurable) return latestDurable
      for (let i = state.runs.length - 1; i >= 0; i -= 1) {
        const run = state.runs[i]
        const env = run.kernelKind === kernelKind ? run.environment : undefined
        if (env) return env
      }
    } catch {
      /* no notebook for this session yet — fall through to the Settings default */
    }
  }

  const runtimeApi = window.api?.runtime
  if (!runtimeApi) return undefined
  try {
    const [lists, enablement] = await Promise.all([
      runtimeApi.listEnvironments(),
      runtimeApi.getEnablement(kernelKind)
    ])
    const enabled = lists[kernelKind].filter((env) => isEnvEnabled(env, enablement))
    // Mirror the session's default binding: the app-managed env wins over user-registered ones.
    const fallback = enabled.find((env) => env.provenance === 'app-managed') ?? enabled[0]
    return fallback?.label
  } catch {
    return undefined
  }
}

const useNotebookEnvironment = (
  lookup: NotebookSessionRequest | undefined,
  kernelKind: 'python' | 'r' | undefined
): string | undefined => {
  const [environment, setEnvironment] = useState<{ key: string; name: string | undefined }>()
  const lookupKey = lookup
    ? `${resolveProjectId(lookup, 'default-project')}:${lookup.sessionId}`
    : undefined
  const key = lookupKey && kernelKind ? `${lookupKey}:${kernelKind}` : undefined
  useEffect(() => {
    if (!lookup || !key || !kernelKind) return
    let cancelled = false
    void lookupNotebookEnvironment(lookup, kernelKind).then((name) => {
      if (!cancelled) setEnvironment({ key, name })
    })
    return () => {
      cancelled = true
    }
    // lookup is a fresh object per render; the primitive key is the real dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, kernelKind])
  if (!environment || environment.key !== key) return undefined
  return environment.name
}

const PermissionImpactTip = ({
  description,
  detail,
  scopeDescription
}: {
  description: string
  detail?: string
  scopeDescription?: string
}): React.JSX.Element => {
  const { t } = useTranslation()

  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={t('Permission impact information')}
            data-testid="permission-impact-info"
            className="flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <Info className="size-3.5" aria-hidden="true" />
          </button>
        </TooltipTrigger>
        <TooltipContent>
          <div className="space-y-1">
            {detail ? <p>{detail}</p> : null}
            <p className={detail ? 'text-muted-foreground' : undefined}>{description}</p>
            {scopeDescription ? <p>{scopeDescription}</p> : null}
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

// Header cluster for permission prompts: a user-facing category, an available notebook environment,
// and the authorization-scope information affordance.
const PermissionHeaderBadges = ({
  lookup,
  runtime,
  categoryLabel,
  scopeDescription
}: {
  lookup: NotebookSessionRequest | undefined
  runtime?: NotebookRuntime
  categoryLabel: string
  scopeDescription: string
}): React.JSX.Element => {
  const { t } = useTranslation()
  const kernelKind = runtime === 'python' ? 'python' : runtime === 'r' ? 'r' : undefined
  const envName = useNotebookEnvironment(lookup, kernelKind)

  return (
    <span className="ml-auto flex shrink-0 items-center gap-1.5">
      <Badge variant="secondary" data-testid="permission-category-badge">
        {categoryLabel}
      </Badge>
      {envName ? (
        <Badge variant="secondary" data-testid="permission-env-badge">
          {envName}
        </Badge>
      ) : null}
      <TooltipProvider delayDuration={200}>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={t('Permission information')}
              data-testid="permission-tool-info"
              className="flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <Info className="size-3.5" aria-hidden="true" />
            </button>
          </TooltipTrigger>
          <TooltipContent>{scopeDescription}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </span>
  )
}

const PermissionApprovalCard = ({
  request,
  onRespond,
  embedded = false,
  notebookLookup,
  imageSourceSession,
  disabled = false,
  onSubmitted
}: PermissionApprovalCardProps): React.JSX.Element => {
  const { t } = useTranslation()
  const networkRuntime = getNotebookNetworkApproval(request)?.runtime
  const folderApproval = getNotebookFolderAccessApproval(request)
  const [scope, setScope] = useState<PermissionScope>('session')
  const [scopeOpen, setScopeOpen] = useState(false)
  const [folderAccessSelection, setFolderAccessSelection] = useState<
    { requestId: string; access: GrantedLocalRootAccess } | undefined
  >(undefined)
  const [sensitiveFolderConfirmOptionId, setSensitiveFolderConfirmOptionId] = useState<
    { requestId: string; optionId: string } | undefined
  >(undefined)
  const [scopeConfirmation, setScopeConfirmation] = useState<PendingScopeConfirmation | undefined>(
    undefined
  )
  const [submittingRequestId, setSubmittingRequestId] = useState<string | undefined>(undefined)
  const submittingRequestIdRef = useRef<string | undefined>(undefined)
  const scopeTriggerRef = useRef<HTMLButtonElement>(null)
  const allowPrimaryRef = useRef<HTMLButtonElement>(null)
  const closeScopeMenu = useCallback((restoreTriggerFocus = false) => {
    setScopeOpen(false)
    if (restoreTriggerFocus) queueMicrotask(() => scopeTriggerRef.current?.focus())
  }, [])

  // Default to Session when available: it avoids repeated prompts without silently widening to a
  // whole Project or Global grant. Once remains the fallback for requests without Session scope.
  const availableScopes = request ? getAvailableScopes(request.options) : new Set<PermissionScope>()
  const defaultScope: PermissionScope =
    getNotebookNetworkApproval(request)?.recordId && availableScopes.has('project')
      ? 'project'
      : availableScopes.has('session')
        ? 'session'
        : availableScopes.has('once')
          ? 'once'
          : availableScopes.has('project')
            ? 'project'
            : 'global'

  // Reset per-request UI state (scope + open menu) whenever the displayed request changes,
  // so nothing leaks from the previously answered prompt.
  const requestId = request.requestId

  // Guard against a stale scope no longer offered by the current request.
  const effectiveScope = availableScopes.has(scope) ? scope : defaultScope
  const codeReview = request.appOwned ? readNotebookCodeReview(request.rawInput) : undefined
  const appInput = request.appOwned ? notebookInput(request.rawInput) : {}
  const selection = appInput.notebookRuntimeSelection
  const runtimeSelection =
    selection && typeof selection === 'object' && !Array.isArray(selection)
      ? (selection as Record<string, unknown>)
      : undefined
  const selectedLabel =
    runtimeSelection && typeof runtimeSelection.label === 'string'
      ? runtimeSelection.label
      : undefined
  const previousLabel =
    runtimeSelection && typeof runtimeSelection.previousRuntimeId === 'string'
      ? String(runtimeSelection.previousLabel || runtimeSelection.previousRuntimeId)
      : undefined
  const imageOperation = imageToolOperation(
    request.mcpIdentity,
    request.providerToolName,
    request.title
  )
  const source = imageOperation === 'edit' ? readImageToolSource(request.rawInput) : undefined
  const sourceName = findImageToolSourceName(source, imageSourceSession)
  const [resolvedImageSource, setResolvedImageSource] = useState<{ key: string; name: string }>()
  const sourceFileId = source?.fileId
  const sourceVersionId = source?.versionId
  const sourceKind = source?.kind
  const lookupProjectId = notebookLookup?.projectId
  const lookupSessionId = notebookLookup?.sessionId
  const sourceLookupKey = JSON.stringify([
    sourceKind,
    sourceFileId,
    sourceVersionId,
    lookupProjectId,
    lookupSessionId
  ])
  useEffect(() => {
    if (
      sourceName ||
      !sourceKind ||
      !sourceFileId ||
      !sourceVersionId ||
      !lookupProjectId ||
      !lookupSessionId
    )
      return
    let active = true
    void window.api?.previewResources
      ?.acquire({
        source: sourceKind === 'artifact-version' ? 'artifact' : 'upload',
        projectId: lookupProjectId,
        fileId: sourceFileId,
        versionId: sourceVersionId,
        imagePreview: 'thumbnail',
        ...(sourceKind === 'artifact-version' ? { imageGenerationSessionId: lookupSessionId } : {})
      })
      .then((resource) => {
        if (active && resource.filename)
          setResolvedImageSource({ key: sourceLookupKey, name: resource.filename })
        return window.api.previewResources.release({ resourceId: resource.id })
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [
    sourceName,
    sourceKind,
    sourceFileId,
    sourceVersionId,
    lookupProjectId,
    lookupSessionId,
    sourceLookupKey
  ])
  const permCode = codeReview || selectedLabel ? undefined : extractPermissionCode(request)
  // Only the broker-resolved built-in identity gets this presentation. Unknown or invalid
  // arguments keep the complete generic preview instead of silently losing approval context.
  const webSearch =
    isMcpPermissionRequest(request) &&
    /^open[-_]science[-_]web\/web_search$/.test(request.mcpIdentity ?? '')
      ? searchInputSchema.safeParse(notebookInput(request.rawInput))
      : undefined
  const webSearchInput = webSearch?.success ? webSearch.data : undefined
  // A skills/load_skill approval names the skill being loaded; the section resolves the SKILL.md
  // document (managed catalog first, then the connector-aware main resolver) and falls back to the
  // raw JSON input when no source provides the name.
  const skillLoadName = getSkillLoadPermissionSkillName(request)
  const libraryAction = getLiteratureLibraryRequestAction(request)
  const literatureSummary = isLiteratureReadRequest(request)
    ? buildLiteratureToolSummary(request.rawInput)
    : libraryAction
      ? buildLiteratureLibraryToolSummary(libraryAction, request.rawInput)
      : undefined
  const schedule = isMcpPermissionRequest(request)
    ? scheduleToolPresentation(request.mcpIdentity, request.rawInput, t)
    : undefined
  const notebookSummary = isMcpPermissionRequest(request)
    ? buildNotebookToolSummary(request.mcpIdentity, request.rawInput, undefined, t, true)
    : undefined
  const fileInput = notebookInput(request.rawInput)
  let fileSource = fileInput.source
  if (typeof fileSource === 'string') {
    try {
      fileSource = JSON.parse(fileSource)
    } catch {
      /* Keep invalid input reviewable. */
    }
  }
  const fileSourceRecord =
    fileSource && typeof fileSource === 'object' && !Array.isArray(fileSource)
      ? (fileSource as Record<string, unknown>)
      : undefined
  const filePath = fileSourceRecord?.path ?? fileInput.path
  const fileSummary: ToolSummary | undefined = isArtifactWriteRequest(request)
    ? {
        title: t('Write file'),
        subtitle: typeof fileInput.filename === 'string' ? fileInput.filename : undefined,
        fields: [
          ...(typeof fileInput.mimeType === 'string'
            ? [{ label: t('Type'), value: fileInput.mimeType }]
            : []),
          ...(typeof filePath === 'string' ? [{ label: t('Path'), value: filePath }] : [])
        ]
      }
    : undefined
  // Preserve all request metadata for consent, without mounting inline file bytes in the DOM.
  const fileDetails = fileSummary
    ? JSON.stringify(
        { ...fileInput, ...(fileSource !== undefined ? { source: fileSource } : {}) },
        (key, value) => (key === 'content' ? `[${t('File content omitted')}]` : value),
        2
      )
    : undefined
  const sourcePresentation = describePermissionRequest(request)
  const presentation: PermissionPresentation = {
    ...sourcePresentation,
    actionTitle:
      schedule?.summary.title ??
      (webSearchInput
        ? t('Allow web search?')
        : t(sourcePresentation.actionTitleKey ?? sourcePresentation.actionTitle, {
            ...sourcePresentation.actionTitleValues
          })),
    categoryLabel: schedule ? t('Schedule') : t(sourcePresentation.categoryLabel),
    description: t(sourcePresentation.description)
  }
  const allowOptionId = getAllowOptionId(request.options, effectiveScope)
  const denyOptionId = getDenyOptionId(request.options)
  // Translate the complete action so languages can choose their own verb and scope order.
  const allowLabel: Record<PermissionScope, string> = {
    once: t('Allow once'),
    session: t('Allow for this conversation'),
    project: t('Allow for this project'),
    global: t('Allow globally')
  }
  const notebookRuntimeLabel: Partial<Record<NotebookRuntime, string>> = {
    python: t('Python'),
    r: t('R'),
    js: t('JavaScript REPL'),
    bash: t('notebook shell')
  }
  const folderHasRwOption = request.options.some((option) => option.optionId === 'allow-rw')
  const folderHasRoOption = request.options.some((option) => option.optionId === 'allow-ro')
  const effectiveFolderAccess: GrantedLocalRootAccess =
    folderApproval?.existingAccess === 'ro' || !folderHasRoOption
      ? 'rw'
      : folderAccessSelection?.requestId === requestId
        ? folderAccessSelection.access
        : (folderApproval?.recommendedAccess ?? 'rw')
  const folderAllowOptionId = folderApproval
    ? effectiveFolderAccess === 'rw'
      ? folderHasRwOption
        ? 'allow-rw'
        : undefined
      : folderHasRoOption
        ? 'allow-ro'
        : folderHasRwOption
          ? 'allow-rw'
          : undefined
    : undefined
  const folderHasPicker = Boolean(
    folderApproval &&
    folderHasRwOption &&
    folderHasRoOption &&
    folderApproval.existingAccess !== 'ro'
  )
  const effectiveAllowOptionId = folderApproval ? folderAllowOptionId : allowOptionId
  const scopeDescription = folderApproval
    ? t('Access applies across Sessions and can be changed or revoked anytime in the Files view.')
    : !allowOptionId
      ? t('No approval scope is available for this request.')
      : effectiveScope === 'once'
        ? t('Approval applies to this call only.')
        : effectiveScope === 'project'
          ? t('Approval applies to matching calls in this project.')
          : effectiveScope === 'global'
            ? t('Approval applies to matching calls in every project.')
            : presentation.notebookRuntime
              ? t(
                  'Approval covers later {{runtime}} calls in this conversation, including across restarts.',
                  { runtime: notebookRuntimeLabel[presentation.notebookRuntime] }
                )
              : t('Approval remains attached to this conversation across restarts.')
  const hasScopePicker = folderApproval ? folderHasPicker : availableScopes.size > 1
  const isFixedOnce = availableScopes.size === 1 && availableScopes.has('once')
  const isSubmitting = submittingRequestId === request.requestId
  const respondOnce = (optionId?: string, broadScopeConfirmed = false): void => {
    if (submittingRequestIdRef.current === request.requestId) return

    const selectedScope = request.options.find((option) => option.optionId === optionId)?.scope
    if (
      !broadScopeConfirmed &&
      optionId &&
      (selectedScope === 'project' || selectedScope === 'global')
    ) {
      requestBroadScopeConfirmation(selectedScope, optionId)
      return
    }

    const submittedRequestId = request.requestId
    submittingRequestIdRef.current = submittedRequestId
    setSubmittingRequestId(submittedRequestId)
    setScopeOpen(false)
    onSubmitted(submittedRequestId)

    const releaseSubmission = (): void => {
      if (submittingRequestIdRef.current !== submittedRequestId) return

      submittingRequestIdRef.current = undefined
      setSubmittingRequestId((current) => (current === submittedRequestId ? undefined : current))
    }

    Promise.resolve(onRespond(submittedRequestId, optionId)).then(
      releaseSubmission,
      releaseSubmission
    )
  }

  // Any option the Allow (either scope) / Deny controls can't reach — a non-canonical protocol
  // kind, or a second same-kind option — is surfaced as its own labeled button so a
  // protocol-offered choice is never silently discarded. See getExtraOptions.
  const extraOptions = getExtraOptions(
    request.options,
    folderApproval ? ['allow-rw', 'allow-ro'] : allowOptionIds(request.options),
    denyOptionId
  )

  const isMcp = isMcpPermissionRequest(request)
  const isShell = !isMcp && (request.toolKind === 'execute' || request.providerToolName === 'Bash')
  // Keep the destructive treatment even when a fixed one-time approval reads as Allow.
  const isDeleteRequest = isSpecialistDeleteRequest(request)

  // Most identity details stay in the impact tip. When no path or preview exists, retain the only
  // actionable target inline so the approval is reviewable without relying on hover.
  const headerName = request.providerToolName ?? request.title
  const titleDetail = ((): string | undefined => {
    if (presentation.hideToolIdentity) return undefined
    if (isMcp) {
      return presentation.actionDetail
    }
    if (!request.title || request.title === permCode?.code) return undefined
    if (!request.providerToolName) return request.title
    if (isShell) {
      return !permCode && request.title !== request.providerToolName ? request.title : undefined
    }
    return request.title !== headerName ? request.title : request.providerToolName
  })()
  const showInlineDetail =
    !isMcp && Boolean(titleDetail) && !permCode && !request.toolLocations?.length
  const closeScopeConfirmation = (): void => {
    setScopeConfirmation(undefined)
    queueMicrotask(() => allowPrimaryRef.current?.focus())
  }

  const requestBroadScopeConfirmation = (
    broadScope: BroadPermissionScope,
    optionId: string
  ): void => {
    const confirmationCopy = getScopeConfirmationSubject(presentation, request)
    setScopeOpen(false)
    setScopeConfirmation({
      ...confirmationCopy,
      scope: broadScope,
      requestId: request.requestId,
      optionId
    })
  }

  const confirmBroadScope = (): void => {
    const pending = scopeConfirmation
    setScopeConfirmation(undefined)
    if (!pending || pending.requestId !== request.requestId) return
    respondOnce(pending.optionId, true)
  }

  return (
    <div
      data-testid="permission-card"
      role="group"
      aria-label={
        request.delegated
          ? t('{{child}} permission request: {{action}}', {
              child: request.delegated.childTitle,
              action: presentation.actionTitle
            })
          : t('Permission request: {{action}}', { action: presentation.actionTitle })
      }
      className={cn(
        'flex w-full max-w-full flex-col gap-3 bg-card p-4 text-xs leading-5 text-card-foreground outline-none sm:p-5',
        webSearchInput && 'gap-2.5 sm:p-4',
        !embedded &&
          'mb-2 rounded-xl border border-border shadow-dialog motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-1 motion-safe:duration-200'
      )}
    >
      {request.delegated ? (
        <div className="flex flex-col gap-1 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-foreground">{request.delegated.childTitle}</span>
            <span className="text-muted-foreground">
              {['Read web pages', 'Search the web'].includes(sourcePresentation.categoryLabel)
                ? t('This conversation or this call')
                : request.delegated.riskScope}
            </span>
          </div>
          <span className="break-words text-muted-foreground">
            {literatureSummary ? presentation.description : request.title}
          </span>
        </div>
      ) : null}
      {/* Header: plain-language action plus its classification and notebook context. */}
      <div
        data-testid="permission-header"
        className={cn(
          'flex min-w-0 items-center gap-2',
          codeReview && 'flex-col items-stretch gap-3',
          embedded &&
            'sticky top-0 z-10 -mx-4 -mt-4 -mb-3 bg-card px-4 pb-3 pt-4 sm:-mx-5 sm:-mt-5 sm:px-5 sm:pt-5',
          webSearchInput && 'flex-wrap',
          webSearchInput && embedded && 'sm:-mx-4 sm:-mt-4 sm:px-4 sm:pt-4'
        )}
      >
        {codeReview ? (
          <>
            <div className="flex min-w-0 items-start gap-2">
              <TriangleAlert
                className="mt-0.5 size-5 shrink-0 text-status-warning-foreground dark:text-status-warning-dark-foreground"
                aria-hidden="true"
              />
              <span className={cn(dialogTitleClassName, 'min-w-0 break-words')}>
                {t('Review risky code')}
              </span>
            </div>
            {codeReview.environment ? (
              <div className="min-w-0 rounded-md bg-muted/60 px-3 py-2">
                <span
                  data-testid="permission-env-badge"
                  className="line-clamp-2 select-text whitespace-normal break-all text-xs leading-5 text-muted-foreground"
                  aria-label={t('Environment')}
                  title={codeReview.environment}
                >
                  {codeReview.environment}
                </span>
              </div>
            ) : null}
          </>
        ) : (
          <>
            <div className="flex min-w-0 items-center gap-1.5">
              {webSearchInput ? (
                <Search className="size-4 shrink-0 text-primary" aria-hidden="true" />
              ) : null}
              <span
                className={cn(
                  dialogTitleClassName,
                  'min-w-0 truncate',
                  webSearchInput && 'text-sm'
                )}
              >
                {presentation.actionTitle}
              </span>
              <PermissionImpactTip
                description={presentation.description}
                detail={titleDetail}
                scopeDescription={schedule ? scopeDescription : undefined}
              />
            </div>
            {!schedule && (
              <PermissionHeaderBadges
                lookup={notebookLookup}
                runtime={presentation.notebookRuntime}
                categoryLabel={presentation.categoryLabel}
                scopeDescription={scopeDescription}
              />
            )}
          </>
        )}
      </div>

      {['Read web pages', 'Search the web'].includes(sourcePresentation.categoryLabel) ? (
        <p className="text-muted-foreground">{presentation.description}</p>
      ) : null}

      {/* Affected file targets — the canonical location field, shown so read/edit/delete
          prompts always reveal the path being authorized. Wraps to keep full values readable. */}
      {request.toolLocations?.length ? (
        <div className="flex flex-wrap gap-x-2 gap-y-0.5 break-all text-xs text-muted-foreground">
          {request.toolLocations.map((location) => (
            <span key={location.path}>{location.path}</span>
          ))}
        </div>
      ) : null}

      {showInlineDetail ? (
        <p className="break-all text-xs text-muted-foreground">{titleDetail}</p>
      ) : null}

      {request.commandPrefix?.length ? (
        <p className="break-all text-xs text-muted-foreground">
          {t('Remembered scopes apply to commands starting with:')}{' '}
          <code className="rounded-md bg-accent/50 px-1.5 py-0.5 font-mono text-sm text-primary">
            {JSON.stringify(request.commandPrefix)}
          </code>
        </p>
      ) : null}

      {/* Specialist switch/delete requests show a friendly detail block instead of the raw
          redacted payload; all other requests keep the activity-style code preview. Skill loads
          show the SKILL.md document itself — it is the payload being approved. */}
      {codeReview ? (
        <NotebookCodeReviewDetail key={requestId} review={codeReview} />
      ) : selectedLabel ? (
        <div data-testid="notebook-runtime-selection" className="space-y-3 text-sm">
          <p className="text-muted-foreground">{presentation.description}</p>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
            {previousLabel ? (
              <>
                <dt className="text-muted-foreground">{t('Current environment')}</dt>
                <dd className="break-all">{previousLabel}</dd>
              </>
            ) : null}
            <dt className="text-muted-foreground">{t('Selected environment')}</dt>
            <dd className="break-all">{selectedLabel}</dd>
            <dt className="text-muted-foreground">{t('Language')}</dt>
            <dd>{String(runtimeSelection?.language || '')}</dd>
          </dl>
          {previousLabel ? (
            <p className="rounded-md bg-status-warning-surface/60 p-3 text-status-warning-foreground dark:bg-status-warning-dark-surface/60 dark:text-status-warning-dark-foreground">
              {t("Switching environments clears the current kernel's variables.")}
            </p>
          ) : null}
        </div>
      ) : schedule ? (
        <div className="space-y-2">
          <WorkspaceToolSummaryCard summary={schedule.summary} schedule />
          {schedule.script && (
            <details>
              <summary className="cursor-pointer">{t('Script')}</summary>
              <WorkspaceToolCodeBlock {...schedule.script} />
            </details>
          )}
        </div>
      ) : webSearchInput ? (
        <WebSearchPermissionCard key={requestId} input={webSearchInput} />
      ) : imageOperation ? (
        <WorkspaceImageToolCard
          key={requestId}
          operation={imageOperation}
          input={request.rawInput}
          inputFilename={
            sourceName ??
            (resolvedImageSource?.key === sourceLookupKey ? resolvedImageSource.name : undefined)
          }
        />
      ) : notebookSummary || fileSummary ? (
        <div key={requestId} className="space-y-2">
          <WorkspaceToolSummaryCard
            summary={(notebookSummary ?? fileSummary)!}
            file={Boolean(fileSummary)}
          />
          {fileDetails || (notebookSummary && permCode) ? (
            <details className="text-xs text-text-300">
              <summary className="cursor-pointer">{t('Input')}</summary>
              <WorkspaceToolCodeBlock
                code={fileDetails ?? permCode!.code}
                language={fileDetails ? 'json' : permCode!.language}
              />
            </details>
          ) : null}
        </div>
      ) : literatureSummary ? (
        <WorkspaceLiteratureToolCard summary={literatureSummary} isApproval />
      ) : isNotebookNetworkApprovalRequest(request) ? (
        <NotebookNetworkApprovalDetail request={request} />
      ) : isNotebookFolderAccessRequest(request) ? (
        <NotebookFolderAccessApprovalDetail request={request} />
      ) : isSpecialistSwitchRequest(request) ? (
        <SpecialistSwitchDetail request={request} />
      ) : isSpecialistDeleteRequest(request) ? (
        <SpecialistDeleteDetail request={request} />
      ) : skillLoadName ? (
        <PermissionSkillSection key={requestId} skillName={skillLoadName} fallback={permCode} />
      ) : permCode ? (
        <PermissionCodeSection
          key={requestId}
          title={getPermissionActionTitle(
            request,
            presentation.actionDetail ?? presentation.actionTitle,
            t
          )}
          code={permCode.code}
          language={permCode.language}
        />
      ) : null}

      {/* Allow / Deny button row; wraps so long provider-supplied option labels can never
          push the primary Allow/Deny controls out of view. */}
      <div
        data-testid="permission-actions"
        className={cn(
          'flex flex-wrap items-center justify-end gap-2',
          embedded &&
            'sticky bottom-0 z-10 -mx-4 -mb-4 bg-card px-4 pb-4 pt-3 sm:-mx-5 sm:-mb-5 sm:px-5 sm:pb-5',
          webSearchInput && 'border-t border-border-200/70 pt-2.5',
          webSearchInput && embedded && 'sm:-mx-4 sm:-mb-4 sm:px-4 sm:pb-4'
        )}
      >
        {/* Split Allow button: main action + scope chevron; the menu anchors to this group's right edge.
            Styled like the shared Button (default size, including flex centering so the label baseline
            matches the neighboring Button primitives) but kept as two segments so the chevron
            stays a separate tab stop with its own aria-haspopup semantics. */}
        <SplitButton
          kind="popover"
          disabled={disabled || isSubmitting}
          hideMenu={!hasScopePicker}
          open={scopeOpen}
          onOpenChange={(open) => {
            setScopeOpen(open)
          }}
        >
          <SplitButtonGroup>
            <SplitButtonPrimary
              ref={allowPrimaryRef}
              type="button"
              data-testid="allow-primary"
              className={cn(
                'inline-flex h-8 select-none items-center justify-center gap-1 whitespace-nowrap border-0 px-3 text-sm outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50',
                isDeleteRequest
                  ? 'bg-destructive text-destructive-foreground hover:bg-destructive/90'
                  : 'bg-primary text-primary-foreground hover:bg-primary/90'
              )}
              disabled={disabled || !effectiveAllowOptionId || isSubmitting}
              onClick={() => {
                if (!effectiveAllowOptionId) return
                if (folderApproval) {
                  if (folderApproval.sensitive) {
                    setSensitiveFolderConfirmOptionId({
                      requestId: request.requestId,
                      optionId: effectiveAllowOptionId
                    })
                    return
                  }
                  respondOnce(effectiveAllowOptionId, true)
                  return
                }
                respondOnce(effectiveAllowOptionId)
              }}
            >
              {folderApproval ? (
                <span className="font-semibold">
                  {folderApproval.existingAccess === 'ro'
                    ? t('Upgrade to read & write')
                    : effectiveFolderAccess === 'rw'
                      ? folderApproval.missingFolder
                        ? t('Create & allow read & write')
                        : t('Allow read & write')
                      : folderApproval.missingFolder
                        ? t('Create & allow read-only')
                        : t('Allow read-only')}
                </span>
              ) : isFixedOnce ? (
                <span className="font-semibold">{t('Allow')}</span>
              ) : isDeleteRequest ? (
                <span className="font-semibold">{t('Delete')}</span>
              ) : (
                <span className="font-semibold">{allowLabel[effectiveScope]}</span>
              )}
            </SplitButtonPrimary>
            {hasScopePicker ? (
              <>
                <SplitButtonTrigger
                  ref={scopeTriggerRef}
                  type="button"
                  data-testid="scope-chevron"
                  aria-label={
                    folderApproval
                      ? t('Choose folder access mode')
                      : t('Choose authorization scope')
                  }
                  aria-expanded={scopeOpen}
                  aria-haspopup="menu"
                  className={cn(
                    'inline-flex h-8 select-none items-center justify-center border-0 px-2 outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50',
                    isDeleteRequest
                      ? 'bg-destructive text-destructive-foreground hover:bg-destructive/90'
                      : 'bg-primary text-primary-foreground hover:bg-primary/90'
                  )}
                  disabled={isSubmitting}
                >
                  <ChevronDown className="size-4" />
                </SplitButtonTrigger>
              </>
            ) : null}
          </SplitButtonGroup>
          {hasScopePicker &&
            (folderApproval ? (
              <FolderAccessDropdown
                selected={effectiveFolderAccess}
                onSelect={(access) => setFolderAccessSelection({ requestId, access })}
                onClose={closeScopeMenu}
              />
            ) : (
              <ScopeDropdown
                selected={effectiveScope}
                available={availableScopes}
                onSelect={setScope}
                onClose={closeScopeMenu}
                portaled={embedded}
                onceDescription={
                  networkRuntime && networkRuntime !== 'bash'
                    ? t('Next matching execution')
                    : undefined
                }
              />
            ))}
        </SplitButton>
        {/* Fallback buttons for any protocol option the Allow/Deny controls can't reach, so an
            unrecognized or ambiguous same-kind option stays selectable rather than disappearing.
            Provider-controlled labels can be long: override the Button's shrink-0/whitespace-nowrap
            so the label wraps inside the card instead of overflowing it. */}
        {extraOptions.map((option) => (
          <Button
            key={option.optionId}
            type="button"
            variant="outline"
            data-testid="extra-option"
            className="h-auto min-h-8 min-w-0 max-w-full shrink whitespace-normal break-words py-1"
            disabled={disabled || isSubmitting}
            onClick={() => respondOnce(option.optionId)}
          >
            {getExtraOptionLabel(option, t)}
          </Button>
        ))}
        <Button
          type="button"
          variant="outline"
          data-testid="deny-button"
          className="px-4"
          disabled={disabled || isSubmitting}
          onClick={() => respondOnce(denyOptionId)}
        >
          {t('Deny')}
        </Button>
      </div>
      <PermissionScopeConfirmationDialog
        confirmation={scopeConfirmation}
        onCancel={closeScopeConfirmation}
        onConfirm={confirmBroadScope}
      />
      <ConfirmActionDialog
        open={sensitiveFolderConfirmOptionId?.requestId === request.requestId}
        title={t('Allow access to sensitive folder?')}
        description={t(
          'This folder ({{path}}) may contain credentials, keys, or private configuration. Only grant access if you trust this tool to read or modify it.',
          { path: folderApproval?.targetFolder ?? '' }
        )}
        cancelLabel={t('Cancel')}
        confirmLabel={
          effectiveFolderAccess === 'rw' ? t('Allow read & write') : t('Allow read-only')
        }
        destructive
        testId="folder-access-sensitive-confirmation"
        onCancel={() => {
          setSensitiveFolderConfirmOptionId(undefined)
          queueMicrotask(() => allowPrimaryRef.current?.focus())
        }}
        onConfirm={() => {
          const pending = sensitiveFolderConfirmOptionId
          setSensitiveFolderConfirmOptionId(undefined)
          if (!pending || pending.requestId !== request.requestId) return
          respondOnce(pending.optionId, true)
        }}
      />
    </div>
  )
}

const PermissionApprovalControls = ({
  requests,
  onRespond,
  embedded = false,
  notebookLookup,
  imageSourceSession,
  disabled = false
}: PermissionApprovalControlsProps): React.JSX.Element | null => {
  const { t } = useTranslation()
  const surfaceRef = useRef<HTMLDivElement>(null)
  const focusReturnFromRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    const focusReturnFrom = focusReturnFromRef.current
    if (!focusReturnFrom || requests.some(({ requestId }) => requestId === focusReturnFrom)) return
    focusReturnFromRef.current = undefined
    queueMicrotask(() => {
      surfaceRef.current
        ?.querySelector<HTMLButtonElement>('[data-testid="allow-primary"]:not(:disabled)')
        ?.focus()
    })
  }, [requests])
  if (requests.length === 0) return null
  const firstRootRequest = requests.find((request) => !request.delegated)
  const visibleRequests = requests.filter(
    (request) => request.delegated || request === firstRootRequest
  )
  return (
    <div ref={surfaceRef} data-testid="permission-approval-controls">
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {t('{{count}} subagent permission requests pending', {
          count: visibleRequests.filter((request) => request.delegated).length,
          defaultValue_one: '{{count}} subagent permission request pending'
        })}
      </span>
      {visibleRequests.map((request) => (
        <PermissionApprovalCard
          key={request.requestId}
          request={request}
          onRespond={onRespond}
          embedded={embedded}
          notebookLookup={notebookLookup}
          imageSourceSession={imageSourceSession}
          disabled={disabled}
          onSubmitted={(requestId) => {
            focusReturnFromRef.current = requestId
          }}
        />
      ))}
    </div>
  )
}

export { PermissionApprovalControls }
