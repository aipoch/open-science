import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, opendir, writeFile, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { z } from 'zod'
import { readFileWithinLimit } from '@aipoch/durable-files'
import { canReuseFileDigest } from '../bounded-file-io'
import {
  expandProjection,
  jsonBytesWithinLimit,
  mapGenerations,
  type EvidenceBody,
  type PackedGeneration,
  type ViewRow
} from './file-evidence-codec.mjs'
import { sha256 } from './provenance-canonical'
import { assertRegularStoragePath } from './provenance-storage'

const hash = z.string().regex(/^[a-f0-9]{64}$/u)
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/u)
const laneKey = z
  .string()
  .regex(
    /^execution-file-evidence\/[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/frames\/[a-zA-Z0-9][a-zA-Z0-9._-]*)?$/u
  )
const rowSchema = z.tuple([
  z.string().min(1).max(4096),
  hash,
  z.number().int().nonnegative().safe()
])
const rowsSchema = z.array(rowSchema).max(10000)
const deltaSchema = z
  .object({
    base: hash,
    changed: rowsSchema,
    removed: z.array(z.string().min(1).max(4096)).max(10000)
  })
  .strict()
const viewSchema = z.union([rowsSchema, deltaSchema])
const origin = z
  .object({ manifestChecksum: hash, activityId: id, evidenceId: id, checksum: hash })
  .strict()
const common = z.object({
  version: z.literal(1),
  activityId: id,
  pre: hash,
  post: hash,
  checksum: hash,
  poolAddressed: z.literal(true).optional(),
  sources: z.array(origin).min(1).max(128).optional()
})
const diskRecord = common.extend({ projection: z.string() }).strict()
const recordSchema = common.extend({ detail: z.string() }).strict()
const laneSchema = z
  .object({
    key: laneKey,
    views: z.record(hash, viewSchema),
    records: z.array(recordSchema).min(1).max(10000)
  })
  .strict()
export const portableEvidenceSchema = z.array(laneSchema).min(1).max(10000)
export type PortableEvidence = z.infer<typeof portableEvidenceSchema>
type Lane = PortableEvidence[number]
type RecordEntry = Lane['records'][number]
const limit = 64 * 1024 ** 2
const expandedLimit = 256 * 1024 ** 2
const invalidEvidence = (): never => {
  throw new Error('Invalid portable execution evidence.')
}
const poolPrefix = (key: string): string => key.split('/').slice(0, 2).join('/')
const laneLogKey = (lane: string): string => lane + '/.shadow-evidence/log.jsonl'
type EvidenceLocation = { lane: string; activity: string }
export const evidenceLocation = (key: string): EvidenceLocation | undefined => {
  const m = /^(.*)\/activity-([^/]+)\/evidence\.json$/u.exec(key)
  return m && laneKey.safeParse(m[1]).success && id.safeParse(m[2]).success
    ? { lane: m[1], activity: m[2] }
    : undefined
}
const activityPrefix = (lane: string, record: RecordEntry): string =>
  record.poolAddressed ? poolPrefix(lane) : lane + '/activity-' + record.activityId
const parseDetail = (detail: string): EvidenceBody => {
  const body = JSON.parse(detail) as EvidenceBody
  if (
    !Array.isArray(body?.relations) ||
    body.relations.length > 10000 ||
    (body.predecessorGenerations !== undefined &&
      (!Array.isArray(body.predecessorGenerations) || body.predecessorGenerations.length > 10000))
  )
    return invalidEvidence()
  return body
}
// Verified expanded listings are immutable. Remember their byte charge so
// cached rows do not need to be serialized and hashed again.
const graphListings = new WeakMap<ViewRow[], { key: string; bytes: number }>()

function checkedListingBytes(rows: ViewRow[], key: string, remaining: number): number {
  const verified = graphListings.get(rows)
  if (verified?.key === key && verified.bytes <= remaining) return verified.bytes
  const bytes = jsonBytesWithinLimit(rows, remaining)
  if (
    rows.length > 10000 ||
    sha256(JSON.stringify(rows)) !== key ||
    rows.some((r, i) => i > 0 && rows[i - 1][0] >= r[0])
  )
    return invalidEvidence()
  return bytes
}

function expandDelta(view: z.infer<typeof deltaSchema>, base: ViewRow[]): ViewRow[] {
  const files = new Map(base.map((row) => [row[0], row]))
  for (const path of view.removed) if (!files.delete(path)) return invalidEvidence()
  for (const row of view.changed) files.set(row[0], row)
  return [...files.values()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
}

// Cache only immutable decoded views. A lane receiving a new encoding has a new view table.
type ResolvedRows = Map<string, { listing: ViewRow[]; depth: number }>
const decodedViews = new WeakMap<Lane['views'], { rows: ResolvedRows; bytes: number }>()
export function viewRows(lane: Lane, key: string, depth = 0, maxBytes = expandedLimit): ViewRow[] {
  if (depth > 64) return invalidEvidence()
  let cache = decodedViews.get(lane.views)
  if (!cache) {
    cache = { rows: new Map(), bytes: 0 }
    decodedViews.set(lane.views, cache)
  }
  const cached = cache.rows.get(key)
  if (cached) {
    if (cached.depth + depth > 64 || cache.bytes > maxBytes) return invalidEvidence()
    return cached.listing
  }
  const view = lane.views[key]
  if (!view) return invalidEvidence()
  let chain = 0
  let rows
  if (Array.isArray(view)) {
    rows = view
    cache.bytes += checkedListingBytes(rows, key, maxBytes - cache.bytes)
  } else {
    const base = viewRows(lane, view.base, depth + 1, maxBytes)
    chain = 1 + cache.rows.get(view.base)!.depth
    rows = expandDelta(view, base)
    cache.bytes += checkedListingBytes(rows, key, maxBytes - cache.bytes)
  }
  if (cache.bytes > expandedLimit) return invalidEvidence()
  cache.rows.set(key, { listing: rows, depth: chain })
  return rows
}

export function compactLaneViews(lane: Lane): Lane {
  const views: Lane['views'] = Object.create(null)
  let previous: string | undefined
  let depth = 0
  for (const key of new Set(lane.records.flatMap((record) => [record.pre, record.post]))) {
    const rows = viewRows(lane, key)
    views[key] = rows
    if (previous && depth < 64) {
      const before = new Map(viewRows(lane, previous).map((row) => [row[0], row]))
      const changed = rows.filter((row) => {
        const old = before.get(row[0])
        before.delete(row[0])
        return old?.[1] !== row[1] || old[2] !== row[2]
      })
      const delta = { base: previous, changed, removed: [...before.keys()] }
      if (JSON.stringify(delta).length < JSON.stringify(rows).length) views[key] = delta
    }
    depth = Array.isArray(views[key]) ? 0 : depth + 1
    previous = key
  }
  return { ...lane, views }
}
export const projectRecord = (lane: Lane, record: RecordEntry, maxBytes?: number): Buffer => {
  const bytes = expandProjection(
    parseDetail(record.detail),
    [viewRows(lane, record.pre, 0, maxBytes), viewRows(lane, record.post, 0, maxBytes)],
    activityPrefix(lane.key, record),
    maxBytes ?? limit
  )
  if (bytes.length > limit || sha256(bytes) !== record.checksum) return invalidEvidence()
  return bytes
}
export type ProjectedRecord = { lane: Lane; record: RecordEntry; bytes: Buffer }
export const indexPortableEvidence = (lanes: PortableEvidence): Map<string, ProjectedRecord> => {
  const index = new Map<string, ProjectedRecord>()
  const seen = new Set<string>()
  let total = 0
  for (const lane of lanes) {
    if (seen.has(lane.key)) return invalidEvidence()
    seen.add(lane.key)
    const used = new Set<string>()
    for (const record of lane.records) {
      const key = lane.key + '/activity-' + record.activityId + '/evidence.json'
      if (
        index.has(key) ||
        index.size >= 10000 ||
        !lane.views[record.pre] ||
        !lane.views[record.post]
      )
        return invalidEvidence()
      const bytes = projectRecord(lane, record)
      total += bytes.length
      if (total > expandedLimit) return invalidEvidence()
      const sidecar = JSON.parse(bytes.toString())
      if (
        sidecar.activityId !== record.activityId ||
        !['notebook-run', 'compute-job'].includes(sidecar.activityKind) ||
        !id.safeParse(sidecar.evidenceId).success
      )
        return invalidEvidence()
      used.add(record.pre)
      used.add(record.post)
      index.set(key, { lane, record, bytes })
    }
    if (used.size !== Object.keys(lane.views).length) return invalidEvidence()
  }
  return index
}

type DiskRecord = z.infer<typeof diskRecord> & { lineBytes: number }
type CachedProjection = { json: string; byteLength: number; detailSize: number }
type EvidenceRead = Buffer | CachedProjection
type CachedView = { stats: BigIntStats; size: number; value: string | Lane['views'][string] }
type CachedLog = { stats: BigIntStats; records: Map<string, DiskRecord[]> }
type EvidenceState = {
  logs: Map<string, CachedLog>
  views: Map<string, CachedView>
  viewBytes: number
  projections: WeakMap<DiskRecord, CachedProjection>
  lane?: { lane: string; stats: BigIntStats }
}
const MAX_CACHED_LOG_BYTES = 1024 * 1024
const MAX_CACHED_VIEW_BYTES = 1024 * 1024
const MAX_CACHED_VIEWS = 256
const evidenceReadFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

function createEvidenceState(): EvidenceState {
  return { logs: new Map(), views: new Map(), viewBytes: 0, projections: new WeakMap() }
}

const evidenceBytes = (value: EvidenceRead): Buffer =>
  Buffer.isBuffer(value) ? value : Buffer.from(value.json)
const evidenceJson = (value: EvidenceRead): string =>
  Buffer.isBuffer(value) ? value.toString('utf8') : value.json

// Files validated within one batch; each batch rechecks the filesystem.
type ReadContext = {
  logs: Map<string, CachedLog | undefined>
  views: Map<string, CachedView>
  dirs: Set<string>
}
const newReadContext = (): ReadContext => ({
  logs: new Map(),
  views: new Map(),
  dirs: new Set()
})

// Validate a directory once per batch, then check only leaf file identities.
async function assertRegularDir(root: string, key: string, ctx: ReadContext): Promise<void> {
  if (ctx.dirs.has(key)) return
  await assertRegularStoragePath(root, key)
  ctx.dirs.add(key)
}

type GraphSource = { storageKey: string; checksum: string }
// Keep the original key and order. Mixed lanes go through the native-file path.
function singleLaneSources(sources: readonly (GraphSource | undefined)[]): EvidenceLocation[] {
  const locations: EvidenceLocation[] = []
  for (const source of sources) {
    if (!source) continue
    const loc = evidenceLocation(source.storageKey)
    if (!loc) return []
    if (locations.length && loc.lane !== locations[0].lane) return []
    locations.push(loc)
  }
  return locations
}

export type GraphEvidenceReader = {
  findMatches<T extends GraphSource>(
    sources: readonly T[],
    matches: (source: T, bytes: Buffer) => boolean | Promise<boolean>,
    limit: number
  ): Promise<T[]>
  readBatch(sources: readonly (GraphSource | undefined)[]): Promise<Array<string | undefined>>
}

function rememberView(state: EvidenceState, key: string, entry: CachedView): void {
  const previous = state.views.get(key)
  if (previous) {
    state.viewBytes -= previous.size
    state.views.delete(key)
  }
  state.views.set(key, entry)
  state.viewBytes += entry.size
  while (
    state.views.size > MAX_CACHED_VIEWS ||
    (state.viewBytes > MAX_CACHED_VIEW_BYTES && state.views.size > 1)
  ) {
    const oldest = state.views.keys().next().value
    if (oldest === undefined) break
    const entry = state.views.get(oldest)!
    state.views.delete(oldest)
    state.viewBytes -= entry.size
  }
}

// A lane with only `.shadow-evidence` (and optional frames) has no native
// activity entries to probe. Recheck its directory before trusting the cache.
async function laneOnlyHasLog(root: string, lane: string, state: EvidenceState): Promise<boolean> {
  const previous = state.lane
  state.lane = undefined
  try {
    await assertRegularStoragePath(root, lane.slice(0, lane.lastIndexOf('/')))
    const path = join(root, lane)
    const stats = await lstat(path, { bigint: true })
    if (!stats.isDirectory()) return false
    if (
      previous?.lane === lane &&
      previous.stats.dev === stats.dev &&
      previous.stats.ino === stats.ino &&
      previous.stats.nlink === stats.nlink &&
      previous.stats.size === stats.size &&
      previous.stats.mtimeNs === stats.mtimeNs &&
      previous.stats.ctimeNs === stats.ctimeNs
    ) {
      state.lane = previous
      return true
    }
    let foundLog = false
    for await (const entry of await opendir(path)) {
      if (!entry.isDirectory()) return false
      if (entry.name === '.shadow-evidence') foundLog = true
      else if (entry.name !== 'frames') return false
    }
    if (
      foundLog &&
      process.platform !== 'win32' &&
      stats.ino !== 0n &&
      stats.ctimeNs % 1_000_000n !== 0n
    )
      state.lane = { lane, stats }
    return foundLog
  } catch {
    return false
  }
}

async function readViewText(
  file: FileHandle,
  info: BigIntStats,
  maxBytes: number
): Promise<string> {
  if (!info.isFile()) return invalidEvidence()
  if (info.size > maxBytes) throw new Error('Execution evidence exceeds the read limit.')
  const size = Number(info.size)
  const bytes = Buffer.allocUnsafe(size)
  let offset = 0
  while (offset < size) {
    const { bytesRead } = await file.read(bytes, offset, size - offset, offset)
    if (!bytesRead) break
    offset += bytesRead
  }
  if (offset !== size) return invalidEvidence()
  return bytes.toString('utf8', 0, size)
}

async function loadView(
  root: string,
  lane: string,
  viewHash: string,
  maxBytes: number,
  state: EvidenceState,
  ctx: ReadContext
): Promise<CachedView> {
  const key = lane + '/.shadow-evidence/views/' + viewHash
  const fromBatch = ctx.views.get(key)
  if (fromBatch) return fromBatch
  const directory = lane + '/.shadow-evidence/views'
  await assertRegularDir(root, directory, ctx)
  const cached = state.views.get(key)
  if (cached) {
    const current = await lstat(join(root, key), { bigint: true }).catch(() => undefined)
    if (current && canReuseFileDigest(cached.stats, current)) {
      ctx.views.set(key, cached)
      return cached
    }
    state.views.delete(key)
    state.viewBytes -= cached.size
  }
  await assertRegularStoragePath(root, key)
  const file = await open(join(root, key), evidenceReadFlags)
  try {
    const info = await file.stat({ bigint: true })
    const text = await readViewText(file, info, Math.min(maxBytes, limit))
    const entry: CachedView = { stats: info, size: Buffer.byteLength(text), value: text }
    rememberView(state, key, entry)
    ctx.views.set(key, entry)
    return entry
  } finally {
    await file.close()
  }
}

function decodeView(encoded: CachedView, key: string, maxBytes: number): Lane['views'][string] {
  if (typeof encoded.value !== 'string') return encoded.value
  const body = JSON.parse(encoded.value)
  if (!Array.isArray(body.rows)) {
    const delta = deltaSchema.parse(body)
    encoded.value = delta
    return delta
  }
  const rows = rowsSchema.parse(body.rows)
  const bytes = checkedListingBytes(rows, key, maxBytes)
  graphListings.set(rows, { key, bytes })
  encoded.value = rows
  return rows
}

function decodeDetail(disk: DiskRecord, maxOutputLength: number): RecordEntry {
  const { projection, lineBytes, ...record } = disk
  void lineBytes
  const detail = inflateRawSync(Buffer.from(projection, 'base64'), { maxOutputLength }).toString()
  return { ...record, detail }
}

// Verify the whole log without buffering it. Native writers put the activity ID first;
// an oversized unrelated record still has to pass its trailing checksum.
async function* verifiedLogRecords(
  path: string,
  activities: Set<string>,
  budget: number,
  signal?: AbortSignal
): AsyncGenerator<DiskRecord> {
  const fd = await open(path, evidenceReadFlags).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (!fd) return
  try {
    const stat = await fd.stat({ bigint: true })
    if (!stat.isFile() || stat.size > BigInt(limit) || budget < 1) return invalidEvidence()
    const size = Number(stat.size)
    const chunk = Buffer.allocUnsafe(Math.max(4096, Math.min(budget, 64 * 1024)))
    let parts: Buffer[] = [],
      prefix = '',
      tail: Buffer = Buffer.alloc(0),
      length = 0
    let hash = createHash('sha256')
    for (let position = 0; position < size;) {
      signal?.throwIfAborted()
      const { bytesRead } = await fd.read(
        chunk,
        0,
        Math.min(chunk.length, size - position),
        position
      )
      if (!bytesRead) return invalidEvidence()
      position += bytesRead
      const data = chunk.subarray(0, bytesRead)
      for (let start = 0; start < data.length;) {
        const end = data.indexOf(10, start)
        const piece = data.subarray(start, end < 0 ? data.length : end)
        if (length < 512) prefix += piece.subarray(0, 512 - length).toString('latin1')
        length += piece.length
        if (length <= budget) parts.push(Buffer.from(piece))
        else parts = []
        const joined = Buffer.concat([tail, piece])
        const split = Math.max(0, joined.length - 65)
        hash.update(joined.subarray(0, split))
        tail = joined.subarray(split)
        if (end < 0) break
        if (
          tail.length !== 65 ||
          tail[0] !== 9 ||
          hash.digest('hex') !== tail.toString('latin1', 1)
        )
          return invalidEvidence()
        if (length <= budget) {
          const json = Buffer.concat(parts, length)
            .subarray(0, length - 65)
            .toString('utf8')
          const parsed = JSON.parse(json)
          const record = Object.assign(diskRecord.parse(parsed), { lineBytes: length + 1 })
          if (activities.has(record.activityId)) yield record
        } else {
          const activityId =
            /^\{"version":1,(?:"poolAddressed":true,)?"activityId":"([A-Za-z0-9][A-Za-z0-9._-]{0,255})"[,}]/u.exec(
              prefix
            )?.[1]
          if (!activityId || activities.has(activityId))
            throw new Error('Execution evidence exceeds the read limit.')
        }
        parts = []
        prefix = ''
        length = 0
        tail = Buffer.alloc(0)
        hash = createHash('sha256')
        start = end + 1
      }
    }
  } finally {
    await fd.close()
  }
}

function parseLogBuffer(bytes: Buffer): Map<string, DiskRecord[]> {
  const records = new Map<string, DiskRecord[]>()
  let start = 0
  while (start < bytes.length) {
    const end = bytes.indexOf(10, start)
    // An unfinished trailing line is ignored until the writer completes it.
    if (end < 0) break
    const line = bytes.subarray(start, end)
    const length = line.length + 1
    if (line.length < 65 || line[line.length - 65] !== 9) return invalidEvidence()
    const json = line.subarray(0, line.length - 65)
    if (sha256(json) !== line.subarray(line.length - 64).toString('latin1'))
      return invalidEvidence()
    const record = Object.assign(diskRecord.parse(JSON.parse(json.toString('utf8'))), {
      lineBytes: length
    })
    const list = records.get(record.activityId) ?? []
    list.push(record)
    records.set(record.activityId, list)
    start = end + 1
  }
  return records
}

async function loadLogIndex(
  root: string,
  lane: string,
  budget: number,
  signal: AbortSignal | undefined,
  state: EvidenceState,
  ctx: ReadContext
): Promise<CachedLog | undefined> {
  const key = laneLogKey(lane)
  const logPath = join(root, key)
  if (ctx.logs.has(key)) return ctx.logs.get(key)
  await assertRegularDir(root, lane + '/.shadow-evidence', ctx)
  const cached = state.logs.get(key)
  if (cached) {
    const current = await lstat(logPath, { bigint: true }).catch(() => undefined)
    if (current && canReuseFileDigest(cached.stats, current)) {
      ctx.logs.set(key, cached)
      return cached
    }
    state.logs.delete(key)
  }
  await assertRegularStoragePath(root, key)
  const fd = await open(logPath, evidenceReadFlags).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (!fd) {
    ctx.logs.set(key, undefined)
    return undefined
  }
  try {
    const stats = await fd.stat({ bigint: true })
    if (!stats.isFile() || stats.size > BigInt(limit) || budget < 1) return invalidEvidence()
    const size = Number(stats.size)
    if (size > budget || size > MAX_CACHED_LOG_BYTES) {
      ctx.logs.set(key, undefined)
      return undefined
    }
    const bytes = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      signal?.throwIfAborted()
      const { bytesRead } = await fd.read(bytes, offset, size - offset, offset)
      if (!bytesRead) return invalidEvidence()
      offset += bytesRead
    }
    const records = parseLogBuffer(bytes)
    const index: CachedLog = { stats, records }
    if (state.logs.size >= 4) state.logs.delete(state.logs.keys().next().value!)
    state.logs.set(key, index)
    ctx.logs.set(key, index)
    return index
  } finally {
    await fd.close()
  }
}

async function readViewRows(
  root: string,
  lane: string,
  requested: string,
  maxBytes: number,
  state: EvidenceState,
  ctx: ReadContext
): Promise<ViewRow[]> {
  const viewBudget = maxBytes
  let remainingViews = viewBudget
  const diskLane: Lane = { key: lane, views: Object.create(null), records: [] }
  let key = requested
  for (let depth = 0; !diskLane.views[key]; depth++) {
    hash.parse(key)
    if (depth > 64) return invalidEvidence()
    const encoded = await loadView(root, lane, key, Math.min(remainingViews, limit), state, ctx)
    if (encoded.size > remainingViews) throw new Error('Execution evidence exceeds the read limit.')
    remainingViews -= encoded.size
    const view = decodeView(encoded, key, viewBudget)
    diskLane.views[key] = view
    if (Array.isArray(view)) break
    key = view.base
  }
  return viewRows(diskLane, requested, 0, viewBudget)
}

async function readLoggedActivity(
  root: string,
  loc: EvidenceLocation,
  expectedChecksum: string,
  maxBytes: number,
  state: EvidenceState,
  ctx: ReadContext,
  signal?: AbortSignal
): Promise<EvidenceRead> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) return invalidEvidence()
  const budget = Math.min(maxBytes, limit)
  const encodedBudget = Math.min(
    limit,
    128 * 1024 + 4 * Math.ceil((budget + Math.ceil(budget / 100) + 32) / 3)
  )
  const index = await loadLogIndex(root, loc.lane, encodedBudget, signal, state, ctx)
  let disks: DiskRecord[]
  if (index) {
    disks = index.records.get(loc.activity) ?? []
  } else {
    disks = []
    const path = join(root, laneLogKey(loc.lane))
    for await (const record of verifiedLogRecords(
      path,
      new Set([loc.activity]),
      encodedBudget,
      signal
    ))
      disks.push(record)
  }
  if (disks.length !== 1) return invalidEvidence()
  const disk = disks[0]
  if (disk.checksum !== expectedChecksum) return invalidEvidence()
  const projection = state.projections.get(disk)
  if (projection) {
    if (projection.detailSize > budget || projection.byteLength > budget) return invalidEvidence()
    await readViewRows(root, loc.lane, disk.pre, budget, state, ctx)
    await readViewRows(root, loc.lane, disk.post, budget, state, ctx)
    return projection
  }
  const record = decodeDetail(disk, budget)
  const lane: Lane = { key: loc.lane, views: Object.create(null), records: [record] }
  for (const key of [disk.pre, disk.post]) {
    lane.views[key] = await readViewRows(root, loc.lane, key, budget, state, ctx)
  }
  const bytes = projectRecord(lane, record, budget)
  const json = bytes.toString('utf8')
  const byteLength = bytes.length
  const detailSize = Buffer.byteLength(record.detail)
  const result: CachedProjection = { json, byteLength, detailSize }
  state.projections.set(disk, result)
  return result
}

async function readNativeOrLogged(
  root: string,
  key: string,
  expectedChecksum: string,
  maxBytes: number,
  state: EvidenceState,
  ctx: ReadContext
): Promise<EvidenceRead> {
  try {
    await assertRegularStoragePath(root, key)
    const bytes = Buffer.from(await readFileWithinLimit(join(root, key), maxBytes))
    if (sha256(bytes) !== expectedChecksum)
      throw new Error('Execution file evidence checksum mismatch.')
    return bytes
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const loc = evidenceLocation(key)
  if (!loc) return invalidEvidence()
  return readLoggedActivity(root, loc, expectedChecksum, maxBytes, state, ctx)
}

function createReader(root: string, maxBytes: number, state: EvidenceState): GraphEvidenceReader {
  const readSource = (
    lane: string | undefined,
    source: GraphSource,
    useLog: boolean,
    remaining: number,
    ctx: ReadContext
  ): Promise<EvidenceRead> => {
    if (!useLog)
      return readNativeOrLogged(root, source.storageKey, source.checksum, remaining, state, ctx)
    const loc = evidenceLocation(source.storageKey)
    if (!loc || loc.lane !== lane)
      return Promise.reject(new Error('Invalid portable execution evidence.'))
    return readLoggedActivity(root, loc, source.checksum, remaining, state, ctx)
  }
  return {
    async findMatches(sources, matches, limit) {
      if (!sources.length) return []
      const locations = singleLaneSources(sources)
      const lane = locations[0]?.lane
      const logOnly = lane ? await laneOnlyHasLog(root, lane, state) : false
      const run = async (useLog: boolean): Promise<Array<(typeof sources)[number]>> => {
        const found: Array<(typeof sources)[number]> = []
        const ctx = newReadContext()
        for (const source of sources) {
          if (found.length >= limit) break
          try {
            const value = await readSource(lane, source, useLog, maxBytes, ctx)
            if (await matches(source, evidenceBytes(value))) found.push(source)
          } catch {
            // Missing, malformed, or modified evidence cannot establish ownership.
          }
        }
        return found
      }
      if (logOnly && lane) {
        const found = await run(true)
        if (await laneOnlyHasLog(root, lane, state)) return found
      }
      return run(false)
    },
    async readBatch(sources) {
      const locations = singleLaneSources(sources)
      const lane = locations[0]?.lane
      const run = async (useLog: boolean): Promise<Array<string | undefined>> => {
        const result: Array<string | undefined> = []
        const ctx = newReadContext()
        let remaining = maxBytes
        for (const source of sources) {
          if (!source) {
            result.push(undefined)
            continue
          }
          try {
            const value = await readSource(lane, source, useLog, remaining, ctx)
            result.push(evidenceJson(value))
            remaining -= Buffer.isBuffer(value) ? value.byteLength : Buffer.byteLength(value.json)
          } catch {
            result.push(undefined)
          }
        }
        return result
      }
      if (lane && (await laneOnlyHasLog(root, lane, state))) {
        const result = await run(true)
        if (await laneOnlyHasLog(root, lane, state)) return result
      }
      return run(false)
    }
  }
}

export function createCaptureEvidenceReaderFactory(
  root: string,
  maxBytes: number
): () => GraphEvidenceReader {
  const state = createEvidenceState()
  return () => createReader(root, maxBytes, state)
}

export function createGraphEvidenceReader(root: string, maxBytes: number): GraphEvidenceReader {
  return createReader(root, maxBytes, createEvidenceState())
}

export async function collectLaneRecords(
  root: string,
  lane: string,
  activities: Set<string>,
  signal?: AbortSignal,
  maxBytes?: number
): Promise<Lane | undefined> {
  laneKey.parse(lane)
  const prefix = lane + '/.shadow-evidence'
  const log = laneLogKey(lane)
  try {
    await assertRegularStoragePath(root, log)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const budget = Math.min(maxBytes ?? limit, limit)
  const encodedBudget = Math.min(
    limit,
    128 * 1024 + 4 * Math.ceil((budget + Math.ceil(budget / 100) + 32) / 3)
  )
  let remainingViews = maxBytes ?? expandedLimit
  const selected: Lane = { key: lane, views: Object.create(null), records: [] }
  const diskLane: Lane = { key: lane, views: Object.create(null), records: [] }
  async function readView(key: string, depth = 0): Promise<ViewRow[]> {
    hash.parse(key)
    if (depth > 64) return invalidEvidence()
    if (!diskLane.views[key]) {
      const path = prefix + '/views/' + key
      await assertRegularStoragePath(root, path)
      const encoded = await readFileWithinLimit(join(root, path), Math.min(remainingViews, limit))
      remainingViews -= Buffer.byteLength(encoded)
      const body = JSON.parse(encoded)
      if (Array.isArray(body.rows)) diskLane.views[key] = rowsSchema.parse(body.rows)
      else {
        const delta = deltaSchema.parse(body)
        await readView(delta.base, depth + 1)
        diskLane.views[key] = delta
      }
    }
    return viewRows(diskLane, key, depth, maxBytes ?? expandedLimit)
  }
  let size = 0
  for await (const disk of verifiedLogRecords(join(root, log), activities, encodedBudget, signal)) {
    const { projection, lineBytes, ...record } = disk
    void lineBytes
    if (!activities.has(record.activityId)) continue
    const detail = inflateRawSync(Buffer.from(projection, 'base64'), {
      maxOutputLength: Math.min(budget, (maxBytes ?? expandedLimit) - size)
    }).toString()
    size += Buffer.byteLength(detail)
    if (size > expandedLimit) return invalidEvidence()
    selected.records.push({ ...record, detail })
    for (const key of [record.pre, record.post]) selected.views[key] = await readView(key)
  }
  return selected.records.length ? selected : undefined
}

export function remapLogEvidence(
  source: PortableEvidence,
  ids: Record<string, string>,
  manifestChecksum: string,
  map: (value: unknown) => unknown,
  remapKey: (key: string) => string
): { lanes: PortableEvidence; checksums: Record<string, string> } {
  const checksums: Record<string, string> = Object.create(null)
  const lanes = source.map((lane) => {
    const target: Lane = { key: remapKey(lane.key), views: lane.views, records: [] }
    for (const record of lane.records) {
      const original = JSON.parse(projectRecord(lane, record).toString()) as EvidenceBody
      const expected = map(original) as EvidenceBody
      const prefix = poolPrefix(target.key)
      const expectedBody = mapGenerations(expected, (g) => {
        const generation = g as Record<string, unknown>
        return { ...generation, contentStorageKey: prefix + '/blobs/sha256-' + generation.checksum }
      })
      const expectedBytes = Buffer.from(JSON.stringify(expectedBody, null, 2) + '\n')
      const packed = map(parseDetail(record.detail)) as EvidenceBody
      const detail = mapGenerations(packed, (g) => {
        const [v, i, generationId, time] = g as PackedGeneration
        return [v, i, ids[generationId], time]
      })
      const next: RecordEntry = {
        ...record,
        activityId: ids[record.activityId],
        checksum: sha256(expectedBytes),
        poolAddressed: true,
        detail: JSON.stringify(detail),
        sources: [
          ...(record.sources ?? []),
          {
            manifestChecksum,
            activityId: record.activityId,
            evidenceId: String(original.evidenceId),
            checksum: record.checksum
          }
        ]
      }
      recordSchema.parse(next)
      if (!projectRecord(target, next).equals(expectedBytes)) return invalidEvidence()
      checksums[record.checksum] = next.checksum
      target.records.push(next)
    }
    return target
  })
  return { lanes, checksums }
}
export async function installLaneLogs(root: string, lanes: PortableEvidence): Promise<void> {
  for (const lane of lanes) {
    const dir = join(root, lane.key, '.shadow-evidence')
    await mkdir(join(dir, 'views'), { recursive: true })
    for (const [hash, rows] of Object.entries(lane.views))
      await writeFile(
        join(dir, 'views', hash),
        JSON.stringify(Array.isArray(rows) ? { rows } : rows),
        { flag: 'wx' }
      )
    const lines = lane.records
      .map(({ detail, ...record }) => {
        const json = JSON.stringify({
          ...record,
          projection: deflateRawSync(detail).toString('base64')
        })
        return json + '\t' + sha256(json) + '\n'
      })
      .join('')
    if (Buffer.byteLength(lines) > limit) return invalidEvidence()
    await writeFile(join(dir, 'log.jsonl'), lines, { flag: 'wx' })
  }
}

export async function readNativeEvidence(
  root: string,
  key: string,
  expectedChecksum: string,
  maxBytes: number
): Promise<Buffer> {
  return evidenceBytes(
    await readNativeOrLogged(
      root,
      key,
      expectedChecksum,
      maxBytes,
      createEvidenceState(),
      newReadContext()
    )
  )
}

export async function readLoggedEvidence(
  root: string,
  key: string,
  expectedChecksum: string,
  maxBytes: number
): Promise<Buffer> {
  const loc = evidenceLocation(key)
  if (!loc) return invalidEvidence()
  return evidenceBytes(
    await readLoggedActivity(
      root,
      loc,
      expectedChecksum,
      maxBytes,
      createEvidenceState(),
      newReadContext()
    )
  )
}
