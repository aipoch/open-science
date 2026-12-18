import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import * as AlertDialog from '@/components/ui/alert-dialog'
import * as Dialog from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { TooltipProvider } from '@/components/ui/tooltip'
import { Alert } from '@/components/ui/alert'
import { cn } from '@/lib/utils'
import {
  dialogBodyClassName,
  dialogCancelButtonClassName,
  dialogCloseButtonClassName,
  dialogDescriptionClassName,
  dialogFooterClassName,
  dialogFormHelpClassName,
  dialogFormLabelClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import { BadgeCheck, Globe, KeyRound, Loader2, Plus, ShieldCheck, Trash2, X } from 'lucide-react'
import { SettingsIconAction } from './SettingsLayout'
import {
  OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID,
  type SkillMarketplaceSourceCandidate,
  type SkillMarketplaceSourceKind,
  type SkillMarketplaceSourceView
} from '../../../../shared/skill-marketplace'

type PresetSource = {
  id: string
  url: string
  kind: Exclude<SkillMarketplaceSourceKind, 'official'>
}

const PRESET_SOURCES: readonly PresetSource[] = [
  { id: 'preset-skillhub', url: 'https://api.skillhub.cn', kind: 'skillhub' },
  { id: 'preset-skills-sh', url: 'https://skills.sh', kind: 'skills-sh' },
  {
    id: 'preset-specialist-json',
    url: 'https://statics.aipoch.com/open-science/specialist-marketplace/v1/marketplace.json',
    kind: 'openscience-specialist-json'
  }
]

const KIND_LABELS = {
  official: 'Official',
  github: 'GitHub repository',
  'openscience-skill-json': 'Skill Marketplace JSON',
  'openscience-specialist-json': 'Specialist Marketplace JSON',
  skillhub: 'SkillHub registry',
  'skills-sh': 'skills.sh registry'
} as const satisfies Record<SkillMarketplaceSourceKind, string>

const sourceErrorMessage = (error: unknown, fallback: string): string => {
  if (!(error instanceof Error) || !error.message.trim()) return fallback
  return error.message
    .replace(/^Error invoking remote method '[^']*':\s*/, '')
    .replace(/^Error:\s*/, '')
}

type SkillMarketplaceSourcesDialogProps = {
  open: boolean
  sources: readonly SkillMarketplaceSourceView[]
  activeSourceId: string
  sourcesError?: string
  onClose: () => void
  onSelectSource: (sourceId: string) => void
  onSourcesChanged: (selectSourceId?: string) => void | Promise<void>
  returnFocusTo?: React.RefObject<HTMLElement | null>
}

export function SkillMarketplaceSourcesDialog({
  open,
  sources,
  activeSourceId,
  sourcesError,
  onClose,
  onSelectSource,
  onSourcesChanged,
  returnFocusTo
}: SkillMarketplaceSourcesDialogProps): React.JSX.Element {
  const { t } = useTranslation()
  const [formOpen, setFormOpen] = useState(false)
  const [sourceUrl, setSourceUrl] = useState('')
  const [authToken, setAuthToken] = useState('')
  const [customName, setCustomName] = useState('')
  const [candidate, setCandidate] = useState<SkillMarketplaceSourceCandidate>()
  const [busy, setBusy] = useState<'inspect' | 'add'>()
  const [formError, setFormError] = useState<string>()
  const [pendingRemoval, setPendingRemoval] = useState<SkillMarketplaceSourceView>()
  const [removalBusy, setRemovalBusy] = useState(false)
  const [removalError, setRemovalError] = useState<string>()
  const inputRef = useRef<HTMLInputElement>(null)
  const addTriggerRef = useRef<HTMLButtonElement>(null)
  const inspectEpoch = useRef(0)

  const resetForm = (): void => {
    ++inspectEpoch.current
    setFormOpen(false)
    setSourceUrl('')
    setAuthToken('')
    setCustomName('')
    setCandidate(undefined)
    setFormError(undefined)
  }

  const inspectUrl = async (urlToInspect: string): Promise<void> => {
    const trimmed = urlToInspect.trim()
    if (!trimmed || busy) return
    const epoch = ++inspectEpoch.current
    setBusy('inspect')
    setFormError(undefined)
    setCandidate(undefined)
    try {
      const inspected = await window.api.settings.inspectSkillMarketplaceSource({
        url: trimmed,
        ...(authToken.trim() ? { authToken: authToken.trim() } : {})
      })
      if (epoch !== inspectEpoch.current) return
      setCandidate(inspected)
      setCustomName(inspected.name)
    } catch (error) {
      if (epoch !== inspectEpoch.current) return
      setFormError(sourceErrorMessage(error, t('Could not inspect this Marketplace source.')))
    } finally {
      if (epoch === inspectEpoch.current) setBusy(undefined)
    }
  }

  const submitCandidate = async (): Promise<void> => {
    if (!candidate || busy) return
    setBusy('add')
    setFormError(undefined)
    try {
      const added = await window.api.settings.addSkillMarketplaceSource({
        candidateToken: candidate.candidateToken,
        ...(customName.trim() ? { name: customName.trim() } : {})
      })
      resetForm()
      await onSourcesChanged(added.id)
      onClose()
    } catch (error) {
      setFormError(sourceErrorMessage(error, t('Could not add this Marketplace source.')))
    } finally {
      setBusy(undefined)
    }
  }

  const confirmRemove = async (source: SkillMarketplaceSourceView): Promise<void> => {
    if (removalBusy) return
    setRemovalBusy(true)
    setRemovalError(undefined)
    try {
      await window.api.settings.removeSkillMarketplaceSource({ sourceId: source.id })
      setPendingRemoval(undefined)
      const fallbackId =
        activeSourceId === source.id ? OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID : undefined
      await onSourcesChanged(fallbackId)
    } catch (error) {
      setRemovalError(sourceErrorMessage(error, t('Could not remove this Marketplace source.')))
    } finally {
      setRemovalBusy(false)
    }
  }

  const configuredUrls = new Set(
    sources.map((source) => source.url.replace(/\/+$/, '').toLowerCase())
  )
  const availablePresets = PRESET_SOURCES.filter(
    (preset) => !configuredUrls.has(preset.url.replace(/\/+$/, '').toLowerCase())
  )

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy && !removalBusy) {
          resetForm()
          setPendingRemoval(undefined)
          setRemovalError(undefined)
          onClose()
        }
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={dialogOverlayClassName} />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed inset-y-0 right-0 z-50 flex w-full flex-col border-l border-border bg-card text-foreground shadow-dialog outline-none sm:w-[min(38rem,calc(100vw-4rem))] data-[state=closed]:pointer-events-none data-[state=open]:animate-in data-[state=open]:slide-in-from-right data-[state=closed]:animate-out data-[state=closed]:slide-out-to-right motion-reduce:animate-none"
          onCloseAutoFocus={(event) => {
            if (returnFocusTo?.current?.isConnected) {
              event.preventDefault()
              returnFocusTo.current.focus({ preventScroll: true })
            }
          }}
        >
          <TooltipProvider delayDuration={200}>
            <div className="flex min-h-14 shrink-0 items-center gap-3 border-b border-border px-5">
              <Dialog.Title className="min-w-0 flex-1 text-sm font-semibold">
                {t('Marketplace sources')}
              </Dialog.Title>
              <Dialog.Close asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('Close')}
                  disabled={Boolean(busy) || removalBusy}
                >
                  <X className="size-4" aria-hidden="true" />
                </Button>
              </Dialog.Close>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-5">
              <div className="mb-2 flex items-center justify-between gap-3">
                <h3 className="text-sm font-medium">{t('Configured sources')}</h3>
                <Button
                  ref={addTriggerRef}
                  variant="outline"
                  size="sm"
                  disabled={Boolean(busy) || removalBusy}
                  onClick={() => {
                    setFormError(undefined)
                    setCandidate(undefined)
                    setFormOpen(true)
                  }}
                >
                  <Plus className="size-4" aria-hidden="true" />
                  {t('Add source')}
                </Button>
              </div>
              {sourcesError ? (
                <Alert level="warning" role="alert" className="mt-2" description={sourcesError} />
              ) : null}
              <ul className="mt-2 divide-y divide-border">
                {sources.map((source) => {
                  const isActive = source.id === activeSourceId
                  return (
                    <li key={source.id} className="flex min-h-14 items-start gap-3 py-3">
                      <Globe
                        className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="break-words text-sm font-medium text-foreground">
                            {source.name}
                          </p>
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                            {t(KIND_LABELS[source.kind])}
                          </span>
                        </div>
                        <p className="mt-1 break-all text-xs text-muted-foreground">{source.url}</p>
                        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                          <span
                            className={
                              source.trust === 'official' || source.trust === 'verified'
                                ? 'inline-flex items-center gap-1 text-primary'
                                : undefined
                            }
                          >
                            {source.trust === 'official' ? (
                              <BadgeCheck className="size-3.5" aria-hidden="true" />
                            ) : source.trust === 'verified' ? (
                              <ShieldCheck className="size-3.5" aria-hidden="true" />
                            ) : null}
                            {source.trust === 'official'
                              ? t('Official')
                              : source.trust === 'verified'
                                ? t('Verified signature')
                                : t('User-added source')}
                          </span>
                          {source.ref ? (
                            <span className="min-w-0 break-all">
                              {t('Branch or tag')}: {source.ref}
                            </span>
                          ) : null}
                          {source.subpath ? (
                            <span className="min-w-0 break-all">
                              {t('Subpath')}: {source.subpath}
                            </span>
                          ) : null}
                          {source.hasAuthToken ? (
                            <span className="inline-flex items-center gap-1">
                              <KeyRound className="size-3" aria-hidden="true" />
                              {t('API token configured')}
                            </span>
                          ) : null}
                        </div>
                        {source.keyFingerprint ? (
                          <p className="mt-1 break-all font-mono text-[11px] text-muted-foreground">
                            {t('Signing key fingerprint: {{fingerprint}}', {
                              fingerprint: source.keyFingerprint
                            })}
                          </p>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {!isActive ? (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={Boolean(busy) || removalBusy}
                            onClick={() => {
                              onSelectSource(source.id)
                              resetForm()
                              onClose()
                            }}
                          >
                            {t('Switch')}
                          </Button>
                        ) : null}
                        {source.removable ? (
                          <SettingsIconAction
                            label={t('Remove {{name}}', { name: source.name })}
                            icon={Trash2}
                            danger
                            disabled={Boolean(busy) || removalBusy}
                            onClick={() => {
                              setRemovalError(undefined)
                              setPendingRemoval(source)
                            }}
                          />
                        ) : null}
                      </div>
                    </li>
                  )
                })}
              </ul>

              {availablePresets.length > 0 ? (
                <section className="mt-5 border-t border-border pt-4">
                  <h3 className="text-xs font-medium text-muted-foreground">
                    {t('Recommended sources')}
                  </h3>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {availablePresets.map((preset) => (
                      <Button
                        key={preset.id}
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={Boolean(busy) || removalBusy}
                        onClick={() => {
                          setFormOpen(true)
                          setSourceUrl(preset.url)
                          setCandidate(undefined)
                          setFormError(undefined)
                          void inspectUrl(preset.url)
                        }}
                      >
                        <Plus className="size-3.5" aria-hidden="true" />
                        {t(KIND_LABELS[preset.kind])}
                      </Button>
                    ))}
                  </div>
                </section>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center justify-end gap-3 border-t border-border px-5 py-3">
              <Dialog.Close asChild>
                <Button
                  variant="outline"
                  className="ml-auto"
                  disabled={Boolean(busy) || removalBusy}
                >
                  {t('Close')}
                </Button>
              </Dialog.Close>
            </div>
            <Dialog.Root
              open={formOpen}
              onOpenChange={(nextOpen) => {
                if (!nextOpen && !busy) resetForm()
              }}
            >
              <Dialog.Portal>
                <Dialog.Overlay className={dialogOverlayClassName} />
                <Dialog.Content
                  aria-describedby={undefined}
                  data-slot="skill-marketplace-add-source-dialog"
                  className={dialogPanelClassName(
                    'flex w-[min(540px,calc(100vw-2rem))] flex-col p-0'
                  )}
                  onOpenAutoFocus={(event) => {
                    event.preventDefault()
                    inputRef.current?.focus()
                  }}
                  onCloseAutoFocus={(event) => {
                    if (addTriggerRef.current?.isConnected) {
                      event.preventDefault()
                      addTriggerRef.current.focus({ preventScroll: true })
                    }
                  }}
                  onEscapeKeyDown={(event) => {
                    if (busy) event.preventDefault()
                  }}
                  onInteractOutside={(event) => {
                    if (busy) event.preventDefault()
                  }}
                >
                  <div className={dialogHeaderClassName}>
                    <Dialog.Title className={dialogTitleClassName}>{t('Add source')}</Dialog.Title>
                    <Dialog.Close asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t('Close')}
                        className={dialogCloseButtonClassName}
                        disabled={Boolean(busy)}
                      >
                        <X className="size-4" aria-hidden="true" />
                      </Button>
                    </Dialog.Close>
                  </div>
                  <div
                    className={cn(
                      dialogBodyClassName,
                      'min-h-0 flex-1 overflow-y-auto overscroll-contain'
                    )}
                  >
                    <form
                      id="skill-marketplace-source-form"
                      aria-label={t('Add source')}
                      onSubmit={(event) => {
                        event.preventDefault()
                        if (busy) return
                        if (candidate) void submitCandidate()
                        else void inspectUrl(sourceUrl)
                      }}
                    >
                      <label
                        htmlFor="skill-marketplace-source-url"
                        className={dialogFormLabelClassName}
                      >
                        {t('Source URL')}
                      </label>
                      <Input
                        ref={inputRef}
                        id="skill-marketplace-source-url"
                        type="text"
                        required
                        aria-describedby="skill-marketplace-source-help"
                        value={sourceUrl}
                        onChange={(event) => {
                          ++inspectEpoch.current
                          setCandidate(undefined)
                          setFormError(undefined)
                          setSourceUrl(event.target.value)
                        }}
                        placeholder={t(
                          'Enter a GitHub repository, SkillHub, skills.sh, or Marketplace JSON URL.'
                        )}
                        disabled={Boolean(busy)}
                      />
                      <p
                        id="skill-marketplace-source-help"
                        className={cn(dialogFormHelpClassName, 'mt-2 mb-0 text-muted-foreground')}
                      >
                        {t(
                          'Supports GitHub repositories (owner/repo or URL), SkillHub, skills.sh, and Open-Science Skill or Specialist Marketplace JSON URLs.'
                        )}
                      </p>

                      {availablePresets.length > 0 && !candidate ? (
                        <div className="mt-3">
                          <p className="text-xs font-medium text-muted-foreground">
                            {t('Recommended sources')}
                          </p>
                          <div className="mt-1.5 flex flex-wrap gap-1.5">
                            {availablePresets.map((preset) => (
                              <Button
                                key={preset.id}
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={Boolean(busy)}
                                onClick={() => {
                                  setSourceUrl(preset.url)
                                  setCandidate(undefined)
                                  setFormError(undefined)
                                  void inspectUrl(preset.url)
                                }}
                              >
                                <Plus className="size-3.5" aria-hidden="true" />
                                {t(KIND_LABELS[preset.kind])}
                              </Button>
                            ))}
                          </div>
                        </div>
                      ) : null}

                      <details className="mt-3 text-xs">
                        <summary className="cursor-pointer select-none text-muted-foreground hover:text-foreground">
                          {t('Optional API token')}
                        </summary>
                        <div className="mt-2">
                          <Input
                            type="password"
                            autoComplete="off"
                            aria-label={t('Optional API token')}
                            value={authToken}
                            onChange={(event) => {
                              ++inspectEpoch.current
                              setCandidate(undefined)
                              setAuthToken(event.target.value)
                            }}
                            placeholder={t('Optional API token for authenticated registries')}
                            disabled={Boolean(busy)}
                          />
                        </div>
                      </details>

                      {candidate ? (
                        <section
                          className="mt-4 space-y-3 rounded-lg border border-border p-4"
                          aria-label={candidate.name}
                        >
                          <div className="flex items-start gap-2">
                            <ShieldCheck
                              className="mt-0.5 size-4 shrink-0 text-primary"
                              aria-hidden="true"
                            />
                            <div className="min-w-0 flex-1 space-y-2">
                              <label
                                htmlFor="skill-marketplace-source-name"
                                className="block text-xs font-medium text-muted-foreground"
                              >
                                {t('Display name')}
                              </label>
                              <Input
                                id="skill-marketplace-source-name"
                                type="text"
                                value={customName}
                                onChange={(event) => setCustomName(event.target.value)}
                                placeholder={t('Optional custom name')}
                                disabled={Boolean(busy)}
                              />
                            </div>
                          </div>
                          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs">
                            <dt className="text-muted-foreground">{t('Source type')}</dt>
                            <dd>{t(KIND_LABELS[candidate.kind])}</dd>
                            <dt className="text-muted-foreground">{t('Source URL')}</dt>
                            <dd className="break-all">{candidate.url}</dd>
                            {candidate.ref ? (
                              <>
                                <dt className="text-muted-foreground">{t('Branch or tag')}</dt>
                                <dd className="break-all">{candidate.ref}</dd>
                              </>
                            ) : null}
                            {candidate.subpath ? (
                              <>
                                <dt className="text-muted-foreground">{t('Subpath')}</dt>
                                <dd className="break-all">{candidate.subpath}</dd>
                              </>
                            ) : null}
                            {candidate.skillCount !== undefined ? (
                              <>
                                <dt className="text-muted-foreground">{t('Skills')}</dt>
                                <dd>{t('Skills: {{total}}', { total: candidate.skillCount })}</dd>
                              </>
                            ) : null}
                          </dl>
                          {candidate.keyFingerprint ? (
                            <p className="break-all font-mono text-[11px] text-muted-foreground">
                              {t('Signing key fingerprint: {{fingerprint}}', {
                                fingerprint: candidate.keyFingerprint
                              })}
                            </p>
                          ) : null}
                          <p className="text-xs text-muted-foreground">
                            {t(
                              'Installed Skills can change Agent behavior. Only trust sources you recognize.'
                            )}
                          </p>
                        </section>
                      ) : null}
                    </form>

                    {formError ? (
                      <Alert
                        level="warning"
                        variant="inline"
                        role="alert"
                        className="mt-4"
                        description={formError}
                      />
                    ) : null}
                  </div>
                  <div className={dialogFooterClassName}>
                    <Button
                      type="button"
                      variant="ghost"
                      className={dialogCancelButtonClassName}
                      disabled={Boolean(busy)}
                      onClick={resetForm}
                    >
                      {t('Cancel', { ns: 'common' })}
                    </Button>
                    <Button
                      type="submit"
                      form="skill-marketplace-source-form"
                      disabled={Boolean(busy) || !sourceUrl.trim()}
                      aria-busy={Boolean(busy)}
                    >
                      {busy ? (
                        <Loader2
                          className="size-4 animate-spin motion-reduce:animate-none"
                          aria-hidden="true"
                        />
                      ) : null}
                      {busy === 'inspect'
                        ? t('Inspecting…')
                        : busy === 'add'
                          ? t('Adding…')
                          : candidate
                            ? t('Trust and add source')
                            : t('Inspect source')}
                    </Button>
                  </div>
                </Dialog.Content>
              </Dialog.Portal>
            </Dialog.Root>
            <AlertDialog.Root
              open={pendingRemoval !== undefined}
              onOpenChange={(nextOpen) => {
                if (!nextOpen && !removalBusy) setPendingRemoval(undefined)
              }}
            >
              <AlertDialog.Portal>
                <AlertDialog.Overlay className={dialogOverlayClassName} />
                <AlertDialog.Content
                  className={dialogPanelClassName('w-[min(520px,calc(100vw-2rem))] p-0')}
                >
                  <div className={dialogHeaderClassName}>
                    <AlertDialog.Title className={dialogTitleClassName}>
                      {t('Remove “{{name}}”?', { name: pendingRemoval?.name ?? '' })}
                    </AlertDialog.Title>
                    <AlertDialog.Cancel asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t('Close')}
                        className={dialogCloseButtonClassName}
                        disabled={removalBusy}
                      >
                        <X className="size-4" aria-hidden="true" />
                      </Button>
                    </AlertDialog.Cancel>
                  </div>
                  <div className={dialogBodyClassName}>
                    <AlertDialog.Description className={dialogDescriptionClassName}>
                      {t(
                        'The source and its cached listings will be removed. Already installed Skills will remain installed.'
                      )}
                    </AlertDialog.Description>
                    {removalError ? (
                      <Alert
                        level="warning"
                        variant="inline"
                        role="alert"
                        className="mt-4"
                        description={removalError}
                      />
                    ) : null}
                  </div>
                  <div className={dialogFooterClassName}>
                    <AlertDialog.Cancel asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        className={dialogCancelButtonClassName}
                        disabled={removalBusy}
                      >
                        {t('Cancel', { ns: 'common' })}
                      </Button>
                    </AlertDialog.Cancel>
                    <Button
                      type="button"
                      variant="destructive"
                      disabled={removalBusy || !pendingRemoval}
                      aria-busy={removalBusy}
                      onClick={() => {
                        if (pendingRemoval) void confirmRemove(pendingRemoval)
                      }}
                    >
                      {removalBusy ? (
                        <Loader2
                          className="size-4 animate-spin motion-reduce:animate-none"
                          aria-hidden="true"
                        />
                      ) : null}
                      {removalBusy ? t('Removing…') : t('Remove source')}
                    </Button>
                  </div>
                </AlertDialog.Content>
              </AlertDialog.Portal>
            </AlertDialog.Root>
          </TooltipProvider>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
