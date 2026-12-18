import { join } from 'node:path'

// Durable directories that follow the relocatable data root. Keep runtime separate: installed
// environments can contain hardcoded absolute paths and must be rebuilt after a storage move.
// Each entry is its own Storage usage category (see STORAGE_USAGE_CATEGORY_KEYS).
export const RELOCATABLE_DATA_DIRS = [
  'artifacts',
  'compute',
  'content',
  'delegation',
  'literature',
  'notebooks',
  'models',
  'research-video-jobs',
  'research-video-presentations',
  'pdf-structure',
  'execution-file-evidence',
  'uploads',
  'workspaces'
] as const

// Durable data-root directories that move with the data root but are reported inside another usage
// category rather than as their own row: immutable Notebook execution input copies
// (notebook-inputs/<project>/<session>, counted under Notebooks) and the no-project execution
// evidence blob pool (counted under Execution evidence; its blobs can be hard links of files under
// uploads/ and artifacts/, which the migration copy preserves when the destination supports links).
// Codex bridge checkpoints move alongside the session data they authorize.
export const SUPPLEMENTAL_RELOCATABLE_DATA_DIRS = [
  'notebook-inputs',
  'execution-file-evidence-blobs',
  'codex-bridge-cache'
] as const

// Read/move/delete only. New evidence is written exclusively to execution-file-evidence/.
export const LEGACY_RELOCATABLE_DATA_DIRS = ['notebook-file-evidence'] as const
export const MIGRATABLE_DATA_DIRS = [
  ...RELOCATABLE_DATA_DIRS,
  ...SUPPLEMENTAL_RELOCATABLE_DATA_DIRS,
  ...LEGACY_RELOCATABLE_DATA_DIRS
] as const

export const DATA_ROOT_DIRS = [
  ...RELOCATABLE_DATA_DIRS,
  ...SUPPLEMENTAL_RELOCATABLE_DATA_DIRS,
  'runtime'
] as const

// runtime/ is not copied wholesale (env prefixes and mutable inventory-cache keys bake absolute
// paths), but its pkgs cache IS relocatable inert data — copied so envs can be rebuilt offline at the
// new root from their exported locks. Immutable Environment manifests and per-run locks are copied
// separately because Notebook and Artifact provenance reference them by checksum. The repair-required
// registry is also relocatable: managed keys use environment names, while external keys continue to
// name the same user-owned runtimes. npm's relative command links and package tree survive
// relocation; its download cache does not. Nested paths are intentional: copyAndVerify mirrors
// `from/<path>` → `to/<path>` and accepts regular files as roots.
export const RUNTIME_PKGS_DIR = join('runtime', 'pkgs')
export const RUNTIME_NPM_DIR = join('runtime', 'npm')
export const RUNTIME_REPAIR_REGISTRY_FILE = join('runtime', '.repair-required.json')
export const RUNTIME_ENVIRONMENT_MANIFESTS_DIR = join(
  'runtime',
  'provenance',
  'environment-manifests'
)
export const RUNTIME_ENVIRONMENT_LOCKS_DIR = join('runtime', 'provenance', 'environment-locks')

// A staged data root must not be adopted as an active location.
export const MIGRATION_MARKER_FILENAME = '.open-science-migration.json'

// Every data-root path a storage move copies, in copy order. The migration engine and the Storage
// usage estimate of the move size both derive from this one list.
export const DATA_ROOT_MIGRATION_PATHS = [
  ...MIGRATABLE_DATA_DIRS,
  RUNTIME_ENVIRONMENT_MANIFESTS_DIR,
  RUNTIME_ENVIRONMENT_LOCKS_DIR,
  RUNTIME_REPAIR_REGISTRY_FILE,
  RUNTIME_NPM_DIR,
  RUNTIME_PKGS_DIR
] as const
