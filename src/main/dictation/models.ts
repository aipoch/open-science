import engines from '../../../build/dictation-engines.json'
import modelAssets from './model-assets.json'
import { execFileSync } from 'node:child_process'
import type { LocalModelRevision } from '../local-models/catalog'

// The release workflow records the final signed bytes. Only reviewed, published targets are enabled.
type EngineCatalog = Readonly<
  Record<string, readonly (LocalModelRevision & { minimumMacOS?: string })[]>
>
let hostMacOS: string | undefined
function macOSVersion(): string {
  if (hostMacOS === undefined) {
    try {
      hostMacOS = execFileSync('/usr/bin/sw_vers', ['-productVersion'], {
        encoding: 'utf8',
        timeout: 1500
      }).trim()
    } catch {
      hostMacOS = ''
    }
  }
  return hostMacOS
}
function supportsMacOS(version: string, minimum?: string): boolean {
  const valid = /^\d+(?:\.\d+){0,2}$/
  if (!minimum || !valid.test(minimum) || !valid.test(version)) return false
  const v = version.split('.').map(Number),
    m = minimum.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const diff = (v[i] ?? 0) - (m[i] ?? 0)
    if (diff) return diff > 0
  }
  return true
}
export function selectDictationEngines(
  target = process.platform + '-' + process.arch,
  releases: EngineCatalog = engines,
  version = macOSVersion
): { recommended?: LocalModelRevision; recognized: LocalModelRevision[] } {
  const current = releases[target] ?? []
  const macOS = current.length && target.startsWith('darwin-') ? version() : undefined
  const compatible = current.find(
    (engine) => macOS === undefined || supportsMacOS(macOS, engine.minimumMacOS)
  )
  // Retain catalog receipts for uninstall, including data moved from another platform.
  const withWeights = (engine: LocalModelRevision): LocalModelRevision => ({
    revision: engine.revision,
    assets: [...engine.assets, ...modelAssets.sensevoice]
  })
  return {
    recommended: compatible && withWeights(compatible),
    recognized: Object.values(releases).flat().map(withWeights)
  }
}

export const whisperRevision: LocalModelRevision = {
  revision: 'whisper-base-int8-bb53ee2',
  assets: modelAssets.whisper
}
