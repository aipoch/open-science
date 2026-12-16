import { isRemoteWebSurface } from '@/lib/session-package-capabilities'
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

const doiPattern = /^10\.[0-9]{4,9}\/\S+$/u
const digitsPattern = /^[0-9]+$/u
const arxivPattern = /^(?:[0-9]{4}\.[0-9]{4,5}|[a-z][a-z.-]*\/[0-9]{7})(?:v[0-9]+)?$/u
const lookupBatchSize = 200

// Match the server's normalizeIdentifierKey so one invalid identifier cannot fail the batch.
function normalizeLookupKey(rawScheme: string, rawValue: string): string {
  const scheme = rawScheme.trim().toLowerCase()
  let value = rawValue.trim().toLowerCase()
  if (
    !value ||
    value.length > 2048 ||
    /[\0\r\n]/u.test(value) ||
    (scheme !== 'doi' && scheme !== 'pmid' && scheme !== 'pmcid' && scheme !== 'arxiv')
  ) {
    return ''
  }
  if (value.startsWith(`${scheme}:`)) {
    value = value.slice(scheme.length + 1).trim()
  }
  if (/^https?:\/\//u.test(value)) {
    try {
      const parsed = new URL(value)
      const host = parsed.hostname.toLowerCase()
      const decodedPath = decodeURIComponent(parsed.pathname)
      const trimmedPath = decodedPath.replace(/^\/+/u, '').replace(/\/+$/u, '')
      if (scheme === 'doi' && (host === 'doi.org' || host === 'dx.doi.org')) {
        value = decodedPath.replace(/^\/+/u, '').toLowerCase()
      } else if (scheme === 'pmid' && host === 'pubmed.ncbi.nlm.nih.gov') {
        value = trimmedPath
      } else if (
        scheme === 'pmcid' &&
        (host === 'pmc.ncbi.nlm.nih.gov' || host === 'www.ncbi.nlm.nih.gov')
      ) {
        value = trimmedPath.replace(/^pmc\//u, '').replace(/^articles\//u, '')
      } else if (scheme === 'arxiv' && (host === 'arxiv.org' || host === 'www.arxiv.org')) {
        value = trimmedPath
          .replace(/^abs\//u, '')
          .replace(/^pdf\//u, '')
          .replace(/\.pdf$/u, '')
      }
    } catch {
      /* Fall back to plain text validation if URL parsing fails. */
    }
  }
  if (scheme === 'doi') {
    return doiPattern.test(value) ? `doi:${value}` : ''
  }
  if (scheme === 'pmid' || scheme === 'pmcid') {
    if (scheme === 'pmcid' && value.startsWith('pmc')) {
      value = value.slice(3)
    }
    if (digitsPattern.test(value)) {
      const stripped = value.replace(/^0+/u, '')
      if (stripped) {
        return scheme === 'pmcid' ? `pmcid:PMC${stripped}` : `pmid:${stripped}`
      }
    }
    return ''
  }
  if (arxivPattern.test(value)) {
    const versionIdx = value.lastIndexOf('v')
    const slashIdx = value.lastIndexOf('/')
    const base =
      versionIdx > slashIdx && versionIdx >= 0 && digitsPattern.test(value.slice(versionIdx + 1))
        ? value.slice(0, versionIdx)
        : value
    return `arxiv:${base}`
  }
  return ''
}

const identifierKey = (identifier: TeamIdentifier): string =>
  normalizeLookupKey(identifier.scheme, identifier.value)

// Standalone import previews may have no team host. Treat them as signed out.
function useOptionalLiteratureHost(): LiteratureRendererHost | undefined {
  try {
    return useLiteratureHost()
  } catch {
    return undefined
  }
}

// Team matches are advisory. Personal imports can proceed without a team connection or storage.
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
      // Tests and embedded views may provide a partial host.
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
      const normalizedKey = identifierKey(identifier)
      if (!normalizedKey) continue
      const colon = normalizedKey.indexOf(':')
      unique.set(normalizedKey, {
        scheme: normalizedKey.slice(0, colon),
        value: normalizedKey.slice(colon + 1)
      })
    }
    return JSON.stringify(
      [...unique.entries()].sort(([left], [right]) => left.localeCompare(right))
    )
  }, [identifiers])

  useEffect(() => {
    generation.current += 1
    const current = generation.current
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Clear stale matches when identifiers change.
    setMatches(new Map())
    if (!isAuthenticated || typeof teamCommand !== 'function' || isRemoteWebSurface()) return
    const entries = JSON.parse(key) as Array<[string, TeamIdentifier]>
    if (entries.length === 0) return
    const timer = setTimeout(() => {
      void (async () => {
        const next = new Map<string, TeamLiteratureLookupMatch>()
        for (let offset = 0; offset < entries.length; offset += lookupBatchSize) {
          const batch = entries.slice(offset, offset + lookupBatchSize)
          const result = await teamCommand({
            action: 'lookup',
            identifiers: batch.map(([, identifier]) => ({
              scheme: identifier.scheme,
              value: identifier.value
            })),
            connectionKey
          })
          if (current !== generation.current) return
          if (!result.ok || !('matches' in result.data)) continue
          for (const match of result.data.matches) {
            const matchKey = normalizeLookupKey(match.scheme, match.normalized_value)
            if (matchKey) next.set(matchKey, match)
          }
        }
        if (current === generation.current) setMatches(next)
      })().catch(() => {
        /* Keep personal imports available while the team is offline. */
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
  const key = identifierKey(identifier)
  return key ? matches.get(key) : undefined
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
