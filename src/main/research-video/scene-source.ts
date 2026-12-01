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

const MAX_SCENE_LAYERS = 32
const SCENE_LAYER_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u

export type SceneFile = {
  id: string
  versionId: string
  versionNumber?: number
  name: string
  storageKey: string
  checksum?: string
  messageId?: string | null
  source: 'artifact' | 'upload'
  size: number
}

export async function stageSceneVideoSource(
  source: ResearchVideoSessionSource,
  session: PersistedChatSession,
  dataRoot: string,
  job: string | undefined,
  signal: AbortSignal,
  loadFiles?: (session: PersistedChatSession) => Promise<SceneFile[]>
): Promise<ResearchVideoSessionSource> {
  if (![session.projectId, session.id].every((id) => SAFE_SEGMENT_PATTERN.test(id)))
    throw new Error('Invalid research session')
  const branchMessages =
    session.conversationGraph && source.provenance.branchId
      ? resolveMessageBranchPath(session.conversationGraph, source.provenance.branchId)
      : session.messages
  const sourceMessageIds = new Set(source.messages.map((m) => m.id))
  const artifacts = new Map(session.artifacts?.map((a) => [a.id, a]))
  const linked = new Set<string>()
  const legacy: SceneFile[] = []
  for (const message of branchMessages.filter((m) => sourceMessageIds.has(m.id)).reverse()) {
    for (const id of [...(message.artifactIds ?? [])].reverse()) {
      const a = artifacts.get(id)
      if (a?.kind !== 'managed-file' || !a.name) continue
      linked.add(a.artifactId ?? id)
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
    for (const upload of message.uploads ?? []) linked.add(upload.id)
  }

  const files = loadFiles
    ? (await loadFiles(session)).filter(
        (f) => linked.has(f.id) && (!f.messageId || sourceMessageIds.has(f.messageId))
      )
    : []
  const current = new Set(files.map((f) => f.id))
  files.push(...legacy.filter((f) => !current.has(f.id)))
  // The branch traversal above visits the most recent scene attachment first.
  const rank = new Map(Array.from(linked, (id, index) => [id, index]))
  files.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!)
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
    if (f.checksum && f.checksum !== sha256) throw new Error('Research scene content changed.')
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
