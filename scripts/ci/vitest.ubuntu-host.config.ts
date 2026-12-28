import { relative } from 'node:path'
import { mergeConfig } from 'vitest/config'
import { BaseSequencer, type TestSpecification } from 'vitest/node'
import rootConfig from '../../vitest.config'

// Rounded median seconds per file from Ubuntu host blobs for PRs 4763, 4764, 4769 and
// 4772. The other files had a median near one second. Weights affect placement only.
const secondsByPath = new Map<string, number>([
  ['src/renderer/src/pages/literature/LiteratureLibraryPage.render.test.tsx', 426],
  ['src/main/session-package/service.test.ts', 119],
  ['src/main/session-persistence/projection.test.ts', 115],
  ['src/main/artifacts/provenance-repository.test.ts', 114],
  ['src/main/acp/permission-broker-registry.test.ts', 113],
  ['src/main/project-files/repository.test.ts', 101],
  ['src/main/storage/content-repository.test.ts', 96],
  ['src/main/notebook/code-risk-admission.test.ts', 93],
  ['src/main/session-package/deletion.test.ts', 87],
  ['src/main/memory/service.test.ts', 81],
  ['src/main/database/database-storage-failures.test.ts', 78],
  ['src/main/literature/pdf-attachment-reliability.test.ts', 75]
])

class UbuntuHostSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard
    if (!shard) return files
    const entries = files.map((spec) => {
      const path = relative(this.ctx.config.root, spec.moduleId).replaceAll('\\', '/')
      return { spec, path, seconds: secondsByPath.get(path) ?? 1.1 }
    })
    if (!entries.some(({ path }) => secondsByPath.has(path))) return super.shard(files)

    entries.sort(
      (a, b) =>
        b.seconds - a.seconds ||
        a.path.localeCompare(b.path, 'en') ||
        a.spec.project.name.localeCompare(b.spec.project.name, 'en')
    )
    const loads = Array<number>(shard.count).fill(0)
    const selected: TestSpecification[] = []
    for (const { spec, seconds } of entries) {
      const index = loads.indexOf(Math.min(...loads))
      loads[index] += seconds
      if (index + 1 === shard.index) selected.push(spec)
    }
    return selected
  }
}

export default mergeConfig(rootConfig, { test: { sequence: { sequencer: UbuntuHostSequencer } } })
