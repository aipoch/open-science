import { useLiteratureHost, type LiteratureTeamView } from '../renderer-host'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { buildTeamConnectionKey } from '../../../../../shared/team-cases'
import type {
  TeamLiteratureErrorCode,
  TeamLiteratureRequest,
  TeamLiteratureResponse,
  TeamLiteratureResult,
  TeamLiteratureSummary
} from '../../../../../shared/team-literature'

// 去掉连接标识，调用方只描述业务动作；连接切换由该 Hook 统一注入。
type WithoutConnectionKey<Request> = Request extends unknown
  ? Omit<Request, 'connectionKey'>
  : never
export type TeamLiteratureRequestInput = WithoutConnectionKey<TeamLiteratureRequest>

type TeamResourcesSynced = TeamLiteratureResponse['syncTeamResources']

// 同一连接只同步一次远端期刊与引用样式，避免每个挂载点重复下载。
const syncedConnections = new Set<string>()

/** 测试在切换夹具连接时重置一次同步记忆。 */
export function resetTeamLiteratureSyncMemory(): void {
  syncedConnections.clear()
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
  'team' | 'connectionKey' | 'isAuthenticated' | 'isTeamAdmin' | 'orgName' | 'currentUserId'
> {
  const { useSettingsStore } = useLiteratureHost()
  const team = useSettingsStore((state) => state.team)
  const connectionKey = buildTeamConnectionKey(team)
  return {
    team,
    connectionKey,
    isAuthenticated: team?.state === 'authenticated',
    // 角色字段由团队视图透传；缺失时按普通成员处理，权限从严。
    isTeamAdmin: team?.role === 'org_admin',
    orgName: team?.orgName?.trim() || team?.accountName?.trim() || '',
    currentUserId: team?.accountId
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
  const [summary, setSummary] = useState<TeamLiteratureSummary>()
  const [summaryLoading, setSummaryLoading] = useState(false)
  const [summaryError, setSummaryError] = useState<TeamLiteratureErrorCode>()
  const [syncing, setSyncing] = useState(false)
  const [syncedResources, setSyncedResources] = useState<TeamResourcesSynced>()
  const generation = useRef(0)
  const mounted = useRef(true)
  const optionsRef = useRef(options)
  useEffect(() => {
    optionsRef.current = options
  }, [options])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    generation.current += 1
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 连接切换时必须立即清空旧团队摘要。
    setSummary(undefined)
    setSummaryError(undefined)
    setSyncedResources(undefined)
    setSyncing(false)
  }, [connection.connectionKey])

  const teamCommand = hostApi.literature.team
  const execute = useCallback(
    async <Request extends TeamLiteratureRequestInput>(
      request: Request
    ): Promise<TeamLiteratureResult<TeamLiteratureResponse[Request['action']]>> => {
      if (!connection.isAuthenticated || typeof teamCommand !== 'function')
        return { ok: false, error: 'unavailable' }
      const requestGeneration = generation.current
      try {
        const result = await teamCommand({
          ...request,
          connectionKey: connection.connectionKey
        } as TeamLiteratureRequest)
        if (requestGeneration !== generation.current) return { ok: false, error: 'cancelled' }
        return result as TeamLiteratureResult<TeamLiteratureResponse[Request['action']]>
      } catch {
        return { ok: false, error: 'unknown' }
      }
    },
    [connection.connectionKey, connection.isAuthenticated, teamCommand]
  )

  const refreshSummary = useCallback(async (): Promise<TeamLiteratureSummary | undefined> => {
    if (!connection.isAuthenticated) return undefined
    const requestGeneration = generation.current
    setSummaryLoading(true)
    const result = await execute({ action: 'summary' })
    if (requestGeneration !== generation.current) return undefined
    if (mounted.current) setSummaryLoading(false)
    if (!result.ok) {
      if (mounted.current) setSummaryError(result.error)
      return undefined
    }
    if (mounted.current) {
      setSummary(result.data)
      setSummaryError(undefined)
    }
    return result.data
  }, [connection.isAuthenticated, execute])

  useEffect(() => {
    if (!connection.isAuthenticated) return
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 摘要读取在异步回调中更新状态。
    void refreshSummary()
  }, [connection.connectionKey, connection.isAuthenticated, refreshSummary])

  useEffect(() => {
    if (!connection.isAuthenticated || summary === undefined) return
    if (syncedConnections.has(connection.connectionKey)) return
    let current = true
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 资源同步开始时显示状态指示。
    setSyncing(true)
    void execute({ action: 'syncTeamResources' }).then(
      (result) => {
        if (!current) return
        setSyncing(false)
        if (!result.ok) return
        syncedConnections.add(connection.connectionKey)
        setSyncedResources(result.data)
        optionsRef.current?.onResourcesSynced?.(result.data)
      },
      () => {
        if (current) setSyncing(false)
      }
    )
    return () => {
      current = false
    }
  }, [connection.connectionKey, connection.isAuthenticated, execute, summary])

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
    summary,
    summaryLoading,
    summaryError,
    status,
    syncedResources,
    refreshSummary,
    execute,
    errorMessage: (code) => teamErrorMessage(t, code)
  }
}
