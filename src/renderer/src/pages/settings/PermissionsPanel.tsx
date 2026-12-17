import { Alert } from '@/components/ui/alert'
import { inlineNoticeClassName } from '@/components/ui/notice-chrome'
import { TooltipProvider } from '@/components/ui/tooltip'
import { AlertTriangle, Shield, ShieldAlert, ShieldCheck, X } from 'lucide-react'
import * as AlertDialog from '@/components/ui/alert-dialog'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { PermissionProfileId } from '../../../../shared/permission-profiles'
import type {
  PermissionGrantFamily,
  PermissionGrantSnapshot,
  PermissionGrantScope,
  PermissionGrantView
} from '../../../../shared/permission-grants'
import { Switch } from '@/components/ui/switch'
import { Button } from '@/components/ui/button'
import {
  dialogCancelButtonClassName,
  dialogCloseButtonClassName,
  dialogDescriptionClassName,
  dialogFooterClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select'
import { usePermissionGrantsStore } from '@/stores/permission-grants-store'
import { useSettingsStore } from '@/stores/settings-store'
import { cn } from '@/lib/utils'
import { RestoreDefaultPermissionsButton } from './RestoreDefaultPermissionsButton'
import { SettingsIconAction, SettingsRow, SettingsSection } from './SettingsLayout'

type ScopeFilter = 'all' | PermissionGrantScope['kind']

const FAMILY_DETAILS: ReadonlyArray<{
  id: PermissionGrantFamily
  title: string
  description: string
}> = [
  {
    id: 'registry_writes',
    title: 'Registry writes',
    description: 'Agent and skill registry changes that persist across sessions'
  },
  {
    id: 'local_compute',
    title: 'Local compute',
    description: 'Sandbox tools that run without preview'
  },
  {
    id: 'connectors',
    title: 'Connectors',
    description: 'Approved MCP connector tools and calls'
  },
  {
    id: 'file_operations',
    title: 'File operations',
    description: 'Approved reads, writes, moves, and deletions'
  },
  {
    id: 'skills',
    title: 'Skills',
    description: 'Skill invocation and package operations'
  },
  {
    id: 'built_in_tools',
    title: 'Built-in tools',
    description: 'Application-owned tools that do not belong to another family'
  }
]

const FILTER_LABELS: Record<ScopeFilter, string> = {
  all: 'All',
  global: 'Global',
  project: 'Project',
  session: 'Session'
}

const INCOMPLETE_STORE_LABELS: Record<PermissionGrantSnapshot['incompleteStores'][number], string> =
  {
    projects: 'Project names',
    sessions: 'Session names',
    connector_policy: 'Connector policy'
  }

// English source text for the permission modes. The strings stay here as literals so they read in
// the diff and the orphan guard can see them, but they travel to the Select as *data* rather than as
// JSX, so every read site below calls t() on them.
const PERMISSION_PROFILES: ReadonlyArray<{
  id: PermissionProfileId
  label: string
  description: string
  icon: typeof Shield
}> = [
  {
    id: 'ask',
    label: 'Ask for approval',
    description: 'Ask before file edits, commands, network, and MCP tools.',
    icon: Shield
  },
  {
    id: 'auto',
    label: 'Auto-approve edits',
    description:
      'Auto-approve workspace edits and supported Library workflows. Other tools follow their permission rules.',
    icon: ShieldCheck
  },
  {
    id: 'full',
    label: 'Full access',
    description: 'Run everything without prompts, including commands and network.',
    icon: ShieldAlert
  }
]

const permissionProfileLabel = (profile: PermissionProfileId): string =>
  PERMISSION_PROFILES.find((candidate) => candidate.id === profile)?.label ?? 'Ask for approval'

const permissionScopeLabel = (
  grant: PermissionGrantView,
  t: ReturnType<typeof useTranslation>['t']
): string => {
  if (grant.scopeKind === 'global') return t('Global')
  // Source compatibility for an older host. Current projections always supply scopeName.
  if (grant.scopeName === undefined) return grant.scopeLabel
  return grant.scopeKind === 'project'
    ? t('Project: {{name}}', { name: grant.scopeName ?? t('Unknown project') })
    : t('Session: {{name}}', { name: grant.scopeName ?? t('Unknown session') })
}

const PermissionRow = ({
  grant,
  onRevoke,
  onOpenConnector,
  onOpenSession
}: {
  grant: PermissionGrantView
  onRevoke: (grant: PermissionGrantView) => void
  onOpenConnector?: (serverId: string) => void
  onOpenSession?: (sessionId: string) => void
}): React.JSX.Element => {
  const { t, i18n } = useTranslation()
  const scopeLabel = permissionScopeLabel(grant, t)
  const connectorName =
    grant.connectorDisplayName && grant.connectorDisplayName !== grant.connectorServerId
      ? `${grant.connectorDisplayName} (${grant.connectorServerId})`
      : grant.connectorServerId
  const title = connectorName
    ? `${connectorName} / ${grant.connectorToolName ?? grant.capabilityLabel}`
    : t(grant.capabilityLabel)
  const qualifierLabel =
    grant.qualifierKind === 'any'
      ? t('Any call')
      : grant.qualifierKind === 'exact'
        ? t('Specific input')
        : grant.qualifierKind === 'command_group'
          ? t('Command group')
          : grant.qualifierLabel
  const summary = grant.approvalSummary ? t(grant.approvalSummary) : undefined
  const createdLabel =
    typeof grant.createdAt === 'number' && Number.isFinite(grant.createdAt)
      ? t('Added {{date}}', {
          date: new Intl.DateTimeFormat(i18n.language, {
            dateStyle: 'medium',
            timeStyle: 'medium'
          }).format(grant.createdAt)
        })
      : t('Added time unknown')
  const revokeName = [
    title,
    summary,
    scopeLabel,
    grant.qualifierKind === 'command_group' ? createdLabel : undefined
  ]
    .filter(Boolean)
    .join(' / ')
  const policyHint =
    grant.effectiveState === 'blocked_by_policy'
      ? t('Blocked in Connectors; this permission is currently inactive')
      : grant.effectiveState === 'covered_by_policy'
        ? t('Allowed by Connector policy even without this permission')
        : undefined
  const sessionId = grant.scopeKind === 'session' ? grant.sessionId : undefined
  const scopeClassName =
    'col-start-1 row-start-2 max-w-full justify-self-start truncate rounded-md bg-muted px-2 py-1 text-sm text-muted-foreground sm:col-start-2 sm:row-start-1 sm:max-w-80'

  return (
    <div
      data-slot="permission-row"
      className="group grid min-h-11 min-w-0 grid-cols-[minmax(0,1fr)_2rem] items-center gap-x-3 gap-y-1 rounded-lg px-2 py-1.5 transition-colors duration-150 motion-reduce:transition-none hover:bg-muted/45 focus-within:bg-muted/45 sm:grid-cols-[minmax(0,1fr)_auto_2rem]"
    >
      <div className="min-w-0">
        <div>
          {grant.connectorServerId && grant.effectiveState && onOpenConnector ? (
            <button
              type="button"
              className="rounded-sm text-left text-sm text-foreground underline-offset-2 hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
              aria-label={t('Open {{name}}', { name: title })}
              onClick={() => onOpenConnector(grant.connectorServerId!)}
            >
              {title}
            </button>
          ) : (
            <span className="text-sm text-foreground">{title}</span>
          )}
          {qualifierLabel ? (
            <span className="ml-2 text-sm text-muted-foreground">{qualifierLabel}</span>
          ) : null}
        </div>
        {grant.qualifierKind === 'command_group' ? (
          <p className="mt-0.5 text-xs text-muted-foreground">
            {summary ?? t('Command details unavailable for this permission')}
          </p>
        ) : null}
        <p className="mt-0.5 text-xs text-muted-foreground">{createdLabel}</p>
        {grant.coveredBy ? (
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t('Also allowed {{scope}}', {
              scope: grant.coveredBy === 'global' ? t('globally') : t('for this project')
            })}
          </p>
        ) : null}
        {policyHint ? (
          <button
            type="button"
            className="mt-0.5 block rounded-sm text-left text-xs text-muted-foreground underline-offset-2 outline-none transition-colors duration-150 motion-reduce:transition-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
            onClick={() =>
              grant.connectorServerId ? onOpenConnector?.(grant.connectorServerId) : undefined
            }
          >
            {policyHint}
          </button>
        ) : null}
      </div>
      {sessionId && onOpenSession ? (
        <button
          type="button"
          title={scopeLabel}
          aria-label={t('Open {{scope}}', { scope: scopeLabel })}
          className={`${scopeClassName} cursor-pointer transition-colors duration-150 motion-reduce:transition-none outline-none hover:bg-accent hover:text-accent-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50`}
          onClick={() => onOpenSession(sessionId)}
        >
          {scopeLabel}
        </button>
      ) : (
        <span title={scopeLabel} className={scopeClassName}>
          {scopeLabel}
        </span>
      )}
      <SettingsIconAction
        label={t('Revoke {{name}}', { name: revokeName })}
        icon={X}
        danger
        className="relative col-start-2 row-span-2 row-start-1 size-8 shrink-0 opacity-100 transition-opacity duration-150 motion-reduce:transition-none before:absolute before:-inset-1.5 before:content-[''] sm:col-start-3 sm:row-span-1 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:focus-visible:opacity-100"
        onClick={() => onRevoke(grant)}
      />
    </div>
  )
}

const PermissionsPanel = ({
  onOpenConnector,
  onOpenSession
}: {
  onOpenConnector?: (serverId: string) => void
  onOpenSession?: (sessionId: string) => void
}): React.JSX.Element => {
  const { t } = useTranslation()

  const grants = usePermissionGrantsStore((state) => state.grants)
  const counts = usePermissionGrantsStore((state) => state.counts)
  const incompleteStores = usePermissionGrantsStore((state) => state.incompleteStores)
  const missingDefaultGlobalGrantCount = usePermissionGrantsStore(
    (state) => state.missingDefaultGlobalGrantCount
  )
  const status = usePermissionGrantsStore((state) => state.status)
  const error = usePermissionGrantsStore((state) => state.error)
  const load = usePermissionGrantsStore((state) => state.load)
  const revoke = usePermissionGrantsStore((state) => state.revoke)
  const restoreDefaults = usePermissionGrantsStore((state) => state.restoreDefaults)
  const restoreDefaultsState = usePermissionGrantsStore((state) => state.restoreDefaultsState)
  const defaultPermissionProfile = useSettingsStore((state) => state.defaultPermissionProfile)
  const setDefaultPermissionProfile = useSettingsStore((state) => state.setDefaultPermissionProfile)
  const restrictFolders = useSettingsStore(
    (state) => state.notebookFolderRestrictionEnabled !== false
  )
  const setFolderRestriction = useSettingsStore(
    (state) => state.setNotebookFolderRestrictionEnabled
  )
  const [folderPolicyBusy, setFolderPolicyBusy] = useState(false)
  const [folderPolicyError, setFolderPolicyError] = useState(false)
  const [confirmFolderAccess, setConfirmFolderAccess] = useState(false)
  const saveFolderPolicy = async (enabled: boolean): Promise<void> => {
    setFolderPolicyBusy(true)
    setFolderPolicyError(false)
    try {
      await setFolderRestriction(enabled)
    } catch {
      setFolderPolicyError(true)
    } finally {
      setFolderPolicyBusy(false)
    }
  }
  const [filter, setFilter] = useState<ScopeFilter>('all')
  const [confirmFullAccess, setConfirmFullAccess] = useState(false)
  const defaultsComplete = missingDefaultGlobalGrantCount === 0

  useEffect(() => {
    void load()
  }, [load])

  const visible = useMemo(
    () => grants.filter((grant) => filter === 'all' || grant.scopeKind === filter),
    [filter, grants]
  )

  const selectDefaultProfile = (profile: PermissionProfileId): void => {
    if (profile === defaultPermissionProfile) return
    if (profile === 'full') {
      setConfirmFullAccess(true)
      return
    }
    void setDefaultPermissionProfile(profile)
  }

  return (
    <TooltipProvider delayDuration={200}>
      <div className="px-5 pb-5">
        <SettingsSection
          title={t('New conversations')}
          description={t(
            'Choose how much the agent can do without asking when a conversation starts.'
          )}
          aria-label={t('New conversation permissions')}
          className="pt-5"
        >
          <SettingsRow
            data-settings-anchor="permissions.default-mode"
            label={t('Default permission mode')}
            description={t(
              'Applied only to new conversations. You can change it in Agent controls before sending the first message.'
            )}
            className="pt-0"
          >
            <Select
              value={defaultPermissionProfile}
              onValueChange={(value) => selectDefaultProfile(value as PermissionProfileId)}
            >
              <SelectTrigger aria-label={t('Default permission mode')}>
                <span>{t(permissionProfileLabel(defaultPermissionProfile))}</span>
              </SelectTrigger>
              <SelectContent className="w-[min(24rem,calc(100vw-2rem))]">
                {PERMISSION_PROFILES.map((profile) => {
                  const Icon = profile.icon
                  const isFull = profile.id === 'full'

                  return (
                    <SelectItem
                      key={profile.id}
                      value={profile.id}
                      icon={
                        <Icon
                          className={cn(
                            'size-4',
                            isFull &&
                              'text-status-warning-foreground dark:text-status-warning-dark-foreground'
                          )}
                          aria-hidden="true"
                        />
                      }
                      className="items-start py-2"
                    >
                      <span className="block min-w-0 pr-1">
                        <span
                          className={cn(
                            'block font-medium leading-5',
                            isFull &&
                              'text-status-warning-foreground dark:text-status-warning-dark-foreground'
                          )}
                        >
                          {t(profile.label)}
                        </span>
                        <span
                          className={cn(
                            'block text-xs leading-4 text-muted-foreground whitespace-normal',
                            isFull &&
                              'text-status-warning-foreground/75 dark:text-status-warning-dark-foreground/75'
                          )}
                        >
                          {t(profile.description)}
                        </span>
                      </span>
                    </SelectItem>
                  )
                })}
              </SelectContent>
            </Select>
          </SettingsRow>

          {defaultPermissionProfile === 'full' ? (
            <div role="status" className={`${inlineNoticeClassName} mt-1 flex items-start gap-2`}>
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              {t(
                'New conversations can run commands, change files, and access the network without asking first. Existing conversations keep their current permission mode.'
              )}
            </div>
          ) : null}
        </SettingsSection>

        <SettingsSection title={t('Notebook and Shell folder access')} className="pt-5">
          <SettingsRow
            label={
              window.api.platform === 'win32'
                ? t('Restrict WSL2 Shell folders')
                : t('Restrict Notebook and Shell folders')
            }
            description={t(
              'Allow workspace and approved folders, plus files required by tools. This does not control agent-native tools or remote computers.'
            )}
          >
            <Switch
              aria-label={
                window.api.platform === 'win32'
                  ? t('Restrict WSL2 Shell folders')
                  : t('Restrict Notebook and Shell folders')
              }
              checked={restrictFolders}
              disabled={folderPolicyBusy}
              onCheckedChange={(enabled) =>
                enabled ? void saveFolderPolicy(true) : setConfirmFolderAccess(true)
              }
            />
          </SettingsRow>
          <p className="mt-2 text-xs text-muted-foreground">
            {t(
              'Changing this setting stops running Notebook and Shell processes and clears their in-memory variables.'
            )}
          </p>
          {window.api.platform === 'win32' ? (
            <Alert
              level="warning"
              variant="inline"
              role="note"
              className="mt-3"
              description={t(
                'Windows native runtimes can run in standard mode without folder restrictions. Protected mode enforces folder restrictions. This switch applies only to WSL2 Shell.'
              )}
            />
          ) : null}
          {folderPolicyError ? (
            <Alert
              level="warning"
              description={t(
                'Could not confirm the folder restriction change. Reload Settings and try again.'
              )}
            />
          ) : null}
        </SettingsSection>
        <AlertDialog.Root open={confirmFolderAccess} onOpenChange={setConfirmFolderAccess}>
          <AlertDialog.Portal>
            <AlertDialog.Overlay className={dialogOverlayClassName} />
            <AlertDialog.Content
              className={dialogPanelClassName('w-[min(440px,calc(100vw-2rem))] p-0')}
            >
              <div className="px-5 py-4">
                <AlertDialog.Title className={dialogTitleClassName}>
                  {t('Allow broader folder access?')}
                </AlertDialog.Title>
                <AlertDialog.Description className={dialogDescriptionClassName}>
                  {t(
                    'Code can read and change other folders accessible to your account. Network rules and protected application paths remain enforced.'
                  )}
                </AlertDialog.Description>
              </div>
              <div className={dialogFooterClassName}>
                <AlertDialog.Cancel asChild>
                  <Button variant="ghost">{t('Cancel')}</Button>
                </AlertDialog.Cancel>
                <AlertDialog.Action asChild>
                  <Button onClick={() => void saveFolderPolicy(false)}>
                    {t('Allow broader folder access')}
                  </Button>
                </AlertDialog.Action>
              </div>
            </AlertDialog.Content>
          </AlertDialog.Portal>
        </AlertDialog.Root>

        <div className="sticky top-0 z-10 -mx-5 mt-5 mb-2 bg-card px-5 py-5">
          <div className="mb-3 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <h3 className="text-base font-semibold text-foreground">
                {t('Remembered permissions')}
              </h3>
              <p className="mt-0.5 max-w-2xl text-[13px] leading-5 text-muted-foreground">
                {t(
                  'Review built-in defaults and permissions remembered for tools, projects, and conversations.'
                )}
              </p>
              <p className="mt-1 max-w-2xl text-xs leading-5 text-muted-foreground">
                {t(
                  'Restore missing default Global permissions without changing other remembered permissions.'
                )}
              </p>
            </div>
            <RestoreDefaultPermissionsButton
              state={
                defaultsComplete
                  ? 'success'
                  : restoreDefaultsState === 'success'
                    ? 'idle'
                    : restoreDefaultsState
              }
              disabled={defaultsComplete || status === 'loading'}
              onRestore={() => void restoreDefaults()}
            />
          </div>
          <Select value={filter} onValueChange={(value) => setFilter(value as ScopeFilter)}>
            <SelectTrigger
              aria-label={t('Filter permissions by scope')}
              className="w-full max-w-72 whitespace-nowrap [font-variant-numeric:tabular-nums]"
            >
              {t(FILTER_LABELS[filter])} ({counts[filter]})
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(FILTER_LABELS) as ScopeFilter[]).map((scope) => (
                <SelectItem key={scope} value={scope}>
                  {t(FILTER_LABELS[scope])} ({counts[scope]})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {incompleteStores.length > 0 ? (
          <Alert
            level="warning"
            variant="inline"
            role="status"
            className="mb-4"
            description={
              <>
                <p className="text-sm text-foreground">
                  {t('Some permission details are unavailable')}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t('The following permission details could not be loaded: {{stores}}', {
                    stores: incompleteStores
                      .map((store) => t(INCOMPLETE_STORE_LABELS[store]))
                      .join(', ')
                  })}{' '}
                  {t(
                    'Individual grants remain revocable; Revoke all is disabled until the complete set is known.'
                  )}
                </p>
              </>
            }
          />
        ) : null}

        {error ? (
          <Alert
            level="warning"
            role="alert"
            className="mb-4"
            description={t(error)}
            actions={{
              primary: { label: t('Try again'), onClick: () => void load({ force: true }) }
            }}
          />
        ) : null}

        <div className="scroll-pb-24">
          {status === 'loading' && grants.length === 0 ? (
            <div className="space-y-3" aria-label={t('Loading permissions')}>
              {[0, 1, 2].map((row) => (
                <div
                  key={row}
                  className="h-11 animate-pulse rounded-lg bg-muted motion-reduce:animate-none"
                />
              ))}
            </div>
          ) : visible.length === 0 ? (
            <p className="sr-only" role="status">
              {t('No remembered permissions for this scope.')}
            </p>
          ) : (
            <div className="space-y-5">
              {FAMILY_DETAILS.map(({ id, title, description }) => {
                const familyGrants = visible.filter((grant) => grant.family === id)
                if (familyGrants.length === 0) return null

                const familyLabel = t(title)
                const scopeLabel = filter === 'all' ? '' : `${t(FILTER_LABELS[filter])} `

                return (
                  <SettingsSection
                    key={id}
                    title={familyLabel}
                    titleId={`permission-family-${id}`}
                    description={t(description)}
                    action={
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={t('Revoke all {{scope}}{{family}} permissions', {
                          scope: scopeLabel,
                          family: familyLabel
                        })}
                        disabled={incompleteStores.length > 0}
                        className="whitespace-nowrap"
                        onClick={() => void revoke(familyGrants)}
                      >
                        {t('Revoke all')}
                      </Button>
                    }
                    aria-labelledby={`permission-family-${id}`}
                    headerClassName="flex-col gap-3 sm:flex-row sm:items-start"
                    actionClassName="self-start"
                    contentClassName="mt-1"
                  >
                    <div>
                      {familyGrants.map((grant) => (
                        <PermissionRow
                          key={grant.id}
                          grant={grant}
                          onRevoke={(item) => void revoke([item])}
                          onOpenConnector={onOpenConnector}
                          onOpenSession={onOpenSession}
                        />
                      ))}
                    </div>
                  </SettingsSection>
                )
              })}
            </div>
          )}
        </div>

        <AlertDialog.Root open={confirmFullAccess} onOpenChange={setConfirmFullAccess}>
          <AlertDialog.Portal>
            <AlertDialog.Overlay className={cn(dialogOverlayClassName, 'z-[60]')} />
            <AlertDialog.Content
              className={dialogPanelClassName(
                'z-[60] w-[min(440px,calc(100vw-2rem))] overscroll-contain p-0'
              )}
            >
              <div className={dialogHeaderClassName}>
                <div className="flex min-w-0 items-start gap-3">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-status-warning-surface dark:bg-status-warning-dark-surface text-status-warning-foreground dark:text-status-warning-dark-foreground dark:bg-status-warning-dark-surface/40">
                    <AlertTriangle className="size-5" strokeWidth={2} aria-hidden="true" />
                  </span>
                  <div className="min-w-0">
                    <AlertDialog.Title className={dialogTitleClassName}>
                      {t('Use Full access by default?')}
                    </AlertDialog.Title>
                    <AlertDialog.Description className={dialogDescriptionClassName}>
                      {t(
                        'New conversations can run commands, change files, execute notebook code, and access the network without asking first. Existing conversations are unchanged.'
                      )}
                    </AlertDialog.Description>
                  </div>
                </div>
                <AlertDialog.Cancel asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t('Close')}
                    className={dialogCloseButtonClassName}
                  >
                    <X className="size-4" aria-hidden="true" />
                  </Button>
                </AlertDialog.Cancel>
              </div>
              <div className={dialogFooterClassName}>
                <AlertDialog.Cancel asChild>
                  <Button type="button" variant="ghost" className={dialogCancelButtonClassName}>
                    {t('Cancel')}
                  </Button>
                </AlertDialog.Cancel>
                <AlertDialog.Action asChild>
                  <Button
                    type="button"
                    className="bg-status-warning-surface text-status-warning-foreground hover:bg-status-warning-surface/80 dark:bg-status-warning-dark-surface dark:text-status-warning-dark-foreground dark:hover:bg-status-warning-dark-surface/80"
                    onClick={() => void setDefaultPermissionProfile('full')}
                  >
                    {t('Use Full access')}
                  </Button>
                </AlertDialog.Action>
              </div>
            </AlertDialog.Content>
          </AlertDialog.Portal>
        </AlertDialog.Root>
      </div>
    </TooltipProvider>
  )
}

export { PermissionsPanel }
