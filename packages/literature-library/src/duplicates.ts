import { LITERATURE_IDENTITY_SCHEMES } from '@aipoch/literature-citations/contracts'
import { type LiteratureDuplicateGroup } from './contracts.js'

type DuplicateCandidate = {
  id: string
  itemType: string
  title: string
  issuedYear: number | null
  creators: { creator: { familyName: string; givenName: string; literalName: string } }[]
  identifiers: { scheme: string; normalizedValue: string }[]
}

const normalize = (value: string): string =>
  value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{Z}\s]+/gu, ' ')
    .trim()

const identitySchemes = new Set<string>(LITERATURE_IDENTITY_SCHEMES)

// Index exact matches by key, retaining incompatible components for later candidates.
// Deliberately leave fuzzy titles and publication-year differences for manual review.
export const findLiteratureDuplicateGroups = (
  candidates: DuplicateCandidate[]
): LiteratureDuplicateGroup[] => {
  const parents = candidates.map((_, index) => index)
  const identifiers = candidates.map((item) => {
    const values = new Map<string, Set<string>>()
    for (const identifier of item.identifiers) {
      if (!identitySchemes.has(identifier.scheme)) continue
      const set = values.get(identifier.scheme) ?? new Set<string>()
      set.add(identifier.normalizedValue)
      values.set(identifier.scheme, set)
    }
    return values
  })
  const root = (index: number): number => {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]]
      index = parents[index]
    }
    return index
  }
  // Keep each partition's representatives in first-seen order so a candidate that must scan
  // several partitions still joins the same representative a single-bucket scan would pick.
  type RepresentativeEntry = { root: number; sequence: number }
  let sequence = 0
  const partitionEntries = new Map<string, RepresentativeEntry[]>()
  const orderedEntries = new Map<string, RepresentativeEntry[]>()
  const appendEntry = (
    map: Map<string, RepresentativeEntry[]>,
    key: string,
    entry: RepresentativeEntry
  ): void => {
    const entries = map.get(key)
    if (entries) entries.push(entry)
    else map.set(key, [entry])
  }
  const mergeEntries = (
    left: RepresentativeEntry[],
    right: RepresentativeEntry[]
  ): RepresentativeEntry[] => {
    if (left.length === 0) return right
    if (right.length === 0) return left
    const merged: RepresentativeEntry[] = []
    let l = 0
    let r = 0
    while (l < left.length && r < right.length)
      merged.push(left[l].sequence < right[r].sequence ? left[l++] : right[r++])
    if (l < left.length) merged.push(...left.slice(l))
    if (r < right.length) merged.push(...right.slice(r))
    return merged
  }
  const join = (left: number, right: number): void => {
    left = root(left)
    right = root(right)
    if (left === right) return
    for (const [scheme, values] of identifiers[left]) {
      const other = identifiers[right].get(scheme)
      if (other && (values.size !== other.size || [...values].some((value) => !other.has(value))))
        return
    }
    parents[right] = left
    for (const [scheme, values] of identifiers[right]) identifiers[left].set(scheme, values)
  }
  const candidateKeys = candidates.map((item, index) => {
    const itemKeys = item.identifiers
      .filter(({ scheme }) => identifiers[index].has(scheme))
      .map(({ scheme, normalizedValue }) => `${item.itemType}:${scheme}:${normalizedValue}`)
    const author = item.creators[0]?.creator
    const authorKey = author
      ? normalize(author.literalName || `${author.familyName} ${author.givenName.slice(0, 1)}`)
      : ''
    if (normalize(item.title) && item.issuedYear !== null && authorKey) {
      itemKeys.push(
        JSON.stringify([item.itemType, normalize(item.title), item.issuedYear, authorKey])
      )
    }
    return itemKeys
  })
  // An identity scheme present in every original member of a key can never change during
  // compatible joins. Partition by those values before scanning representatives. This also
  // works when components acquire additional schemes through other keys.
  const commonSchemes = new Map<string, string[]>()
  const schemeCounts = new Map<string, Map<string, number>>()
  candidateKeys.forEach((itemKeys, index) => {
    for (const key of itemKeys) {
      const previous = commonSchemes.get(key)
      commonSchemes.set(
        key,
        previous
          ? previous.filter((scheme) => identifiers[index].has(scheme))
          : [...identifiers[index].keys()].sort()
      )
      const counts = schemeCounts.get(key) ?? new Map<string, number>()
      for (const scheme of identifiers[index].keys())
        counts.set(scheme, (counts.get(scheme) ?? 0) + 1)
      schemeCounts.set(key, counts)
    }
  })
  // One member missing a scheme must not collapse the whole key. Split the members that carry
  // the best-represented non-common scheme; members missing it are compared against every
  // partition, so known-conflicting values never compare pairwise.
  const partialSchemes = new Map<string, string>()
  for (const [key, counts] of schemeCounts) {
    const common = new Set(commonSchemes.get(key))
    let partial: string | undefined
    let coverage = 0
    for (const [scheme, count] of counts) {
      if (common.has(scheme)) continue
      if (!partial || count > coverage || (count === coverage && scheme < partial)) {
        partial = scheme
        coverage = count
      }
    }
    if (partial) partialSchemes.set(key, partial)
  }
  const partitionKey = (index: number, originalKey: string, absentPartial = false): string => {
    const partial = partialSchemes.get(originalKey)
    return JSON.stringify([
      originalKey,
      commonSchemes
        .get(originalKey)!
        .map((scheme) => [scheme, [...identifiers[index].get(scheme)!].sort()]),
      partial
        ? [
            partial,
            !absentPartial && identifiers[index].has(partial)
              ? [...identifiers[index].get(partial)!].sort()
              : null
          ]
        : null
    ])
  }
  candidateKeys.forEach((itemKeys, index) => {
    for (const originalKey of itemKeys) {
      const partition = partitionKey(index, originalKey)
      const partial = partialSchemes.get(originalKey)
      let entries: RepresentativeEntry[]
      if (!partial) entries = partitionEntries.get(partition) ?? []
      else if (!identifiers[index].has(partial)) entries = orderedEntries.get(originalKey) ?? []
      else
        entries = mergeEntries(
          partitionEntries.get(partition) ?? [],
          partitionEntries.get(partitionKey(index, originalKey, true)) ?? []
        )
      const representatives = new Set<number>()
      for (const entry of entries) representatives.add(root(entry.root))
      for (const previous of representatives) join(previous, index)
      const current = { root: root(index), sequence: sequence++ }
      appendEntry(partitionEntries, partition, current)
      appendEntry(orderedEntries, originalKey, current)
    }
  })
  const groups = new Map<number, DuplicateCandidate[]>()
  candidates.forEach((item, index) => {
    const key = root(index)
    const group = groups.get(key) ?? []
    group.push(item)
    groups.set(key, group)
  })
  return [...groups.values()].flatMap((group) => {
    if (group.length < 2) return []
    const first = group[0]
    const sharedIdentifier = first.identifiers.some(
      ({ scheme, normalizedValue }) =>
        identitySchemes.has(scheme) &&
        group.every((item) =>
          item.identifiers.some(
            (identifier) =>
              identifier.scheme === scheme && identifier.normalizedValue === normalizedValue
          )
        )
    )
    return [
      {
        id: group.map(({ id }) => id).sort()[0],
        title: first.title,
        itemIds: group.map(({ id }) => id),
        match: sharedIdentifier ? ('identifier' as const) : ('metadata' as const)
      }
    ]
  })
}
