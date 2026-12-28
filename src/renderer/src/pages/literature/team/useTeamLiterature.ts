import { isRemoteWebSurface } from '@/lib/session-package-capabilities'
import { useLiteratureHost, type LiteratureTeamView } from '../renderer-host'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { create } from 'zustand'
import { buildTeamConnectionKey } from '../../../../../shared/team-cases'
import type {
  TeamLiteratureErrorCode,
  TeamLiteratureRequest,
  TeamLiteratureResponse,
  TeamLiteratureResult,
  TeamLiteratureSummary
} from '../../../../../shared/team-literature'

// The hook attaches the current connection key to each action.
type WithoutConnectionKey<Request> = Request extends unknown
  ? Omit<Request, 'connectionKey'>
  : never
export type TeamLiteratureRequestInput = WithoutConnectionKey<TeamLiteratureRequest>

type TeamResourcesSynced = TeamLiteratureResponse['syncTeamResources']

// Share one sync request per connection for the current resource manifest.
const resourceSyncs = new Map<
  string,
  {
    manifest: string
    request: Promise<TeamLiteratureResult<TeamResourcesSynced>>
    finished?: boolean
  }
>()
const useTeamSummary = create<{
  connectionKey?: string
  summary?: TeamLiteratureSummary
  summaryError?: TeamLiteratureErrorCode
  request?: Promise<TeamLiteratureResult<TeamLiteratureSummary>>
}>(() => ({}))
let connectionReaders = 0

/** Clear cached summaries and sync state between test connections. */
export function resetTeamLiteratureSyncMemory(): void {
  resourceSyncs.clear()
  useTeamSummary.setState(({ connectionKey }) => ({ connectionKey }), true)
}

export type TeamLibraryStatus = 'signed-out' | 'synced' | 'syncing' | 'unconfigured' | 'offline'

export type TeamLiteratureController = {
  team: LiteratureTeamView | undefined
  connectionKey: string
  isAuthenticated: boolean
  isTeamAdmin: boolean
  orgName: string
  currentUserId: string | undefined
  summary: TeamLiteratureSummary | undefined
  summaryLoading: boolean
  summaryError: TeamLiteratureErrorCode | undefined
  resourceError?: TeamLiteratureErrorCode
  status: TeamLibraryStatus
  syncedResources: TeamResourcesSynced | undefined
  refreshSummary: () => Promise<TeamLiteratureSummary | undefined>
  execute: <Request extends TeamLiteratureRequestInput>(
    request: Request
  ) => Promise<TeamLiteratureResult<TeamLiteratureResponse[Request['action']]>>
  errorMessage: (code: TeamLiteratureErrorCode | 'unknown') => string
}

export function useTeamConnection(): Pick<
  TeamLiteratureController,
  | 'team'
  | 'connectionKey'
  | 'isAuthenticated'
  | 'isTeamAdmin'
  | 'orgName'
  | 'currentUserId'
  | 'summary'
  | 'summaryLoading'
  | 'summaryError'
> {
  const { useSettingsStore, api } = useLiteratureHost()
  const team = useSettingsStore((state) => state.team)
  const connectionKey = buildTeamConnectionKey(team)
  const isAuthenticated =
    team?.state === 'authenticated' &&
    typeof api.literature.team === 'function' &&
    !isRemoteWebSurface()
  const cached = useTeamSummary((state) =>
    isAuthenticated && state.connectionKey === connectionKey ? state : undefined
  )
  const summary = cached?.summary

  useLayoutEffect(() => {
    connectionReaders += 1
    return () => {
      connectionReaders -= 1
      // Drop the summary when the last view closes because the same account may sign in again.
      if (connectionReaders === 0) useTeamSummary.setState({}, true)
    }
  }, [])

  useLayoutEffect(() => {
    if (useTeamSummary.getState().connectionKey !== connectionKey) {
      useTeamSummary.setState({ connectionKey }, true)
    }
  }, [connectionKey])

  return {
    team,
    connectionKey,
    isAuthenticated,
    isTeamAdmin: summary?.role === 'org_admin' || team?.role === 'org_admin',
    orgName: summary?.org_name?.trim() || team?.orgName?.trim() || team?.accountName?.trim() || '',
    currentUserId: team?.accountId,
    summary,
    summaryLoading: cached?.request !== undefined,
    summaryError: cached?.summaryError
  }
}

export function teamErrorMessage(t: TFunction, code: TeamLiteratureErrorCode | 'unknown'): string {
  switch (code) {
    case 'STORAGE_NOT_CONFIGURED':
      return t(
        'Team storage is not configured. Ask a team administrator to set up the shared library.'
      )
    case 'STORAGE_QUOTA_EXCEEDED':
      return t('The team library storage quota is full. Free up space or contact an administrator.')
    case 'ASSET_TOO_LARGE':
      return t('This file is too large for the team library.')
    case 'REVISION_CONFLICT':
      return t('This item changed on the team server. Reload it and review the latest version.')
    case 'LITERATURE_AMBIGUOUS_MATCH':
      return t(
        'Multiple team references match these identifiers. Review the duplicates before sharing.'
      )
    case 'COLLECTION_NAME_CONFLICT':
      return t('A team collection with this name already exists.')
    case 'STYLE_ID_CONFLICT':
      return t('A team citation style with this ID already exists.')
    case 'LITERATURE_FORBIDDEN':
      return t('You do not have permission to change this team library item.')
    case 'UPLOAD_BUSY':
      return t('Another team upload is in progress. Try again in a moment.')
    case 'UPLOAD_TIMEOUT':
      return t('The team upload timed out. Check the connection and try again.')
    case 'INVALID_CSL':
      return t('The selected file is not a valid CSL citation style.')
    case 'INVALID_JOURNAL_BUNDLE':
      return t('The selected file is not a valid team journal bundle.')
    case 'BLOB_CLEANUP_PENDING':
      return t('The previous file is still being cleaned up. Try again shortly.')
    case 'network':
      return t('The team server could not be reached. Check the network and try again.')
    case 'timeout':
      return t('The team server did not respond in time. Try again.')
    case 'LITERATURE_SESSION_CHANGED':
      return t('Your team session changed. Sign in again and retry.')
    case 'local-item-unavailable':
    case 'local-file-unavailable':
    case 'invalid-local-metadata':
      return t('The local reference could not be prepared for the team library.')
    case 'REQUEST_TOO_LARGE':
      return t('This request is too large for the team library.')
    case 'UNSUPPORTED_MEDIA_TYPE':
      return t('This file type is not supported by the team library.')
    case 'CSRF_INVALID':
    case 'INVALID_REQUEST':
      return t('The team library could not complete this request. Try again.')
    case 'ITEM_NOT_FOUND':
    case 'COLLECTION_NOT_FOUND':
    case 'ASSET_NOT_FOUND':
    case 'BLOB_NOT_FOUND':
      return t('This team library item is no longer available. Refresh and try again.')
    case 'STORAGE_UNAVAILABLE':
    case 'invalid-response':
    case 'invalid-download':
    case 'unavailable':
    case 'unknown':
      return t('The team library is unavailable right now. Try again later.')
    default:
      return t('The team library could not complete this request. Try again.')
  }
}

export function useTeamLiterature(options?: {
  onResourcesSynced?: (synced: TeamResourcesSynced) => void
}): TeamLiteratureController {
  const { api: hostApi } = useLiteratureHost()
  const { t } = useTranslation()
  const connection = useTeamConnection()
  const { connectionKey, isAuthenticated, summary, summaryError } = connection
  const [syncing, setSyncing] = useState(false)
  const [resourceError, setResourceError] = useState<TeamLiteratureErrorCode>()
  const [syncedResources, setSyncedResources] = useState<TeamResourcesSynced>()
  const generation = useRef(0)
  const optionsRef = useRef(options)
  useEffect(() => {
    optionsRef.current = options
  }, [options])

  useLayoutEffect(() => {
    generation.current += 1
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Clear resource sync state on connection change.
    setSyncedResources(undefined)
    setSyncing(false)
    setResourceError(undefined)
  }, [connectionKey])

  const teamCommand = hostApi.literature.team
  const execute = useCallback(
    async <Request extends TeamLiteratureRequestInput>(
      request: Request
    ): Promise<TeamLiteratureResult<TeamLiteratureResponse[Request['action']]>> => {
      if (!isAuthenticated || typeof teamCommand !== 'function')
        return { ok: false, error: 'unavailable' }
      const requestGeneration = generation.current
      try {
        const result = await teamCommand({
          ...request,
          connectionKey
        } as TeamLiteratureRequest)
        if (requestGeneration !== generation.current) return { ok: false, error: 'cancelled' }
        return result as TeamLiteratureResult<TeamLiteratureResponse[Request['action']]>
      } catch {
        return { ok: false, error: 'unknown' }
      }
    },
    [connectionKey, isAuthenticated, teamCommand]
  )

  const refreshSummary = useCallback(async (): Promise<TeamLiteratureSummary | undefined> => {
    if (!isAuthenticated || useTeamSummary.getState().connectionKey !== connectionKey) {
      return undefined
    }
    const request = execute({ action: 'summary' })
    useTeamSummary.setState({ request })
    const result = await request
    // Ignore responses superseded by a refresh, connection change or reset.
    if (useTeamSummary.getState().request !== request) return undefined
    if (!result.ok) {
      useTeamSummary.setState({ request: undefined, summaryError: result.error })
      return undefined
    }
    useTeamSummary.setState({ request: undefined, summary: result.data, summaryError: undefined })
    return result.data
  }, [connectionKey, isAuthenticated, execute])

  useEffect(() => {
    if (isAuthenticated && !useTeamSummary.getState().request) void refreshSummary()
  }, [isAuthenticated, refreshSummary])

  useEffect(() => {
    if (!isAuthenticated || summary === undefined) return
    const manifest = JSON.stringify([
      summary.journal_datasets.map(({ id, revision, sha256 }) => [id, revision, sha256]),
      summary.citation_styles.map(({ id, sha256 }) => [id, sha256])
    ])
    const previous = resourceSyncs.get(connectionKey)
    const sync =
      previous?.manifest === manifest
        ? previous
        : { manifest, request: execute({ action: 'syncTeamResources' }) }
    if (sync.finished) return
    resourceSyncs.set(connectionKey, sync)
    let current = true
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Show progress as soon as resource sync starts.
    setSyncing(true)
    setResourceError(undefined)
    void sync.request.then((result) => {
      const isLatest = resourceSyncs.get(connectionKey) === sync
      const incomplete = Boolean(result.ok && result.data.failedJournalIds?.length)
      if (isLatest) {
        if (result.ok && !incomplete) sync.finished = true
        else resourceSyncs.delete(connectionKey)
      }
      if (!current || !isLatest) return
      setSyncing(false)
      if (!result.ok) {
        if (result.error !== 'cancelled') setResourceError(result.error)
        return
      }
      if (incomplete) setResourceError('unavailable')
      setSyncedResources(result.data)
      optionsRef.current?.onResourcesSynced?.(result.data)
    })
    return () => {
      current = false
    }
  }, [connectionKey, isAuthenticated, execute, summary])

  const status: TeamLibraryStatus = !connection.isAuthenticated
    ? 'signed-out'
    : syncing
      ? 'syncing'
      : summaryError === 'STORAGE_NOT_CONFIGURED'
        ? 'unconfigured'
        : summaryError === 'network' ||
            summaryError === 'timeout' ||
            summaryError === 'unavailable' ||
            summaryError === 'unknown'
          ? 'offline'
          : 'synced'

  return {
    ...connection,
    status,
    syncedResources,
    resourceError,
    refreshSummary,
    execute,
    errorMessage: (code) => teamErrorMessage(t, code)
  }
}
