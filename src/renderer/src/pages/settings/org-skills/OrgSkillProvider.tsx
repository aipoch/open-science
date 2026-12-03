import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, CheckCircle2, Copy, LoaderCircle, Package, ShieldAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import * as Dialog from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { ErrorNotice } from '@/components/error-notice'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { dialogOverlayClassName, dialogPanelClassName } from '@/components/ui/dialog-chrome'
import { useSettingsStore } from '@/stores/settings-store'
import { formatPackageBytes } from '../../../../../shared/session-package'
import {
  isNewerOrgSkillVersion,
  orgSkillCategoryLabel,
  orgSkillPublishCategories,
  orgSkillPublishFields,
  orgSkillVersion,
  type OrgSkillCategory,
  type OrgSkillLocal,
  type OrgSkillPrepared,
  type OrgSkillStatus,
  type OrgSkillsResponse,
  type OrgSkillsResult
} from '../../../../../shared/org-skills'
import {
  OrgSkillContext,
  useOrgSkillApi,
  useOrgSkillConnection,
  useOrgSkillContext
} from './org-skill-api'

type Failure = Extract<OrgSkillsResult<unknown>, { ok: false }>
const DEFAULT_CATEGORY = '\0default'

export function OrgSkillErrorNotice({
  error
}: {
  error: Extract<OrgSkillsResult<unknown>, { ok: false }>
}): React.JSX.Element {
  const { t } = useTranslation()
  let title: string
  switch (error.error) {
    case 'name-taken':
      title = t('This Skill name is already used by {{author}} (share code {{code}}).', {
        author: error.owner || t('Unknown'),
        code: error.code || t('Unknown')
      })
      break
    case 'version-changed':
      title = t(
        'The Skill or its Specialist dependencies changed. Refresh and review the changes again.'
      )
      break
    case 'version-not-newer':
      title = t('Enter a version higher than the current version.')
      break
    case 'source-conflict':
      title = t(
        'Uninstall the local Skill before installing this organization version. Remove any Specialist references first.'
      )
      break
    case 'builtin':
      title = t('A built-in Skill uses this name and cannot be replaced.')
      break
    case 'package-limit':
      title = t('The Skill package exceeds the size, file count, or folder depth limit.')
      break
    case 'package-invalid':
      title = t('The Skill package is invalid.')
      break
    case 'integrity':
      title = t('The downloaded Skill package could not be verified.')
      break
    case 'cancelled':
    case 'network':
    case 'timeout':
      title = t(
        'The request was interrupted. Refresh the organization market to confirm the current version.'
      )
      break
    case 'storage':
      title = t('Organization storage is unavailable.')
      break
    case 'upload-busy':
      title = t('Another Skill transfer is in progress. Try again shortly.')
      break
    case 'review-required':
      title = t('Review the local changes before replacing this Skill.')
      break
    case 'hidden-files': {
      const files = error.files ?? []
      const preview = files.slice(0, 5).join(', ')
      const list = files.length > 5 ? `${preview}…` : preview
      title = t('Move or remove hidden files before replacing this Skill: {{files}}.', {
        files: list
      })
      break
    }
    default:
      title = t('Could not complete the organization Skill request.')
  }
  return <ErrorNotice role="alert" tone="amber" title={title} />
}

export function OrgSkillCopyCode({ code }: { code: string }): React.JSX.Element {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-border/70 bg-muted/50 px-2 font-mono text-[11px] font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      title={t('Copy share code')}
      aria-label={t('Copy share code {{code}}', { code })}
      onClick={(event) => {
        event.stopPropagation()
        void navigator.clipboard
          ?.writeText(code)
          .then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1800)
          })
          .catch(() => undefined)
      }}
    >
      {copied ? (
        <Check className="size-3 text-status-success" aria-hidden="true" />
      ) : (
        <Copy className="size-3 text-muted-foreground" aria-hidden="true" />
      )}
      <span>{copied ? t('Copied') : code}</span>
    </button>
  )
}

export function OrgSkillScriptNotice(): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div className="flex items-start gap-2 rounded-lg border border-status-warning/30 bg-status-warning/10 px-3 py-2 text-xs leading-5 text-status-warning">
      <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <p>{t('This Skill contains scripts. Installation does not run them.')}</p>
    </div>
  )
}

export function OrgSkillStatusText({
  status,
  detail,
  own
}: {
  status?: OrgSkillStatus
  detail?: boolean
  own?: boolean
}): React.JSX.Element | null {
  const { t } = useTranslation()
  if (!status || status.kind === 'available') return null
  switch (status.kind) {
    case 'builtin':
      return (
        <span className="text-muted-foreground">
          {t('A built-in Skill uses this name and cannot be replaced.')}
        </span>
      )
    case 'source-conflict':
      return (
        <span className="font-medium text-status-warning">
          {detail
            ? t(
                'Uninstall the local Skill before installing this organization version. Remove any Specialist references first.'
              )
            : t('Source conflict')}
        </span>
      )
    case 'personal':
      return (
        <span className="text-muted-foreground">
          {t('You shared this Skill from your local personal copy.')}
        </span>
      )
    case 'local-conflict': {
      const source =
        status.localSource === 'official'
          ? t('Official')
          : status.localSource === 'github'
            ? 'GitHub'
            : status.localSource === 'personal'
              ? t('Personal')
              : t('Imported')
      return (
        <span className="font-medium text-status-warning">
          {detail
            ? t(
                'A local Skill from {{source}} uses this name. Installing the organization version will replace its files.',
                { source }
              )
            : t('Local conflict')}
        </span>
      )
    }
    case 'modified':
      return (
        <span className="font-medium text-status-warning">
          {detail
            ? t('This Skill has local changes. Updating will replace them.')
            : t('Local conflict')}
        </span>
      )
    case 'update':
      return (
        <span className="font-medium text-primary">
          {status.installedVersion
            ? t('Update available (v{{from}} → v{{to}})', {
                from: status.installedVersion,
                to: status.offeredVersion
              })
            : status.offeredVersion
              ? `${t('Update available')} (v${status.offeredVersion})`
              : t('Update available')}
        </span>
      )
    case 'removed':
      return (
        <span className="text-muted-foreground">{t('Removed from the organization market')}</span>
      )
    case 'installed':
      return (
        <span className="text-muted-foreground">
          {own || status.localSource === 'personal'
            ? `${t('Installed')} / ${t('Personal')}`
            : t('Installed')}
        </span>
      )
  }
}

export function OrgSkillProvider({
  active,
  children
}: {
  active: boolean
  children: ReactNode
}): React.JSX.Element {
  const connection = useOrgSkillConnection()
  const api = useOrgSkillApi()
  const skills = useSettingsStore((state) => state.skills)
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision((value) => value + 1), [])
  const scope = active ? connection : undefined
  const [previousScope, setPreviousScope] = useState(scope)
  const [local, setLocal] = useState<Record<string, OrgSkillLocal>>()
  const [share, setShare] = useState<string>()
  const nextMarketIntentKey = useRef(0)
  const [marketIntent, setMarketIntent] = useState<{ key: number; skillId?: string }>()
  if (scope !== previousScope) {
    setPreviousScope(scope)
    setLocal(undefined)
    setShare(undefined)
    setMarketIntent(undefined)
  }
  useEffect(() => {
    if (!scope) return
    let current = true
    void api({ action: 'local' })
      .then((response) => {
        if (current && response.ok) setLocal(response.value)
      })
      .catch(() => undefined)
    return () => {
      current = false
    }
  }, [api, scope, revision, skills])
  const openShare = useCallback(
    (id: string) => {
      if (scope) setShare(id)
    },
    [scope]
  )
  const openOrganizationMarket = useCallback(
    (skillId?: string) => {
      if (scope) setMarketIntent({ key: ++nextMarketIntentKey.current, skillId })
    },
    [scope]
  )
  const clearMarketIntent = useCallback(() => setMarketIntent(undefined), [])
  const updateCount = Object.values(local ?? {}).filter(
    (entry) => entry.status?.kind === 'update'
  ).length
  return (
    <OrgSkillContext.Provider
      value={{
        local,
        updateCount,
        openShare,
        marketIntent,
        openOrganizationMarket,
        clearMarketIntent,
        refresh,
        revision
      }}
    >
      {children}
      {scope && share ? (
        <OrgSkillShareDialog
          key={share}
          localId={share}
          onClose={() => setShare(undefined)}
          onPublished={refresh}
        />
      ) : null}
    </OrgSkillContext.Provider>
  )
}

export function OrgSkillShareButton({ id }: { id: string }): React.JSX.Element | null {
  const { t } = useTranslation()
  const { local, openShare } = useOrgSkillContext()
  const share = local?.[id]?.share
  return share ? (
    <Button variant="outline" onClick={() => openShare?.(id)}>
      {share === 'update' ? t('Update in organization') : t('Share to organization')}
    </Button>
  ) : null
}

export function OrgSkillUpdateBadge({
  compact = false
}: {
  compact?: boolean
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const { updateCount = 0 } = useOrgSkillContext()
  if (updateCount <= 0) return null
  if (compact) {
    return (
      <span
        aria-label={t('Updates available')}
        title={t('Updates available')}
        className="size-2 shrink-0 rounded-full bg-primary"
      />
    )
  }
  return (
    <span
      aria-label={t('Updates available')}
      title={t('Updates available')}
      className="ml-auto inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary/15 px-1 text-[11px] font-semibold tabular-nums text-primary"
    >
      {updateCount}
    </span>
  )
}

export function OrgSkillShareDialog({
  localId,
  onPublished,
  onClose
}: {
  localId: string
  onPublished: () => void
  onClose: () => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const [data, setData] = useState<OrgSkillPrepared>()
  const [categories, setCategories] = useState<OrgSkillCategory[]>()
  const [error, setError] = useState<Failure>()
  const [revision, setRevision] = useState(0)
  const [displayName, setDisplayName] = useState('')
  const [description, setDescription] = useState('')
  const [category, setCategory] = useState('')
  const [version, setVersion] = useState('')
  const [changelog, setChangelog] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [pending, setPending] = useState(false)
  const [progress, setProgress] = useState<OrgSkillsResponse['progress']>(null)
  const [published, setPublished] = useState<OrgSkillsResponse['publish']>()
  const active = useRef(false)
  const api = useOrgSkillApi()
  useEffect(() => {
    active.current = true
    let current = true
    let token: string | undefined
    void Promise.all([
      api({ action: 'prepare', localId }).then((result) => {
        if (result.ok) {
          token = result.value.token
          if (!current) void api({ action: 'cancel', token }).catch(() => undefined)
        }
        return result
      }),
      api({ action: 'categories' })
    ])
      .then(([prepared, dictionary]) => {
        if (!current) return
        if (!prepared.ok) return setError(prepared)
        if (!dictionary.ok) return setError(dictionary)
        const { existing } = prepared.value
        const [major, minor, patch] = existing?.version.split('.').map(Number) ?? [1, 0, -1]
        setData(prepared.value)
        setCategories(dictionary.value)
        setDisplayName(
          existing?.display_name ?? Array.from(prepared.value.displayName).slice(0, 200).join('')
        )
        setDescription(existing?.description ?? prepared.value.description)
        setCategory(
          existing?.category ??
            dictionary.value.find((item) => item.is_default && item.enabled)?.value ??
            ''
        )
        setVersion(patch < 999_999_999 ? `${major}.${minor}.${patch + 1}` : '')
        setChangelog('')
      })
      .catch(() => {
        if (current) setError({ ok: false, error: 'unknown' })
      })
    return () => {
      current = false
      active.current = false
      if (token) void api({ action: 'cancel', token }).catch(() => undefined)
    }
  }, [api, localId, revision])
  useEffect(() => {
    if (!data || !pending) return
    let current = true
    const timer = setInterval(() => {
      void api({ action: 'progress', token: data.token })
        .then((result) => {
          if (current && result.ok && result.value) setProgress(result.value)
        })
        .catch(() => undefined)
    }, 200)
    return () => {
      current = false
      clearInterval(timer)
    }
  }, [api, data, pending])

  const existing = data?.existing
  const taken = existing && !existing.can_update
  const blocked: Failure | undefined = taken
    ? { ok: false, error: 'name-taken', owner: existing.owner.display_name, code: existing.code }
    : undefined
  const fields = orgSkillPublishFields.safeParse({
    display_name: displayName,
    description,
    version,
    category,
    changelog
  })
  const displayNameError = !displayName.trim()
    ? t('Enter a display name.')
    : Array.from(displayName).length > 200
      ? t('Display name must be 200 characters or fewer.')
      : undefined
  const versionFormatInvalid = !orgSkillVersion.safeParse(version).success
  const versionNotNewer = Boolean(
    !versionFormatInvalid && existing && !isNewerOrgSkillVersion(version, existing.version)
  )
  const versionError = versionFormatInvalid
    ? t('Use a three-part version such as 1.0.0.')
    : versionNotNewer
      ? t('Enter a version higher than the current version.')
      : undefined
  const versionInvalid = Boolean(versionError)
  const descriptionTooLong = Array.from(description).length > 4000
  const changelogTooLong = Array.from(changelog).length > 1000
  const progressPercent =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.sent / progress.total) * 100))
      : 0
  const submit = async (): Promise<void> => {
    if (!data || !confirmed || pending || taken || !fields.success || versionInvalid) return
    setError(undefined)
    setPending(true)
    setProgress({ sent: 0, total: data.sizeBytes })
    try {
      const result = await api({
        action: 'publish',
        token: data.token,
        fields: fields.data,
        confirmed: true
      })
      if (!active.current) return
      if (result.ok) {
        setPublished(result.value)
        onPublished()
      } else setError(result)
    } catch {
      if (active.current) setError({ ok: false, error: 'unknown' })
    } finally {
      if (active.current) setPending(false)
    }
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={dialogOverlayClassName} />
        <Dialog.Content
          className={dialogPanelClassName(
            'flex max-h-[88vh] w-[min(36rem,calc(100vw-2rem))] flex-col overflow-hidden p-0'
          )}
        >
          <div className="border-b border-border/70 px-5 py-4">
            <Dialog.Title className="text-base font-semibold text-foreground">
              {existing?.can_update ? t('Update in organization') : t('Share to organization')}
            </Dialog.Title>
            <Dialog.Description className="mt-1 text-sm text-muted-foreground">
              {t('Members of your organization can find and install this Skill.')}
            </Dialog.Description>
          </div>
          {published ? (
            <>
              <div className="space-y-4 px-5 py-5">
                <div className="flex items-start gap-3 rounded-xl border border-status-success/30 bg-status-success/10 p-4">
                  <CheckCircle2
                    className="mt-0.5 size-5 shrink-0 text-status-success"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 space-y-2">
                    <p role="status" className="text-sm font-medium text-foreground">
                      {t('Published {{name}} v{{version}}.', {
                        name: published.skill.display_name,
                        version: published.skill.version
                      })}
                    </p>
                    <OrgSkillCopyCode code={published.skill.code} />
                  </div>
                </div>
                {published.receiptRefreshFailed ? (
                  <ErrorNotice
                    role="alert"
                    tone="amber"
                    title={t(
                      'Published successfully. The local installation receipt could not be refreshed.'
                    )}
                  />
                ) : null}
              </div>
              <div className="flex justify-end border-t border-border/70 px-5 py-3.5">
                <Button onClick={onClose}>{t('Close')}</Button>
              </div>
            </>
          ) : (
            <form
              className="flex min-h-0 flex-1 flex-col"
              onSubmit={(event) => {
                event.preventDefault()
                void submit()
              }}
            >
              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
                {!data && !error ? (
                  <div
                    role="status"
                    className="flex min-h-24 items-center justify-center gap-2 text-sm text-muted-foreground"
                  >
                    <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                    <span>{t('Preparing Skill package…')}</span>
                  </div>
                ) : null}
                {data ? (
                  <div className="space-y-2.5 rounded-xl border border-border/80 bg-muted/25 p-3.5 text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-mono text-xs font-medium text-foreground">
                        <Package className="size-3.5 text-muted-foreground" aria-hidden="true" />
                        {data.skillName}
                      </span>
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {t('{{count}} files', {
                          count: data.fileCount,
                          defaultValue_one: '{{count}} file'
                        })}{' '}
                        · {formatPackageBytes(data.sizeBytes)} · {t('Unpacked size')}{' '}
                        {formatPackageBytes(data.unpackedBytes)}
                      </span>
                    </div>
                    {existing ? (
                      <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2 text-xs text-muted-foreground">
                        <OrgSkillCopyCode code={existing.code} />
                        <span className="tabular-nums">v{existing.version}</span>
                        <span>·</span>
                        <span className="tabular-nums">
                          {new Date(existing.updated_at).toLocaleString(i18n.language)}
                        </span>
                      </div>
                    ) : null}
                    {data.hasScripts ? <OrgSkillScriptNotice /> : null}
                  </div>
                ) : null}
                {error ? <OrgSkillErrorNotice error={error} /> : null}
                {blocked ? <OrgSkillErrorNotice error={blocked} /> : null}
                {data && categories && !blocked ? (
                  <fieldset disabled={pending} className="space-y-3.5 disabled:opacity-70">
                    <label className="block space-y-1.5 text-sm">
                      <span className="text-xs font-medium text-foreground">
                        {t('Display name')}
                      </span>
                      <Input
                        value={displayName}
                        onChange={(event) => setDisplayName(event.target.value)}
                        required
                        aria-invalid={Boolean(displayNameError)}
                      />
                      {displayNameError ? (
                        <span role="alert" className="block text-xs text-status-failure">
                          {displayNameError}
                        </span>
                      ) : null}
                    </label>
                    <label className="block space-y-1.5 text-sm">
                      <span className="text-xs font-medium text-foreground">
                        {t('Description')}
                      </span>
                      <Textarea
                        value={description}
                        onChange={(event) => setDescription(event.target.value)}
                        rows={3}
                        aria-invalid={descriptionTooLong}
                      />
                      {descriptionTooLong ? (
                        <span role="alert" className="block text-xs text-status-failure">
                          {t('Description must be 4,000 characters or fewer.')}
                        </span>
                      ) : null}
                    </label>
                    <div className="grid grid-cols-2 gap-3">
                      <label className="block space-y-1.5 text-sm">
                        <span className="text-xs font-medium text-foreground">{t('Version')}</span>
                        <Input
                          value={version}
                          onChange={(event) => setVersion(event.target.value)}
                          placeholder="1.0.0"
                          required
                          aria-invalid={versionInvalid}
                        />
                        {versionError ? (
                          <span role="alert" className="block text-xs text-status-failure">
                            {versionError}
                          </span>
                        ) : null}
                      </label>
                      <label className="block space-y-1.5 text-sm">
                        <span className="text-xs font-medium text-foreground">{t('Category')}</span>
                        <Select
                          value={category || DEFAULT_CATEGORY}
                          disabled={pending}
                          onValueChange={(value) =>
                            setCategory(value === DEFAULT_CATEGORY ? '' : value)
                          }
                        >
                          <SelectTrigger aria-label={t('Category')} className="h-9 w-full">
                            <span className="truncate">
                              {category === ''
                                ? t('Organization default')
                                : (() => {
                                    const matched = categories.find(
                                      (item) => item.value === category
                                    )
                                    return matched
                                      ? orgSkillCategoryLabel(matched, i18n.language)
                                      : category
                                  })()}
                            </span>
                          </SelectTrigger>
                          <SelectContent>
                            {!existing ? (
                              <SelectItem value={DEFAULT_CATEGORY}>
                                {t('Organization default')}
                              </SelectItem>
                            ) : null}
                            {orgSkillPublishCategories(categories, existing?.category).map(
                              (item) => (
                                <SelectItem key={item.value} value={item.value}>
                                  {orgSkillCategoryLabel(item, i18n.language)}
                                </SelectItem>
                              )
                            )}
                            {existing &&
                            !categories.some((item) => item.value === existing.category) ? (
                              <SelectItem value={existing.category}>{existing.category}</SelectItem>
                            ) : null}
                          </SelectContent>
                        </Select>
                      </label>
                    </div>
                    {existing ? (
                      <label className="block space-y-1.5 text-sm">
                        <span className="text-xs font-medium text-foreground">
                          {t('Changelog')}
                        </span>
                        <Textarea
                          value={changelog}
                          onChange={(event) => setChangelog(event.target.value)}
                          rows={2}
                          aria-invalid={changelogTooLong}
                        />
                        {changelogTooLong ? (
                          <span role="alert" className="block text-xs text-status-failure">
                            {t('Changelog must be 1,000 characters or fewer.')}
                          </span>
                        ) : null}
                      </label>
                    ) : null}
                    <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border/80 bg-muted/25 p-3 text-xs leading-5 text-foreground transition-colors hover:bg-muted/40">
                      <input
                        type="checkbox"
                        className="mt-0.5 size-4 shrink-0 accent-primary"
                        checked={confirmed}
                        onChange={(event) => setConfirmed(event.target.checked)}
                      />
                      <span>
                        {t(
                          'I confirm this Skill can be shared within the organization and contains no credentials or sensitive information.'
                        )}
                      </span>
                    </label>
                  </fieldset>
                ) : null}
                {pending ? (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs text-muted-foreground">
                      <span>{t('Uploading Skill…')}</span>
                      <span className="tabular-nums">{progressPercent}%</span>
                    </div>
                    <div className="h-2 overflow-hidden rounded-full bg-muted">
                      <div
                        className="h-full rounded-full bg-primary transition-[width] duration-150"
                        style={{ width: `${progressPercent}%` }}
                      />
                    </div>
                    <progress
                      className="sr-only"
                      aria-label={t('Uploading Skill…')}
                      value={progress?.sent}
                      max={progress?.total}
                    />
                  </div>
                ) : null}
              </div>
              <div className="flex justify-end gap-2 border-t border-border/70 bg-card px-5 py-3.5">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    if (pending && data)
                      void api({ action: 'cancel', token: data.token }).catch(() => undefined)
                    else onClose()
                  }}
                >
                  {t('Cancel', { ns: 'common' })}
                </Button>
                {error &&
                (!data || ['version-changed', 'cancelled', 'name-taken'].includes(error.error)) ? (
                  <Button
                    type="button"
                    onClick={() => {
                      setError(undefined)
                      setData(undefined)
                      setCategories(undefined)
                      setConfirmed(false)
                      setRevision((value) => value + 1)
                    }}
                  >
                    {t('Refresh')}
                  </Button>
                ) : null}
                {data && !blocked ? (
                  <Button
                    type="submit"
                    disabled={
                      !confirmed ||
                      pending ||
                      !fields.success ||
                      versionInvalid ||
                      error?.error === 'version-changed'
                    }
                  >
                    {pending
                      ? t('Uploading Skill…')
                      : existing
                        ? t('Update in organization')
                        : t('Share to organization')}
                  </Button>
                ) : null}
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
