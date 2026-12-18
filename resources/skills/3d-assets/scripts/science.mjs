/* eslint-disable @typescript-eslint/explicit-function-return-type */
// Inspect an explicit local export in memory. No archive path is ever written to disk.
import { createHash } from 'node:crypto'

const features = new Set([
  'attachment',
  'attachment-resources-v1',
  'attachment-connector-zip-v1',
  'attachment-introduction-html-v1',
  'attachment-folders-v1',
  'attachment-capacity-v1',
  'literature',
  'ro-crate',
  'content-dedupe',
  'research-film',
  'scene-video-film',
  'log-evidence',
  'compute-log-evidence',
  'web-evidence-v2',
  'web-restricted-result-v1',
  'web-search-operations-v1'
])

// Mirror MAX_ENTRIES in src/main/session-package/archive.ts in the standalone projection.
// Native entries plus the attachment and attachment-file allowances.
const maxEntries = 10_005 + 50 + 1_000

// Inject the host's tar module because the projected skill has no node_modules.
function readMembers(bytes, tar, limit) {
  return new Promise((resolve, reject) => {
    const files = new Map()
    let total = 0
    let entries = 0
    const parser = new tar.Parser({ strict: true, maxMetaEntrySize: 1024 * 1024 })
    parser.on('error', reject)
    parser.on('end', () => resolve(files))
    parser.on('entry', (entry) => {
      const { path, type, size } = entry
      if (++entries > maxEntries) {
        parser.abort(new Error('Session package exceeds the entry limit'))
        return
      }
      if (type === 'Directory') return entry.resume()
      total += size
      if (
        type !== 'File' ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        total > limit ||
        files.has(path) ||
        !path ||
        path.includes('\\') ||
        path.split('/').some((p) => !p || p === '.' || p === '..')
      ) {
        parser.abort(new Error('Invalid, duplicate or oversized archive entry: ' + path))
        return
      }
      const chunks = []
      entry.on('data', (chunk) => chunks.push(chunk))
      entry.on('end', () => files.set(path, Buffer.concat(chunks)))
    })
    parser.end(bytes)
  })
}

function verified(files, name, size, digest) {
  const data = files.get(name)
  if (!data || data.length !== size || createHash('sha256').update(data).digest('hex') !== digest)
    throw new Error('Missing content or checksum mismatch: ' + name)
  return data
}

export async function inspectScience(bytes, tar, member) {
  const limit = 256 * 1024 * 1024
  if (bytes.length > limit) throw new Error('Use the application inspector for large archives')
  let files = await readMembers(bytes, tar, limit)
  const json = (name) => JSON.parse(files.get(name).toString('utf8'))
  if (files.has('project.json')) {
    const project = json('project.json')
    if (project.format !== 'open-science-project' || project.version !== 1)
      throw new Error('Unsupported project')
    const sessions = new Map()
    for (const row of project.sessions) {
      if (!/^sessions\/[\w.-]+\.science$/.test(row.file) || sessions.has(row.file))
        throw new Error('Invalid session member')
      sessions.set(row.file, verified(files, row.file, row.bytes, row.sha256))
    }
    if (!sessions.has(project.entry)) throw new Error('Unknown project entry')
    if (!member && sessions.size > 1)
      return { sessions: [...sessions.keys()], entry: project.entry }
    const selected = sessions.get(member ?? project.entry)
    if (!selected) throw new Error('Unknown session member')
    files = await readMembers(selected, tar, limit)
  } else if (member) throw new Error('Expected a project')
  const manifest = json('manifest.json')
  const required = manifest.requiredFeatures ?? []
  if (
    manifest.format !== 'open-science-session' ||
    manifest.schemaVersion !== 1 ||
    required.some((name) => !features.has(name))
  )
    throw new Error('Unsupported session format or required feature')

  const declared = new Set(['manifest.json'])
  const keys = new Set()
  for (const { path, storageKey, sizeBytes, checksum } of manifest.inventory) {
    const object = /^objects\/[a-f0-9]{64}$/.test(path)
    if (
      !object &&
      !['records.json', 'session.json', 'README.md', 'ro-crate-metadata.json'].includes(path)
    )
      throw new Error('Unexpected inventory path')
    if (
      (declared.has(path) && !(object && storageKey && required.includes('content-dedupe'))) ||
      (storageKey && keys.has(storageKey))
    )
      throw new Error('Duplicate inventory entry')
    verified(files, path, sizeBytes, checksum)
    declared.add(path)
    if (storageKey) keys.add(storageKey)
  }
  const attachments = []
  if (required.includes('attachment')) {
    declared.add('attachment/attachment.json')
    for (const { name, size, sha256 } of json('attachment/attachment.json').files) {
      const path = 'attachment/' + name
      if (declared.has(path)) throw new Error('Duplicate attachment')
      verified(files, path, size, sha256)
      declared.add(path)
      attachments.push(path)
    }
  }
  if ([...files.keys()].some((name) => !declared.has(name)))
    throw new Error('Undeclared session content')
  const records = json('records.json')
  const versions = new Map()
  for (const row of [
    ...(records.tables?.ArtifactVersion ?? []),
    ...(records.tables?.UploadVersion ?? [])
  ]) {
    if (!row.contentStorageKey) continue
    const rows = versions.get(row.contentStorageKey) ?? []
    rows.push(row)
    versions.set(row.contentStorageKey, rows)
  }
  const inventory = manifest.inventory.map((row) => ({
    ...row,
    versions: versions.get(row.storageKey) ?? []
  }))
  return {
    session: json('session.json').session,
    records,
    inventory,
    attachments,
    omissions: manifest.omissions,
    excludedFiles: manifest.excludedFiles,
    read: (path) => files.get(path)
  }
}

// A filename can identify several revisions. Resolve the selected Version against verified bytes.
export function readVersion(result, versionId) {
  const matches = result.inventory.filter((row) =>
    row.versions.some((version) => version.id === versionId)
  )
  if (!versionId || matches.length !== 1)
    throw new Error('Missing or ambiguous Version: ' + versionId)
  const row = matches[0]
  return result.read(row.path)
}
