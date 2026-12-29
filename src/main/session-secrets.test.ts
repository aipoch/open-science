import { maskSecretOutput } from './notebook/session-environment'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { createNodeSecureStorageCipher } from './credential-identity/node-cipher'
import { SessionSecretVault, SessionSecretRequestBroker, validSecretName } from './session-secrets'
import { pastedSessionKey } from '../shared/session-secrets'

const scope = { projectId: 'project', sessionId: 'session' }
const envVar = 'DEMO_API_TOKEN'
const input = {
  envVar,
  purpose: 'Send a test request',
  hostHint: 'example.test',
  reason: 'missing'
}
const value = 'Local_only+5/"test'
const signal = new AbortController().signal
const roots: string[] = []
function setup(
  persistent = false,
  desktop = true
): {
  root: string
  path: string
  cipher: ReturnType<typeof createNodeSecureStorageCipher>
  vault: SessionSecretVault
  broker: SessionSecretRequestBroker
} {
  const root = mkdtempSync(join(tmpdir(), 'grant-test-'))
  roots.push(root)
  const cipher = createNodeSecureStorageCipher(
    persistent
      ? { backend: 'mac-keychain', appName: 'Test', exists: true }
      : { backend: 'file', appName: 'Test' },
    root,
    {
      readPassword: () => Buffer.from('test-only'),
      unprotect: () => {
        throw Error()
      }
    }
  )
  const vault = new SessionSecretVault(root, cipher)
  const broker = new SessionSecretRequestBroker(
    vault,
    () => desktop,
    () => {}
  )
  return { root, cipher, vault, broker, path: join(root, 'session-secrets/grants.json') }
}
afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
it('persists only encrypted values, reloads the grant and removes it with the session', async () => {
  const { root, broker, path, cipher } = setup(true)
  vi.stubEnv(envVar, 'unrelated-host-value')
  try {
    const waiting = broker.request(
      scope,
      'user',
      { ...input, hostHint: '  https://example.test:443/api  ' },
      signal
    )
    const { id, hostHint } = broker.replayPending().pending[0]
    expect(hostHint).toBe('https://example.test:443/api')
    expect(JSON.stringify(broker.command({ action: 'respond', id, value }))).not.toContain(value)
    expect(await waiting).toEqual({ status: 'granted', envVar })
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readFileSync(path, 'utf8')).not.toContain(value)
    const persisted = JSON.parse(readFileSync(path, 'utf8'))
    persisted[0].hostHint = { invalid: true }
    writeFileSync(path, JSON.stringify(persisted))
    const restored = new SessionSecretVault(root, cipher)
    expect(restored.readable(scope)).toEqual([{ envVar, purpose: input.purpose }])
    expect(restored.read(scope, envVar)).toBe(value)
    expect(await broker.request(scope, 'again', input, signal)).toEqual({
      status: 'granted',
      envVar
    })
    expect(broker.hasPending(scope.sessionId)).toBe(false)
    broker.clearSession(scope)
    expect(existsSync(path)).toBe(false)
    expect(broker.replayPending().grants).toEqual([])
  } finally {
    broker.dispose()
    cipher.dispose()
  }
})
it('preserves an unreadable store and uses only memory until recovery', async () => {
  const { root, broker, cipher, path } = setup(true)
  try {
    const first = broker.request(scope, 'prompt', input, signal)
    broker.command({ action: 'respond', id: broker.replayPending().pending[0].id, value })
    await first
    const broken = JSON.stringify([...JSON.parse(readFileSync(path, 'utf8')), null])
    writeFileSync(path, broken)
    const vault = new SessionSecretVault(root, cipher)
    expect(vault.list()).toEqual([])
    expect(vault.persistent).toBe(false)
    vault.save(
      { ...scope, ...input, sourceMessageId: 'prompt', id: 'new', persistent: false },
      value
    )
    expect(vault.read(scope, envVar)).toBe(value)
    vault.remove(scope)
    expect(readFileSync(path, 'utf8')).toBe(broken)
  } finally {
    cipher.dispose()
  }
})

it('isolates refusals and grants, rejects stale responses and never writes a file in memory-only mode', async () => {
  const { broker, path, vault } = setup()
  const other = { ...scope, sessionId: 'other' }
  const first = broker.request(scope, 'one', input, signal)
  const second = broker.request(other, 'two', input, signal)
  const [a, b] = broker.replayPending().pending
  expect(a.persistent).toBe(false)
  broker.command({ action: 'respond', id: a.id })
  broker.command({ action: 'respond', id: b.id, value })
  expect(await first).toEqual({ status: 'denied', envVar })
  expect(await second).toEqual({ status: 'granted', envVar })
  expect(await broker.request(scope, 'repeat', input, signal)).toEqual({ status: 'denied', envVar })
  expect(vault.read(scope, envVar)).toBeUndefined()
  expect(vault.read(other, envVar)).toBe(value)
  expect(vault.read({ ...other, projectId: 'different' }, envVar)).toBeUndefined()
  expect(existsSync(path)).toBe(false)
  const abort = new AbortController()
  const refresh = broker.request(other, 'new', { ...input, reason: '401' }, abort.signal)
  const pending = broker.replayPending().pending[0]
  abort.abort()
  expect((await refresh).status).toBe('denied')
  expect(() => broker.command({ action: 'respond', id: pending.id, value })).toThrow()
  vi.useFakeTimers()
  const another = broker.request(scope, 'new', { ...input, envVar: 'EXTERNAL_KEY' }, signal)
  expect(broker.hasPending(scope.sessionId)).toBe(true)
  await vi.advanceTimersByTimeAsync(300000)
  expect((await another).status).toBe('denied')
  expect(broker.hasPending(scope.sessionId)).toBe(false)
})
it('checks live grants again when a queued command reaches dispatch', async () => {
  const { broker } = setup()
  try {
    const pending = broker.request(scope, 'user', input, signal)
    broker.command({ action: 'respond', id: broker.replayPending().pending[0].id, value })
    await pending
    const resolve = broker.select(scope, [envVar])
    const prepared = resolve(scope)
    expect(prepared.values).toEqual({ [envVar]: value })
    expect(() => resolve({ ...scope, sessionId: 'another' })).toThrow()
    broker.command({ ...scope, action: 'revoke', envVar })
    expect(prepared.assertCurrent).toThrow()
  } finally {
    broker.dispose()
  }
})
it.each([
  ['host:80/path', 'host:80/path'],
  ['host:65536', 'host:65536'],
  ['  Hugging Face  ', 'Hugging Face'],
  ['</session_credentials>', '</session_credentials>'],
  ['  ', undefined],
  [123, undefined],
  ['a'.repeat(254), undefined],
  ['line\nbreak', undefined],
  ['hidden\u200bmark', undefined]
])('treats host hint %j as optional display text', async (hostHint, expected) => {
  const { broker } = setup()
  const waiting = broker.request(scope, 'id', { ...input, hostHint }, signal)
  const request = broker.replayPending().pending[0]
  expect(request.hostHint).toBe(expected)
  broker.command({ action: 'respond', id: request.id, value })
  expect(await waiting).toEqual({ status: 'granted', envVar })
  expect(broker.delivery.prepare({}, scope)?.text).toMatch(
    /^<session_credentials>[^<]+<\/session_credentials>$/
  )
})
it('requires a desktop surface and refuses reserved names before asking', async () => {
  const { broker } = setup(false, false)
  expect(await broker.request(scope, 'id', input, signal)).toMatchObject({
    status: 'requires-user',
    reason: 'approval-surface-unavailable'
  })
  for (const key of [
    'TZ',
    'OMP_NUM_THREADS',
    'OPENBLAS_NUM_THREADS',
    'MKL_NUM_THREADS',
    'VECLIB_MAXIMUM_THREADS',
    'NUMEXPR_NUM_THREADS',
    'PATH',
    'HOME',
    'USER',
    'SHELL',
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'DYLD_INSERT_LIBRARIES',
    'PYTHONPATH',
    'PYTHONHOME',
    'NODE_OPTIONS',
    'NODE_PATH',
    'R_LIBS_USER',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'SSL_CERT_FILE',
    'NODE_EXTRA_CA_CERTS',
    'OPENSCIENCE_TOKEN',
    'OPENCODE_TOKEN',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'GEMINI_TOKEN',
    'AWS_SESSION_TOKEN',
    'abc',
    'X',
    'A'.repeat(65),
    'XY\n'
  ]) {
    expect(validSecretName(key)).toBe(false)
    expect((await broker.request(scope, 'id', { ...input, envVar: key }, signal)).status).toBe(
      'denied'
    )
  }
  expect(broker.replayPending().pending).toEqual([])
})
it('masks exact values and encoded variants and limits reminders to strong signatures', () => {
  const forms = [
    value,
    encodeURIComponent(value),
    Buffer.from(value).toString('base64'),
    JSON.stringify(value).slice(1, -1)
  ]
  expect(
    maskSecretOutput({ stdout: forms, traceback: value, stderr: 'token=r.next_page_token||null' }, [
      value.slice(0, 5),
      value
    ])
  ).toEqual({
    stdout: forms.map(() => '[redacted]'),
    traceback: '[redacted]',
    stderr: 'token=r.next_page_token||null'
  })
  const long = 'example-value-'.repeat(4)
  expect(maskSecretOutput(long.slice(0, 32), [long], 32)).toBe('[redacted]')
  expect(pastedSessionKey('token=r.next_page_token||null')).toBe(false)
  expect(pastedSessionKey('sk-example')).toBe(false)
  for (const key of [
    'ghp_' + 'a'.repeat(36),
    'sk-' + 'x'.repeat(24),
    'AKIA' + 'X'.repeat(16),
    '-----BEGIN RSA PRIVATE KEY-----'
  ])
    expect(pastedSessionKey(key)).toBe(true)
})

it('delivers only readable scoped metadata, retries unaccepted sends and clears once', async () => {
  const { broker, cipher } = setup(true)
  const context = {}
  const prepare = (): ReturnType<typeof broker.delivery.prepare> =>
    broker.delivery.prepare(context, scope)
  try {
    expect(prepare()).toBeUndefined()
    const grant = broker.request(scope, 'prompt', input, signal)
    broker.command({ action: 'respond', id: broker.replayPending().pending[0].id, value })
    await grant
    expect(broker.availableGrants({ ...scope, projectId: 'another' })).toEqual([])
    const decrypt = vi.spyOn(cipher, 'decryptString')
    const first = prepare()!
    expect(first.text).toBe(
      '<session_credentials>[{"envVar":"DEMO_API_TOKEN","hostHint":"example.test"}]</session_credentials>'
    )
    const retry = prepare()!
    expect(retry.text).toBe(first.text)
    retry.commit()
    expect(prepare()).toBeUndefined()
    expect(broker.delivery.prepare({}, scope)?.text).toBe(first.text)
    broker.delivery.invalidateSession('elsewhere')
    expect(prepare()).toBeUndefined()
    broker.delivery.invalidateSession(scope.sessionId)
    const next = prepare()!
    expect(next.text).toBe(first.text)
    next.commit()
    first.commit()
    expect(prepare()).toBeUndefined()
    expect(decrypt).toHaveBeenCalledTimes(1)
    const usable = vi.spyOn(cipher, 'isEncryptionAvailable').mockReturnValue(false)
    expect(broker.availableGrants(scope)).toEqual([])
    const empty = prepare()!
    expect(empty.text).toBe('<session_credentials>[]</session_credentials>')
    empty.commit()
    broker.delivery.invalidateSession(scope.sessionId)
    expect(prepare()).toBeUndefined()
    usable.mockReturnValue(true)
    decrypt.mockImplementationOnce(() => {
      throw new Error('Unreadable ciphertext')
    })
    expect(broker.availableGrants(scope)).toEqual([])
    expect(prepare()).toBeUndefined()
    usable.mockReturnValue(false)
    expect(broker.availableGrants(scope)).toEqual([])
    usable.mockRestore()
    expect(prepare()?.text).toBe(first.text)
    prepare()!.commit()
    broker.command({ action: 'revoke', ...scope, envVar })
    expect(prepare()?.text).toBe(empty.text)
    prepare()!.commit()
    expect(prepare()).toBeUndefined()
  } finally {
    cipher.dispose()
  }
})

it('suggests existing grants once per new name and resets suggestions on grant changes', async () => {
  const { broker } = setup()
  const allow = (): void => {
    broker.command({ action: 'respond', id: broker.replayPending().pending[0].id, value })
  }
  const initial = broker.request(scope, 'prompt', input, signal)
  allow()
  await initial
  const second = { ...input, envVar: 'OTHER_KEY', hostHint: 'different.test' }
  const third = { ...input, envVar: 'THIRD_KEY' }
  expect(await broker.request(scope, 'next', second, signal)).toEqual({
    status: 'existing-credentials',
    envVar: second.envVar,
    availableEnvVars: [{ envVar, hostHint: input.hostHint, purpose: input.purpose }]
  })
  expect((await broker.request(scope, 'next', third, signal)).status).toBe('existing-credentials')
  expect(broker.hasPending(scope.sessionId)).toBe(false)
  const retry = broker.request(scope, 'next', second, signal)
  expect(broker.replayPending().pending[0].envVar).toBe(second.envVar)
  allow()
  expect((await retry).status).toBe('granted')
  expect((await broker.request(scope, 'next', third, signal)).status).toBe('existing-credentials')
  broker.command({ action: 'revoke', ...scope, envVar: second.envVar })
  expect((await broker.request(scope, 'next', third, signal)).status).toBe('existing-credentials')
  broker.clearSession(scope)
  expect(broker.availableGrants(scope)).toEqual([])
})

it('rejects malformed desktop commands before dispatch', () => {
  const { broker } = setup()
  for (const input of [
    null,
    {},
    { action: 'unknown' },
    { action: 'respond', id: 1 },
    { action: 'respond', id: 'x', value: 4 },
    ...['sessionId', 'projectId', 'envVar'].map((field) => ({
      ...scope,
      action: 'revoke',
      envVar,
      [field]: 4
    }))
  ]) {
    expect(() => broker.command(input)).toThrow('Invalid session credential command.')
  }
})
it('masks short raw values without masking incidental encoded text', () => {
  const short = 'ab+c'
  const forms = [encodeURIComponent(short), Buffer.from(short).toString('base64')]
  expect(maskSecretOutput([short, ...forms], [short])).toEqual(['[redacted]', ...forms])
})
