import type { PackageRetryTarget } from '../../shared/acp'

// One user turn can span multiple artifact bindings during publication.
export type PackageTurnState = {
  readonly packageRetryTarget?: PackageRetryTarget
  successfulInstalls?: Map<string, { target: string; packages: string[] }>
  refusedPackageLanguages?: Map<string, string | undefined>
  pendingPackageLanguages?: Set<string>
}
