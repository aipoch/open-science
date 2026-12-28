import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import {
  CircleArrowUp,
  Cpu,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldX,
  Unplug,
  type LucideIcon
} from 'lucide-react'

import { Alert, AlertHelp, AlertSupportLink, type AlertLevel } from '@/components/ui/alert'
import { OpenScienceLogoLoader } from '@/components/OpenScienceLogoLoader'
import { StartupIssueDialog } from '@/components/startup-issue-dialog'
import type {
  DatabaseStartupErrorCode,
  DatabaseStartupState
} from '../../../shared/database-startup'

type DatabaseStartupGateProps = { children: ReactNode }

const UNAVAILABLE_STARTUP_MESSAGE = 'Open-Science could not finish checking its database.'

const unavailableStartupState: DatabaseStartupState = {
  phase: 'blocked',
  error: {
    code: 'database_startup_unavailable',
    message: UNAVAILABLE_STARTUP_MESSAGE,
    retryable: true
  }
}

const applyUnavailableStartupFallback = (current: DatabaseStartupState): DatabaseStartupState =>
  current.phase === 'checking' ? unavailableStartupState : current

const restoreUnavailableUnlessReady = (current: DatabaseStartupState): DatabaseStartupState =>
  current.phase === 'ready' ? current : unavailableStartupState

// Per-error-code presentation: semantic tone, icon, and the self-help guidance block. Copy lives
// here as English source text; the catalogs translate it by exact-match key (see docs/i18n-glossary.md).
type BlockedGuidance = {
  level: AlertLevel
  icon: LucideIcon
  why: string
  how: string
}

const BLOCKED_GUIDANCE: Partial<Record<DatabaseStartupErrorCode, BlockedGuidance>> = {
  database_newer_than_app: {
    level: 'info',
    icon: CircleArrowUp,
    why: "This data folder was last written by a newer release. Older builds can't safely read its newer format.",
    how: 'Update Open-Science to the latest version, then relaunch. Your data is intact and will open in the newer version.'
  },
  database_history_invalid: {
    level: 'error',
    icon: ShieldX,
    why: "The database's migration record doesn't match this app — the file may have been copied from another installation or modified outside the app.",
    how: "If you keep a backup of your data folder, restore it. Otherwise create an issue below with the error code — don't delete the database yourself."
  },
  database_validation_failed: {
    level: 'error',
    icon: ShieldAlert,
    why: "Part of the stored data doesn't match the structure this version requires — usually left behind by an interrupted update.",
    how: "Make sure you're on the latest version and relaunch. If it persists, create an issue below with the error code."
  },
  database_runtime_unavailable: {
    level: 'error',
    icon: Cpu,
    why: 'The database engine bundled with this app failed to load — the installation is usually incomplete or damaged.',
    how: "Reinstall Open-Science. Your data folder is stored separately and won't be touched."
  },
  database_open_failed: {
    level: 'warning',
    icon: Lock,
    why: "The database file couldn't be opened — it's often locked by another copy of the app, a full disk, or a read-only location.",
    how: 'Quit other copies of Open-Science, check free disk space and folder permissions, then retry.'
  },
  database_migration_failed: {
    level: 'warning',
    icon: RefreshCw,
    why: 'A database update was interrupted — usually by a full disk, a locked file, or a permissions issue. Your existing data was not reset.',
    how: 'Free up disk space and close other copies of the app, then retry — the update resumes safely from where it stopped.'
  },
  database_startup_unavailable: {
    level: 'warning',
    icon: Unplug,
    why: "The background service that owns the database didn't respond in time — this is usually transient.",
    how: 'Retry. If it keeps happening, fully quit Open-Science and start it again.'
  }
}

const DatabaseStartupGate = ({ children }: DatabaseStartupGateProps): React.JSX.Element => {
  const { t } = useTranslation()
  const databaseStartup = (window.api as Partial<Window['api']> | undefined)?.databaseStartup
  const [state, setState] = useState<DatabaseStartupState>(
    databaseStartup ? { phase: 'checking' } : { phase: 'ready' }
  )
  const [retrying, setRetrying] = useState(false)
  const [issueDraftOpen, setIssueDraftOpen] = useState(false)
  const subscription = useRef<{ events: number } | null>(null)

  useEffect(() => {
    if (!databaseStartup) return
    const owner = { events: 0 }
    subscription.current = owner
    const unsubscribe = databaseStartup.onStateChanged((next) => {
      owner.events += 1
      if (subscription.current === owner) setState(next)
    })
    void databaseStartup
      .getState()
      .then((current) => {
        if (subscription.current === owner && owner.events === 0) setState(current)
      })
      .catch(() => {
        if (subscription.current === owner && owner.events === 0)
          setState(applyUnavailableStartupFallback)
      })
    return () => {
      if (subscription.current === owner) subscription.current = null
      unsubscribe()
    }
  }, [databaseStartup])

  if (state.phase === 'ready') return <>{children}</>

  const retry = (): void => {
    const owner = subscription.current
    if (!databaseStartup || !owner) return
    const events = owner.events
    setRetrying(true)
    void databaseStartup
      .retry()
      .then((next) => {
        if (subscription.current === owner && owner.events === events) setState(next)
      })
      .catch(() => {
        if (subscription.current !== owner) return
        // A retry may publish checking before failing. Recover that pending attempt, but keep
        // newer starting/blocked/ready events authoritative over an obsolete rejection.
        setState(
          owner.events === events ? restoreUnavailableUnlessReady : applyUnavailableStartupFallback
        )
      })
      .finally(() => {
        if (subscription.current === owner) setRetrying(false)
      })
  }

  const openIssueDraft = (): void => {
    if (state.phase !== 'blocked') return
    setIssueDraftOpen(true)
  }

  if (state.phase !== 'blocked') {
    return (
      <main
        role="status"
        className="flex min-h-svh items-center justify-center bg-background px-6 text-foreground"
      >
        <section className="flex w-full max-w-md flex-col items-center text-center">
          <div className="flex flex-col items-center gap-14">
            <OpenScienceLogoLoader />
            <div className="flex flex-col items-center gap-4">
              <span className="text-sm text-muted-foreground">
                {state.phase === 'migrating'
                  ? t('Updating database…')
                  : state.phase === 'starting'
                    ? t('Starting Open-Science…')
                    : t('Checking database…')}
              </span>
              {state.phase === 'migrating' || state.phase === 'starting' ? (
                <p className="text-sm text-muted-foreground">
                  {t('Keep Open-Science open while this finishes.')}
                </p>
              ) : null}
            </div>
          </div>
        </section>
      </main>
    )
  }

  const { error } = state
  const guidance = BLOCKED_GUIDANCE[error.code]

  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-6">
      <Alert
        role="status"
        level={guidance?.level ?? 'warning'}
        variant="page"
        icon={guidance?.icon}
        title={t("Open-Science couldn't start")}
        description={t(error.message)}
        diagnostics={{
          mode: 'disclosure',
          text: error.migrationId ? `${error.code} · ${error.migrationId}` : error.code
        }}

        footer={
          <AlertSupportLink
            label={t('Still stuck? Create an issue for help')}
            tooltip={t(
              'Review and edit the redacted report in Open-Science before opening GitHub.'
            )}
            onClick={openIssueDraft}
          />
        }
        actions={{
          primary: error.retryable
            ? {
                label: retrying ? t('Retrying…') : t('Retry'),
                onClick: retry,
                loading: retrying
              }
            : undefined,
          secondary: {
            label: t('Quit', { context: 'verb', ns: 'common' }),
            onClick: () => void databaseStartup?.quit()
          }
        }}
      >
        {guidance && (
          <AlertHelp
            whyLabel={t('Why this happened')}
            why={t(guidance.why)}
            howLabel={t('How to fix')}
            how={t(guidance.how)}
          />
        )}
      </Alert>
      {issueDraftOpen ? (
        <StartupIssueDialog error={error} onClose={() => setIssueDraftOpen(false)} />
      ) : null}
    </main>
  )
}

export { DatabaseStartupGate }
