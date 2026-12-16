import { mkdtemp, readFile, readdir, writeFile, mkdir, symlink, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { NotebookNetworkAudit, readNetworkAudit } from './network-audit'

const day = 86_400_000
const entry = {
  mode: 'strict' as const,
  projectId: 'project-a',
  sessionId: 'session-a',
  notebookRunId: 'run-a',
  runtime: 'python',
  host: 'example.org',
  port: 443,
  protocol: 'https' as const,
  decision: 'allowed' as const,
  requestId: 'request-a'
}
const setup = async (): Promise<{
  root: string
  store: NotebookNetworkAudit
  advance: (n: number) => void
}> => {
  const root = await mkdtemp(join(tmpdir(), 'network-audit-'))
  let now = Date.UTC(2026, 10, 12, 12)
  const store = new NotebookNetworkAudit(root, { now: () => now, schedule: false })
  await store.ready
  return {
    root,
    store,
    advance: (n: number) => {
      now += n * day
    }
  }
}

describe('Notebook network audit', () => {
  it('appends system-format records by UTC day with immutable mode and run attribution', async () => {
    const { root, store, advance } = await setup()
    store.record(entry)
    await store.flush()
    const path = join(root, 'logs/network/notebook-2026-11-12.log')
    const first = await readFile(path, 'utf8')
    expect(JSON.parse(first)).toMatchObject({
      t: '2026-11-12T12:00:00.000Z',
      scope: 'notebook:network',
      data: entry
    })
    advance(1)
    store.record({ ...entry, mode: 'relaxed', notebookRunId: 'run-b' })
    await store.flush()
    expect(await readFile(path, 'utf8')).toBe(first)
    expect(
      (await store.query({ mode: 'strict' })).records.map((r) => r.data.notebookRunId)
    ).toEqual(['run-a'])
    expect(
      (await store.query({ mode: 'relaxed' })).records.map((r) => r.data.notebookRunId)
    ).toEqual(['run-b'])
  })
  it('keeps connector address omissions across writes and reads without labeling older records', async () => {
    const { root, store } = await setup()
    const call = {
      source: 'connector' as const,
      requestId: 'legacy',
      projectId: 'project',
      sessionId: 'session',
      connector: 'pubmed',
      tool: 'search_articles',
      outcome: 'completed' as const
    }
    const repeated = Array<string>(16).fill('https://example.org')
    const path = join(root, 'logs/network/notebook-2026-11-12.log')
    await writeFile(
      path,
      JSON.stringify({
        t: '2026-11-12T00:00:00Z',
        scope: 'notebook:network',
        data: { ...call, httpAddresses: repeated }
      }) + '\n'
    )
    store.record({
      ...call,
      requestId: 'truncated',
      httpAddresses: [...repeated, 'invalid', 'https://last.test/secret'],
      httpAddressesOmitted: 2
    })
    const { records } = await store.query({ source: 'connector' })
    expect(records).toHaveLength(2)
    expect(records[0].data).toMatchObject({ httpAddresses: repeated, httpAddressesOmitted: 3 })
    expect(records[1].data).toMatchObject({ httpAddresses: repeated })
    expect(
      records[1].data.source === 'connector' && records[1].data.httpAddressesOmitted
    ).toBeUndefined()
    expect(await readFile(path, 'utf8')).not.toContain('last.test')
  })

  it('filters connector calls alongside legacy gateway records and projects only source-specific fields', async () => {
    const { root, store } = await setup()
    const path = join(root, 'logs/network/notebook-2026-11-12.log')
    await writeFile(
      path,
      JSON.stringify({ t: '2026-11-12T00:00:00Z', scope: 'notebook:network', data: entry }) + '\n'
    )
    const call = {
      ...entry,
      source: 'connector',
      runtime: 'repl',
      connector: 'pubmed',
      tool: 'search_articles',
      outcome: 'completed',
      httpAddresses: ['https://user:secret@pubmed.test/private?q=secret', 'https://other.test'],
      args: 'secret'
    } as const
    store.record(call)
    const selected = await store.query({
      source: 'connector',
      mode: 'strict',
      sessionId: 'session-a',
      outcome: 'completed'
    })
    expect(selected.records).toHaveLength(1)
    expect(selected.records[0].data).toMatchObject({
      source: 'connector',
      connector: 'pubmed',
      tool: 'search_articles'
    })
    for (const key of ['args', 'host', 'protocol', 'port', 'decision'])
      expect(selected.records[0].data).not.toHaveProperty(key)
    expect(await readFile(path, 'utf8')).not.toContain('secret')
    expect((await store.query({ source: 'gateway' })).records[0].data).toMatchObject({
      source: 'gateway',
      actor: 'notebook'
    })
    expect((await store.query({ source: 'connector', address: 'example' })).records).toEqual([])
    expect(
      (await store.query({ source: 'connector', address: 'pubmed.test' })).records
    ).toHaveLength(1)
    await expect(store.query({ source: 'bogus' as never })).rejects.toThrow()
  })
  it('records Agent web fetch targets alongside Notebook gateway records', async () => {
    const { store } = await setup()
    store.record(entry)
    store.record({
      source: 'web',
      actor: 'agent',
      projectId: entry.projectId,
      sessionId: entry.sessionId,
      requestId: 'web-request',
      runtime: 'web',
      host: 'example.net',
      port: 443,
      protocol: 'https',
      outcome: 'completed'
    })
    const page = await store.query({ source: 'web', address: 'https://example.net:443' })
    expect(page.records.map(({ data }) => data)).toEqual([
      expect.objectContaining({ source: 'web', actor: 'agent', requestId: 'web-request' })
    ])
    expect((await store.query({ source: 'web', decision: 'allowed' })).records).toEqual([])
  })
  it('matches pasted gateway URLs, host names, resolved IPs and ports', async () => {
    const { store } = await setup()
    store.record({ ...entry, address: '203.0.113.7' })
    store.record({ ...entry, host: '2001:db8::2', port: 8080, protocol: 'http', requestId: 'v6' })
    for (const address of ['https://EXAMPLE.org:443', 'example.org', '203.0.113.7', '443']) {
      const page = await store.query({ address })
      expect(page.records.map((r) => r.data.requestId)).toEqual(['request-a'])
    }
    expect((await store.query({ address: 'http://[2001:db8::2]:8080' })).records).toHaveLength(1)
  })
  it('retains names at write time and still logs when a lookup fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'network-snapshot-'))
    let title = 'Original session'
    const store = new NotebookNetworkAudit(root, { schedule: false })
    const resolveNames = async (): Promise<{ projectName: string; sessionName: string }> => {
      if (!title) throw new Error('Unavailable')
      return { projectName: 'Original project', sessionName: title }
    }
    store.record(entry, resolveNames)
    title = ''
    store.record(entry, resolveNames)
    const { records } = await store.query({})
    expect(records[0].data.sessionName).toBeUndefined()
    expect(records[1].data).toMatchObject({
      projectName: 'Original project',
      sessionName: 'Original session'
    })
    await store.close()
  })
  it('paginates newest first without duplicates and combines exact identity filters', async () => {
    const { store } = await setup()
    for (let i = 0; i < 5; i++) store.record({ ...entry, notebookRunId: `run-${i}` })
    const first = await store.query({ limit: 2 })
    expect(first.records.map((r) => r.data.notebookRunId)).toEqual(['run-4', 'run-3'])
    store.record({ ...entry, notebookRunId: 'later' })
    const second = await store.query({ limit: 2, cursor: first.cursor })
    expect(second.records.map((r) => r.data.notebookRunId)).toEqual(['run-2', 'run-1'])
    expect((await store.query({ projectId: 'project-a', sessionId: 'wrong' })).records).toEqual([])
    await expect(store.query({ cursor: '../../settings.json' })).rejects.toThrow()
  })
  it('cleans only fully expired inactive files, at most every three days, across restarts', async () => {
    const { root, store, advance } = await setup()
    await store.setRetention(1)
    store.record(entry)
    await store.flush()
    advance(2)
    await store.cleanup()
    expect(await readdir(join(root, 'logs/network'))).toContain('notebook-2026-11-12.log')
    advance(1)
    await store.cleanup()
    expect(await readdir(join(root, 'logs/network'))).not.toContain('notebook-2026-11-12.log')
    const next = new NotebookNetworkAudit(root, {
      now: () => Date.UTC(2026, 10, 15, 12),
      schedule: false
    })
    await next.ready
    expect((await next.query({})).retentionDays).toBe(1)
  })
  it('does not delete mixed-age or malformed files based on their first record', async () => {
    const { root, store, advance } = await setup()
    store.record(entry)
    await store.flush()
    const dir = join(root, 'logs/network')
    const old = await readFile(join(dir, 'notebook-2026-11-12.log'), 'utf8')
    const recent = JSON.parse(old)
    recent.t = '2026-11-15T12:00:00.000Z'
    await writeFile(join(dir, 'notebook-2026-11-11.log'), old + JSON.stringify(recent) + '\n')
    await writeFile(join(dir, 'notebook-2026-11-10.log'), old + '{broken\n')
    await store.setRetention(1)
    advance(3)
    await store.cleanup()
    expect(await readdir(dir)).toEqual(
      expect.arrayContaining(['notebook-2026-11-11.log', 'notebook-2026-11-10.log'])
    )
    expect((await store.query({})).warnings.length).toBeGreaterThan(0)
  })
  it('rejects symlinked storage and does not expose or append unexpected payload fields', async () => {
    const { store } = await setup()
    store.record({ ...entry, authorization: 'secret', body: 'secret' } as typeof entry)
    const result = await store.query({})
    expect(JSON.stringify(result.records)).not.toContain('secret')
    const root = await mkdtemp(join(tmpdir(), 'network-audit-link-'))
    const outside = await mkdtemp(join(tmpdir(), 'network-audit-outside-'))
    await mkdir(join(root, 'logs'))
    await symlink(outside, join(root, 'logs/network'))
    const linked = new NotebookNetworkAudit(root, { schedule: false })
    await linked.ready
    linked.record(entry)
    await linked.flush()
    expect(await readdir(outside)).toEqual([])
    expect((await linked.query({})).warnings.length).toBeGreaterThan(0)
  })
})

it('preserves a truncated crash tail without merging the next event into it', async () => {
  const { root, store } = await setup()
  const dir = join(root, 'logs/network')
  await writeFile(join(dir, 'notebook-2026-11-12.log'), '{"unfinished":')
  store.record(entry)
  const result = await store.query({})
  expect(result.records).toHaveLength(1)
  expect(result.records[0].data.notebookRunId).toBe('run-a')
  expect(result.warnings.length).toBeGreaterThan(0)
})
it('never purges using the default retention when the saved policy is unreadable', async () => {
  const { root, store } = await setup()
  store.record(entry)
  await store.flush()
  const dir = join(root, 'logs/network')
  await writeFile(join(dir, 'retention.json'), '{broken')
  const next = new NotebookNetworkAudit(root, {
    schedule: false,
    now: () => Date.UTC(2027, 10, 12)
  })
  await next.ready
  await next.cleanup()
  expect(await readdir(dir)).toContain('notebook-2026-11-12.log')
})

it('persists a write gap after storage recovers and reports it to new readers', async () => {
  const { root, store } = await setup()
  const dir = join(root, 'logs/network')
  const daily = join(dir, 'notebook-2026-11-12.log')
  store.record(entry)
  await store.flush()
  await rename(daily, `${daily}.saved`)
  await mkdir(daily)
  store.record({ ...entry, notebookRunId: 'missing-run' })
  await store.flush()
  expect((await store.query({})).warnings).toContain(
    'Network log recording failed. Some records may be missing.'
  )
  await rm(daily, { recursive: true })
  await rename(`${daily}.saved`, daily)
  expect((await store.query({})).warnings).toContain(
    'Network log recording failed. Some records may be missing.'
  )
  expect((await readNetworkAudit(root, {})).warnings).toContain(
    'Network log recording failed. Some records may be missing.'
  )
  const restarted = new NotebookNetworkAudit(root, { schedule: false })
  await restarted.ready
  expect((await restarted.query({})).warnings).toContain(
    'Network log recording failed. Some records may be missing.'
  )
})

it('continues cleaning later files when an earlier expired file cannot be read', async () => {
  const { root, store, advance } = await setup()
  const dir = join(root, 'logs/network')
  const old = JSON.stringify({
    t: '2026-11-01T00:00:00.000Z',
    level: 'info',
    scope: 'notebook:network',
    msg: 'network access',
    data: entry
  })
  await writeFile(join(dir, 'notebook-2026-11-10.log'), old + '\n')
  await writeFile(join(dir, 'notebook-2026-11-11.log'), old + '\n')
  await rm(join(dir, 'notebook-2026-11-10.log'))
  await mkdir(join(dir, 'notebook-2026-11-10.log'))
  await store.setRetention(1)
  advance(3)
  await store.cleanup()
  expect(await readdir(dir)).toContain('notebook-2026-11-10.log')
  expect(await readdir(dir)).not.toContain('notebook-2026-11-11.log')
  expect((await store.query({})).warnings).toContain(
    'Network log cleanup failed. Older records may remain.'
  )
})

it('keeps reverse pages exact across byte-block boundaries and UTF-8 fields', async () => {
  const { store } = await setup()
  for (let i = 0; i < 600; i++)
    store.record({
      ...entry,
      projectName: '网络审计项目',
      notebookRunId: `run-${i}`,
      outcome: 'completed'
    })
  const runs: string[] = []
  let cursor: string | undefined
  do {
    const page = await store.query({ cursor, limit: 73, decision: 'allowed', outcome: 'completed' })
    expect(page.warnings).toEqual([])
    expect(page.records.every((record) => record.data.projectName === '网络审计项目')).toBe(true)
    runs.push(...page.records.map((record) => record.data.notebookRunId!))
    cursor = page.cursor
  } while (cursor)
  expect(runs).toEqual(Array.from({ length: 600 }, (_, index) => `run-${599 - index}`))
})
