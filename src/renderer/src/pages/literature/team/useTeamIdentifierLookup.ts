import {
  useLiteratureHost,
  type LiteratureRendererHost,
  type LiteratureTeamView
} from '../renderer-host'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { TeamLiteratureLookupMatch } from '../../../../../shared/team-literature'
import { buildTeamConnectionKey } from '../../../../../shared/team-cases'

export type TeamIdentifier = Readonly<{ scheme: string; value: string }>

type TeamSelectorState = { team?: LiteratureTeamView }
type TeamSelectorStore = <Value>(selector: (state: TeamSelectorState) => Value) => Value

const selectNoTeam: TeamSelectorStore = (selector) => selector({})

const normalizedLookupValue = (scheme: string, value: string): string => {
  let normalized = value.trim().toLowerCase()
  if (scheme === 'doi')
    normalized = normalized.replace(/^https?:\/\/(?:dx\.)?doi\.org\//u, '').replace(/^doi:\s*/u, '')
  else if (scheme === 'pmid') normalized = normalized.replace(/^pmid:\s*/u, '')
  else if (scheme === 'arxiv') normalized = normalized.replace(/^arxiv:\s*/u, '')
  return normalized.replace(/\/+$/u, '')
}

const identifierKey = (identifier: TeamIdentifier): string =>
  `${identifier.scheme.trim().toLowerCase()}:${normalizedLookupValue(
    identifier.scheme.trim().toLowerCase(),
    identifier.value
  )}`

// 导入预览可能单独渲染，团队能力缺失时按未登录处理，绝不影响个人导入。
function useOptionalLiteratureHost(): LiteratureRendererHost | undefined {
  try {
    return useLiteratureHost()
  } catch {
    return undefined
  }
}

// 团队去重只做提示，任何未登录、离线或存储未配置的情况都静默跳过，绝不阻塞个人导入。
export function useTeamIdentifierLookup(
  identifiers: readonly TeamIdentifier[]
): ReadonlyMap<string, TeamLiteratureLookupMatch> {
  const host = useOptionalLiteratureHost()
  let teamStore: TeamSelectorStore = selectNoTeam
  if (host) {
    try {
      const candidate = host.useSettingsStore
      if (typeof candidate === 'function') teamStore = candidate as TeamSelectorStore
    } catch {
      // 测试或嵌入渲染器可能只提供部分 host 能力。
    }
  }
  const team = teamStore((state) => state.team)
  const isAuthenticated = team?.state === 'authenticated'
  const connectionKey = buildTeamConnectionKey(team)
  const teamCommand = host?.api?.literature.team
  const [matches, setMatches] = useState<ReadonlyMap<string, TeamLiteratureLookupMatch>>(new Map())
  const generation = useRef(0)

  const key = useMemo(() => {
    const unique = new Map<string, TeamIdentifier>()
    for (const identifier of identifiers) {
      if (!identifier.value.trim()) continue
      unique.set(identifierKey(identifier), identifier)
    }
    return JSON.stringify(
      [...unique.entries()].sort(([left], [right]) => left.localeCompare(right))
    )
  }, [identifiers])

  useEffect(() => {
    generation.current += 1
    const current = generation.current
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 输入标识变化时先撤销旧匹配。
    setMatches(new Map())
    if (!isAuthenticated || typeof teamCommand !== 'function') return
    const entries = JSON.parse(key) as Array<[string, TeamIdentifier]>
    if (entries.length === 0) return
    const request = {
      action: 'lookup' as const,
      identifiers: entries.map(([, identifier]) => ({
        scheme: identifier.scheme,
        value: identifier.value
      })),
      connectionKey
    }
    const timer = setTimeout(() => {
      void teamCommand(request)
        .then((result) => {
          if (current !== generation.current || !result.ok) return
          if (!('matches' in result.data)) return
          const next = new Map<string, TeamLiteratureLookupMatch>()
          for (const match of result.data.matches) {
            const scheme = match.scheme.trim().toLowerCase()
            next.set(`${scheme}:${normalizedLookupValue(scheme, match.normalized_value)}`, match)
          }
          setMatches(next)
        })
        .catch(() => {
          /* 团队离线时保留个人导入流程。 */
        })
    }, 250)
    return () => {
      clearTimeout(timer)
      generation.current += 1
    }
  }, [connectionKey, isAuthenticated, key, teamCommand])

  return matches
}

export function teamMatchForIdentifier(
  matches: ReadonlyMap<string, TeamLiteratureLookupMatch>,
  identifier: TeamIdentifier
): TeamLiteratureLookupMatch | undefined {
  return matches.get(identifierKey(identifier))
}

export function teamMatchForIdentifiers(
  matches: ReadonlyMap<string, TeamLiteratureLookupMatch>,
  identifiers: readonly TeamIdentifier[]
): TeamLiteratureLookupMatch | undefined {
  for (const identifier of identifiers) {
    const match = teamMatchForIdentifier(matches, identifier)
    if (match) return match
  }
  return undefined
}
