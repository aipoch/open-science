import engines from '../../../build/dictation-engines.json'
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
const source =
  'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07'
const weights = [
  {
    file: 'model.int8.onnx',
    url: source + '/model.int8.onnx',
    size: 239233841,
    sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51'
  },
  {
    file: 'tokens.txt',
    url: source + '/tokens.txt',
    size: 315894,
    sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc'
  },
  {
    file: 'sensevoice-license.txt',
    url: 'https://raw.githubusercontent.com/modelscope/FunASR/58830eca4012644aac0c3218c3ccc7d98f003fda/MODEL_LICENSE',
    size: 5306,
    sha256: '7dba975a2069691db4992b0592d70828b330d2f8a30a71450f4e152a554e84f8'
  }
]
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
    assets: [...engine.assets, ...weights]
  })
  return {
    recommended: compatible && withWeights(compatible),
    recognized: Object.values(releases).flat().map(withWeights)
  }
}

const whisperSource =
  'https://huggingface.co/csukuangfj/sherpa-onnx-whisper-base/resolve/bb53ee204431c90d314c1cc08d28d23e5b7927cc'
export const whisperRevision: LocalModelRevision = {
  revision: 'whisper-base-int8-bb53ee2',
  assets: [
    {
      file: 'base-encoder.int8.onnx',
      size: 29120534,
      sha256: '0b8fb1304b6109976038efff5ace81720e00386f3ff6b54ee8c75291ca0a1e11',
      url: whisperSource + '/base-encoder.int8.onnx'
    },
    {
      file: 'base-decoder.int8.onnx',
      size: 130672026,
      sha256: '9759d217388a01b3a4c7c15533201067b48ae819c4daafc8624e64b9409dc02d',
      url: whisperSource + '/base-decoder.int8.onnx'
    },
    {
      file: 'base-tokens.txt',
      size: 816730,
      sha256: 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126',
      url: whisperSource + '/base-tokens.txt'
    },
    {
      file: 'whisper-license.txt',
      size: 1063,
      sha256: 'b5d65a59060e68c4ff940e1eddfa6f94b2d68fdf58ed7f4dd57721c997e35e9d',
      url: 'https://raw.githubusercontent.com/openai/whisper/86098128c0b4f24f0e2aa2994de830614b474227/LICENSE'
    }
  ]
}
