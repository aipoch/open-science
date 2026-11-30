import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { basename, join, relative, sep } from 'node:path'
import {
  inspectSceneAdapter,
  readVideoSourceFile,
  type ResearchVideoSessionSource
} from '@aipoch/research-film'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { SAFE_SEGMENT_PATTERN } from '../artifacts/storage-layout'

/** A playable HTML Artifact on the selected branch may supply the scene geometry. */
export async function stageSceneVideoSource(
  source: ResearchVideoSessionSource,
  session: PersistedChatSession,
  dataRoot: string,
  job: string | undefined,
  signal: AbortSignal
): Promise<ResearchVideoSessionSource> {
  if (!SAFE_SEGMENT_PATTERN.test(session.projectId)) throw new Error('Invalid research Project')
  const root = join(dataRoot, 'artifacts', session.projectId)
  const artifacts = new Map(session.artifacts?.map((artifact) => [artifact.id, artifact]))
  const ids = new Set(source.messages.flatMap((message) => message.artifactIds).reverse())
  for (const id of ids) {
    const artifact = artifacts.get(id)
    if (artifact?.kind !== 'managed-file' || !artifact.name || !/\.html?$/iu.test(artifact.name))
      continue
    signal.throwIfAborted()
    const bytes = await readVideoSourceFile(
      root,
      relative(root, artifact.path).split(sep).join('/')
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (!bytes) continue
    const html = bytes.toString('utf8')
    const hasBridge =
      html.includes('tour-frame') && html.includes('tour-ready') && html.includes('tour-painted')
    const native = inspectSceneAdapter(html)
    if (
      !native &&
      !hasBridge &&
      !/\battachSceneTour\s*\(\s*\{/u.test(html) &&
      !(/<canvas\b/iu.test(html) && /\bfunction\s+draw\s*\(\s*\w+\s*,/u.test(html))
    )
      continue
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (artifact.sha256 && artifact.sha256 !== sha256)
      throw new Error('Research scene content changed.')
    if (job) await writeFile(join(job, 'scene.html'), bytes, { flag: 'wx', mode: 0o600, signal })
    return {
      ...source,
      scene: {
        exhibits: native?.exhibits,
        interaction: native?.interaction,
        artifactId: id,
        filename: basename(artifact.name),
        versionNumber: artifact.versionNumber,
        sha256,
        size: bytes.length,
        layers: native
          ? []
          : Array.from(
              html.matchAll(/^let\s+([A-Za-z_$][\w$]*)\s*=\s*[01]\s*;/gmu),
              (match) => match[1]!
            )
      }
    }
  }
  return { ...source, scene: undefined }
}
