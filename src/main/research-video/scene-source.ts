import type { SessionFileVersion, SessionFileRef } from '../project-files/session-file-versions'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { basename, join, relative, sep } from 'node:path'
import { parse } from 'parse5'
import {
  inspectSceneAdapter,
  readVideoSourceFile,
  type ResearchVideoSessionSource
} from '@aipoch/research-film'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { resolveMessageBranchPath } from '../../shared/conversation-graph'
import { SAFE_SEGMENT_PATTERN } from '../artifacts/storage-layout'
import { FilmDiagnosticError } from './diagnostics'

const MAX_SCENE_LAYERS = 32
const SCENE_LAYER_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u

export async function stageSceneVideoSource(
  source: ResearchVideoSessionSource,
  session: PersistedChatSession,
  dataRoot: string,
  job: string | undefined,
  signal: AbortSignal,
  loadFiles?: (
    session: PersistedChatSession,
    refs: SessionFileRef[]
  ) => Promise<SessionFileVersion[]>
): Promise<ResearchVideoSessionSource> {
  if (![session.projectId, session.id].every((id) => SAFE_SEGMENT_PATTERN.test(id)))
    throw new Error('Invalid research session')
  const branchMessages =
    session.conversationGraph && source.provenance.branchId
      ? resolveMessageBranchPath(session.conversationGraph, source.provenance.branchId)
      : session.messages
  const sourceMessageIds = new Set(source.messages.map((m) => m.id))
  const artifacts = new Map(session.artifacts?.map((a) => [a.id, a]))
  const linked = new Map<string, SessionFileRef>()
  const link = (ref: SessionFileRef): void => {
    const key = ref.source + ':' + ref.id
    if (!linked.has(key)) linked.set(key, ref)
  }
  // An unscoped file edit cannot be attributed to just one of several conversation branches.
  const singleHistory =
    !session.forkOrigin &&
    !session.forkHeadMessageId &&
    (!session.conversationGraph || session.conversationGraph.branches.length === 1)
  const legacy: SessionFileVersion[] = []
  for (const message of branchMessages.filter((m) => sourceMessageIds.has(m.id)).reverse()) {
    for (const id of [...(message.artifactIds ?? [])].reverse()) {
      const a = artifacts.get(id)
      if (a?.kind !== 'managed-file' || !a.name) continue
      link({
        source: 'artifact',
        id: a.artifactId ?? id,
        versionId: a.versionId,
        ...(singleHistory && /\.html?$/iu.test(a.name) && { followSceneEdits: true })
      })
      if (!loadFiles || !a.artifactId)
        legacy.push({
          id: a.artifactId ?? id,
          versionId: a.versionId ?? id,
          name: a.name,
          source: 'artifact',
          versionNumber: a.versionNumber,
          checksum: a.sha256,
          size: a.size ?? 0,
          storageKey: relative(dataRoot, a.path).split(sep).join('/')
        })
    }
    for (const upload of message.uploads ?? [])
      link({ source: 'upload', id: upload.id, versionId: upload.versionId })
  }

  const refs = [...linked.values()]
  const rows = loadFiles ? await loadFiles(session, refs) : []
  const filesByKey = new Map<string, SessionFileVersion>()
  for (const file of [...rows, ...legacy]) {
    const key = file.source + ':' + file.id
    const ref = linked.get(key)
    if (
      !ref ||
      (ref.versionId &&
        ref.versionId !== file.versionId &&
        !(ref.followSceneEdits && file.editedFromVersionId === ref.versionId))
    )
      continue
    if (file.messageId && !sourceMessageIds.has(file.messageId)) continue
    if (!filesByKey.has(key)) filesByKey.set(key, file)
  }
  // Map insertion order follows the most recent attachment on the selected branch.
  const files = [...linked.keys()].flatMap((key) => filesByKey.get(key) ?? [])
  const material: NonNullable<ResearchVideoSessionSource['materials']> = []
  let scene: ResearchVideoSessionSource['scene']
  for (const f of files) {
    signal.throwIfAborted()
    if (!SAFE_SEGMENT_PATTERN.test(f.id)) throw new Error('Invalid scene file identity.')
    const prefix = f.source === 'upload' ? 'uploads' : 'artifacts'
    const root = join(dataRoot, prefix, session.projectId)
    const path = relative(root, join(dataRoot, f.storageKey)).split(sep).join('/')
    if (!/\.html?$/iu.test(f.name)) {
      let text: string | undefined
      if (/\.(md|txt|csv|tsv|json)$/iu.test(f.name) && f.size > 0 && f.size <= 128 * 1024) {
        const bytes = await readVideoSourceFile(root, path)
        if (f.checksum && createHash('sha256').update(bytes).digest('hex') !== f.checksum)
          throw new Error('Research evidence changed during preparation.')
        text = bytes.toString('utf8')
      }
      material.push({ name: f.name, version: f.versionNumber, text })
      continue
    }
    if (scene) continue
    const bytes = await readVideoSourceFile(root, path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (!bytes) continue
    const html = bytes.toString('utf8')
    const native = inspectSceneAdapter(html)
    // The producer places its declaration in the first 8 KiB, before embedded scene assets.
    const document = parse(bytes.subarray(0, 8192).toString('utf8'))
    const htmlElement = document.childNodes.find(
      (node) => 'tagName' in node && node.tagName === 'html'
    )
    const head =
      htmlElement &&
      'childNodes' in htmlElement &&
      htmlElement.childNodes.find((node) => node.nodeName === 'head')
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
    if (!declaration && !native) continue
    const controls =
      declaration && 'attrs' in declaration
        ? declaration.attrs.find(({ name }) => name === 'data-layers')?.value
        : undefined
    const layers = controls === undefined ? [] : controls.trim().split(/\s+/u)
    if (layers.length > MAX_SCENE_LAYERS || layers.some((name) => !SCENE_LAYER_NAME.test(name)))
      continue
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (f.checksum && f.checksum !== sha256)
      throw new FilmDiagnosticError('asset-changed', 'Research scene content changed.')
    scene = {
      artifactId: f.versionId,
      filename: basename(f.name),
      versionNumber: f.versionNumber,
      sha256,
      size: bytes.length,
      exhibits: native?.exhibits,
      interaction: native?.interaction,
      layers
    }
    if (job) await writeFile(join(job, 'scene.html'), bytes, { flag: 'wx', mode: 0o600, signal })
  }
  return { ...source, scene, materials: material }
}
