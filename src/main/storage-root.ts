import { runtimeMetadata } from './runtime-metadata'
import { existsSync, lstatSync } from 'node:fs'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'

import { directoryHasFiles } from './storage/location-evidence'
import { MANAGED_WORKSPACE_OWNERSHIP_DIR } from './storage/managed-workspace-ownership-dir'
import { MIGRATABLE_DATA_DIRS, MIGRATION_MARKER_FILENAME } from './storage/data-directories'
import { dataLocationIdentity } from './storage/data-location-identity'

import { resolveBootstrapConfigRoot, resolveConfigRootOverride } from './storage/config-root'
import { DataLocationSelectionError, hasDataRootContent } from './storage/data-location-selection'
export { DataLocationSelectionError } from './storage/data-location-selection'

// Fixed config root shared with the pre-Electron bootstrap. Never relocated with research data.
const resolveConfigRoot = (): string =>
  resolveBootstrapConfigRoot(() => runtimeMetadata().homePath, runtimeMetadata().packaged)

// Legacy alias retained for source compatibility. New production call sites use resolveConfigRoot.
const resolveStorageRoot = resolveConfigRoot

// Visible, no-space data folder name. NO space: runtime/ holds conda/venv whose tools break on
// spaced paths. dev gets a suffix so it never shares data with a packaged build.
const dataFolderName = (): string =>
  runtimeMetadata().packaged ? 'Open-Science' : 'Open-Science-DEV'
const legacyDataFolderName = (): string =>
  runtimeMetadata().packaged ? 'OpenScience' : 'OpenScience-DEV'

// The data root the app derives from a user-picked (or default) parent directory: always
// `<parent>/<dataFolderName()>` for a new location. Verified existing roots are adopted directly
// by dataRootForPicked without appending a second product folder.
const dataRootForParent = (parent: string): string => join(parent, dataFolderName())

const defaultDataParent = (): string =>
  resolveConfigRootOverride(runtimeMetadata().packaged) ?? runtimeMetadata().homePath

// Explicitly picked old and custom roots are validated by the migration/adoption owner. Preserve
// their exact location; selecting a root must not append a second brand directory.
const dataRootForPicked = (picked: string): string => {
  const resolved = resolve(picked)
  const name = basename(resolved)
  const folder = dataFolderName()
  const isDataFolder = [folder, legacyDataFolderName()].some((candidate) =>
    process.platform === 'win32'
      ? name.toLowerCase() === candidate.toLowerCase()
      : name === candidate
  )
  if (isDataFolder) return resolved
  const candidates = [join(resolved, folder), join(resolved, legacyDataFolderName())].filter(
    hasDataRootContent
  )
  // A generic models/uploads/runtime directory is common outside this application. Only saved
  // choices or application ownership receipts can make an unbranded selection a root itself.
  // The adoption owner validates receipt contents before allowing a pointer switch.
  const direct =
    (configuredDataRoot !== undefined && samePath(resolved, resolve(configuredDataRoot))) ||
    samePath(resolved, resolveConfigRoot()) ||
    directoryHasFiles(join(resolved, 'workspaces', MANAGED_WORKSPACE_OWNERSHIP_DIR))
  if (candidates.length > 1 || (direct && candidates.length))
    throw new DataLocationSelectionError(
      `Multiple data locations exist. Select the exact data folder:\n${[...(direct ? [resolved] : []), ...candidates].join('\n')}`
    )
  if (!direct && !candidates.length && hasDataRootContent(resolved))
    throw new DataLocationSelectionError(
      `Cannot verify existing data locations. Select or recover the original folder before restarting:\n${resolved}`
    )
  return direct ? resolved : (candidates[0] ?? join(resolved, folder))
}

// The new default is only an onboarding choice. Completed legacy installs are resolved separately.
const computeDefaultDataRoot = (): string => dataRootForParent(defaultDataParent())

// Path equality that respects the platform filesystem: case-insensitive on Windows (NTFS paths are
// case-insensitive), exact elsewhere. Used for the isDefault check and the same/inside-folder
// guards so a differently-cased path to the SAME folder on Windows isn't mistaken for a different
// location — which would drop the "default location" tag, or let a migration target slip past the
// "outside the current data folder" guard.
const samePath = (a: string, b: string): boolean =>
  process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b

// True when `child` is `parent` itself or nested inside it (both resolved/absolute), using the same
// platform-aware casing as samePath so a nested target isn't missed on Windows.
const isPathInsideOrEqual = (parent: string, child: string): boolean => {
  if (samePath(parent, child)) return true
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`
  return process.platform === 'win32'
    ? child.toLowerCase().startsWith(prefix.toLowerCase())
    : child.startsWith(prefix)
}

// Before onboarding, a packaged Windows CLI could store uploads under the explicit
// default config root. A later launch without the flag shares the same project database.
const unconfiguredDefault = (): string => {
  const fallback = computeDefaultDataRoot()
  if (
    process.platform !== 'win32' ||
    !runtimeMetadata().packaged ||
    process.env.OPEN_SCIENCE_E2E_STORAGE_ROOT?.trim()
  )
    return fallback
  const home = runtimeMetadata().homePath
  const config = resolveConfigRoot()
  if (!samePath(resolve(config), resolveBootstrapConfigRoot(home, true, {}))) return fallback

  const desktop = dataRootForParent(home)
  const alternate = samePath(fallback, desktop) ? dataRootForParent(config) : desktop
  const candidates = [fallback, alternate]
  // Validate the fallback before taking the shortcut for a missing alternate.
  for (const root of candidates) {
    const entry = lstatSync(root, { throwIfNoEntry: false })
    if (!entry) {
      if (root === alternate) return fallback
      continue
    }
    if (
      !entry.isDirectory() ||
      lstatSync(join(root, MIGRATION_MARKER_FILENAME), { throwIfNoEntry: false })
    )
      throw new DataLocationSelectionError(
        `Cannot verify existing data locations. Select or recover the original folder before restarting:\n${root}`
      )
  }
  return populatedRoot(candidates) ?? fallback
}

const populatedRoot = (candidates: string[]): string | undefined => {
  const physicalLocations = new Set<string>()
  const populated = candidates.filter((root) => {
    if (!MIGRATABLE_DATA_DIRS.some((dir) => directoryHasFiles(join(root, dir)))) return false
    const physicalPath = dataLocationIdentity(root)
    if (physicalLocations.has(physicalPath)) return false
    physicalLocations.add(physicalPath)
    return true
  })
  // Releases with the same settings schema used different implicit roots. Neither copy
  // is authoritative when both contain data; persisting either would hide the other.
  if (populated.length > 1)
    throw new DataLocationSelectionError(
      `Multiple data locations exist. Select or recover the original data folder before restarting:\n${populated.join('\n')}`
    )
  return populated[0]
}

// Relocatable data root. Cached once at startup from settings (a change requires a restart), so this
// stays a synchronous pure getter for every downstream consumer.
let cachedDataRoot: string | undefined
let configuredDataRoot: string | undefined

const initDataRoot = (settingsDataRoot: unknown, onboardingCompletedAt?: number): void => {
  const unset =
    settingsDataRoot == null ||
    (typeof settingsDataRoot === 'string' && settingsDataRoot.trim() === '')
  if (!unset && (typeof settingsDataRoot !== 'string' || !isAbsolute(settingsDataRoot)))
    throw new DataLocationSelectionError(
      'The saved data location (dataRoot) is invalid. Restore its absolute path before restarting.'
    )
  configuredDataRoot = unset ? undefined : (settingsDataRoot as string)
  // 历史数据路径，属于品牌改名豁免项，禁止随展示品牌修改。
  const legacyDefault = (): string => {
    const configRoot = resolveConfigRoot()
    const homeDefault = join(defaultDataParent(), legacyDataFolderName())
    const legacyUsedConfig =
      MIGRATABLE_DATA_DIRS.some(
        (dir) => lstatSync(join(configRoot, dir), { throwIfNoEntry: false }) !== undefined
      ) && !existsSync(join(configRoot, legacyDataFolderName()))
    const candidates = [
      // The nested branded-folder guard only decides the empty-marker fallback. Older
      // research in the config root still needs conflict detection before pinning a pointer.
      configRoot,
      homeDefault,
      ...(!runtimeMetadata().packaged ? [join(defaultDataParent(), 'OpenScience-dev')] : []),
      // 0.31 ignored ordinary config overrides when resolving its implicit home root.
      // The dedicated E2E override is an isolation boundary and must never inspect real home.
      ...(!process.env.OPEN_SCIENCE_E2E_STORAGE_ROOT?.trim()
        ? [
            join(runtimeMetadata().homePath, legacyDataFolderName()),
            ...(!runtimeMetadata().packaged
              ? [join(runtimeMetadata().homePath, 'OpenScience-dev')]
              : [])
          ]
        : [])
    ]
    return populatedRoot(candidates) ?? (legacyUsedConfig ? configRoot : homeDefault)
  }
  cachedDataRoot =
    configuredDataRoot ??
    (onboardingCompletedAt !== undefined ? legacyDefault() : unconfiguredDefault())
}

// Before initDataRoot has run (early callers, tests), fall back to computeDefaultDataRoot()
// directly rather than exposing an uninitialized/undefined root.
const resolveDataRoot = (): string => cachedDataRoot ?? computeDefaultDataRoot()

export {
  resolveStorageRoot,
  resolveConfigRoot,
  resolveDataRoot,
  initDataRoot,
  dataFolderName,
  dataRootForParent,
  dataRootForPicked,
  computeDefaultDataRoot,
  defaultDataParent,
  samePath,
  isPathInsideOrEqual,
  hasDataRootContent
}
