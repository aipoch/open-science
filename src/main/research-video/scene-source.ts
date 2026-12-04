import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { basename, join, relative, sep } from 'node:path'
import { parse } from 'parse5'
import { readVideoSourceFile, type ResearchVideoSessionSource } from '@aipoch/research-film'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { SAFE_SEGMENT_PATTERN } from '../artifacts/storage-layout'

const MAX_SCENE_LAYERS = 32
const SCENE_LAYER_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u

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
    // The producer places its declaration in the first 8 KiB, before embedded scene assets.
    const document = parse(bytes.subarray(0, 8192).toString('utf8'))
    const html = document.childNodes.find((node) => 'tagName' in node && node.tagName === 'html')
    const head =
      html && 'childNodes' in html && html.childNodes.find((node) => node.nodeName === 'head')
    const declaration =
      head &&
      'childNodes' in head &&
      head.childNodes.find(
        (node) =>
          'attrs' in node &&
          node.nodeName === 'meta' &&
          node.attrs.some(({ name, value }) => name === 'name' && value === 'open-science-film') &&
          node.attrs.some(({ name, value }) => name === 'content' && value === 'scene-v1')
      )
    if (!declaration || !('attrs' in declaration)) continue
    const controls = declaration.attrs.find(({ name }) => name === 'data-layers')?.value
    const layers = controls === undefined ? [] : controls.trim().split(/\s+/u)
    if (layers.length > MAX_SCENE_LAYERS || layers.some((name) => !SCENE_LAYER_NAME.test(name)))
      continue
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (artifact.sha256 && artifact.sha256 !== sha256)
      throw new Error('Research scene content changed.')
    if (job) await writeFile(join(job, 'scene.html'), bytes, { flag: 'wx', mode: 0o600, signal })
    return {
      ...source,
      scene: {
        artifactId: id,
        filename: basename(artifact.name),
        versionNumber: artifact.versionNumber,
        sha256,
        size: bytes.length,
        layers
      }
    }
  }
  return { ...source, scene: undefined }
}
