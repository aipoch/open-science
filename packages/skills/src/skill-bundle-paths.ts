import { isAppOwnedSkillRootFile } from './skill-import-limits'

const MAX_SKILL_MANIFEST_ROOT_SEGMENTS = 3

// A directly importable Skill root may be at the archive root or under at most three wrapper
// directories. Keep this predicate shared by full discovery and prompt-time ZIP sniffing so the
// prompt never advertises a package whose preview will later contain no candidates.
const skillManifestRootPath = (path: string): string | undefined => {
  const segments = path.split('/')
  if (
    segments.length > MAX_SKILL_MANIFEST_ROOT_SEGMENTS + 1 ||
    segments[segments.length - 1].toLowerCase() !== 'skill.md'
  ) {
    return undefined
  }
  return segments.slice(0, -1).join('/')
}

const isSkillManifestPath = (path: string): boolean => skillManifestRootPath(path) !== undefined

// Keeps only the shallowest manifest root on each branch. A nested SKILL.md beneath another root is
// that outer Skill's resource, not a second candidate — even when the outer manifest later proves
// invalid. Both full discovery and prompt-time sniffing must apply this before parsing names.
export const selectSkillManifests = (paths: Iterable<string>): Map<string, string> => {
  const candidates = new Map<string, string>()
  for (const path of paths) {
    const root = skillManifestRootPath(path)
    if (root !== undefined) candidates.set(root, path)
  }

  return new Map(
    [...candidates]
      .filter(([root]) => {
        if (root === '') return true
        const segments = root.split('/')
        for (let length = 0; length < segments.length; length += 1) {
          if (candidates.has(segments.slice(0, length).join('/'))) return false
        }
        return true
      })
      .sort(([left], [right]) => left.localeCompare(right))
  )
}

const selectSkillManifestRoots = (paths: Iterable<string>): string[] => [
  ...selectSkillManifests(paths).keys()
]

const assertOrdinarySkillPaths = (paths: Iterable<string>): void => {
  const seen = new Set<string>()
  for (const path of paths) {
    const normalized = path.normalize('NFC').toLowerCase()
    if (seen.has(normalized)) throw new Error(`Duplicate file path in skill import: ${path}`)
    seen.add(normalized)
    if (isAppOwnedSkillRootFile(path)) {
      throw new Error(`Skill import may not include the reserved file ${path}.`)
    }
  }
  for (const path of seen) {
    for (let end = path.lastIndexOf('/'); end > 0; end = path.lastIndexOf('/', end - 1)) {
      if (seen.has(path.slice(0, end)))
        throw new Error('Conflicting file and directory at the same path in skill import.')
    }
  }
}

export {
  assertOrdinarySkillPaths,
  isSkillManifestPath,
  MAX_SKILL_MANIFEST_ROOT_SEGMENTS,
  selectSkillManifestRoots,
  skillManifestRootPath
}
