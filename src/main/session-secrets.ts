import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  isSecureStorageAvailable,
  protectedSafeStorage,
  type SecureStorageCipher
} from './secure-storage'
import type {
  SecretRequest,
  SecretSnapshot,
  SecretCommand,
  PendingSecret,
  SessionSecretScope
} from '../shared/session-secrets'

type Scope = SessionSecretScope
type Grant = SecretRequest & { storageMode: 'persisted' | 'memory-only'; ciphertextBase64?: string }
type AvailableGrant = Pick<SecretRequest, 'envVar' | 'hostHint' | 'purpose'>
type Decision =
  | { status: 'granted' | 'denied' | 'requires-user'; envVar: string; reason?: string }
  | { status: 'existing-credentials'; envVar: string; availableEnvVars: AvailableGrant[] }
type Entry = { request: PendingSecret; settle: (granted: boolean) => void }
const sameSession = (a: Scope, b: Scope): boolean =>
  a.projectId === b.projectId && a.sessionId === b.sessionId
const keyOf = (scope: Scope, name: string): string =>
  JSON.stringify([scope.projectId, scope.sessionId, name])
// These settings are included in execution snapshots even for otherwise empty cells.
const capturedSettings = new Set([
  'TZ',
  'OMP_NUM_THREADS',
  'OPENBLAS_NUM_THREADS',
  'MKL_NUM_THREADS',
  'VECLIB_MAXIMUM_THREADS',
  'NUMEXPR_NUM_THREADS'
])
const reserved =
  /^(?:(?:PATH|HOME|USER|SHELL|IFS|ENV|BASH_ENV|CDPATH|SHELLOPTS|PROMPT_COMMAND|COMSPEC|PATHEXT|SYSTEMROOT|TMP|TEMP|TMPDIR|ALL_PROXY|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|AWS_SESSION_TOKEN|R_PROFILE|R_PROFILE_USER|R_ENVIRON|R_ENVIRON_USER|R_HOME|R_DEFAULT_PACKAGES)$|LD_|DYLD_|PYTHON|NODE_|R_LIBS|OPEN_?SCIENCE_|OPENCODE_|ANTHROPIC_|OPENAI_|GEMINI_|OPENALEX_|GIT_|BASH_|PERL|RUBY|NPM_CONFIG_)/
export const validSecretName = (name: unknown): name is string =>
  typeof name === 'string' &&
  /^[A-Z][A-Z0-9_]{1,63}$/.test(name) &&
  !capturedSettings.has(name) &&
  !reserved.test(name) &&
  !(name in process.env)

const validPurpose = (value: unknown): value is string =>
  typeof value === 'string' &&
  !!value.trim() &&
  value.length <= 300 &&
  !/[\p{Cc}\p{Cf}]/u.test(value)
const validHostHint = (value: unknown): value is string | undefined =>
  value === undefined || (typeof value === 'string' && /^[a-z0-9.-]{1,253}$/i.test(value))

export class SessionSecretVault {
  private grants = new Map<string, Grant>()
  private memory = new Map<string, string>()
  private readonly path: string
  private readonly storageReadable: boolean = true
  constructor(
    root: string,
    private readonly cipher: SecureStorageCipher = protectedSafeStorage
  ) {
    this.path = join(root, 'session-secrets', 'grants.json')
    try {
      const entries: Grant[] = JSON.parse(readFileSync(this.path, 'utf8'))
      if (!Array.isArray(entries)) throw new Error()
      for (const item of entries) {
        if (
          item.storageMode !== 'persisted' ||
          typeof item.ciphertextBase64 !== 'string' ||
          !item.ciphertextBase64 ||
          typeof item.projectId !== 'string' ||
          typeof item.sessionId !== 'string' ||
          typeof item.envVar !== 'string' ||
          !validPurpose(item.purpose) ||
          !validHostHint(item.hostHint)
        )
          throw new Error()
        this.grants.set(keyOf(item, item.envVar), item)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Preserve the original file and never use a partially loaded grant set.
        this.grants.clear()
        this.storageReadable = false
        console.warn('Session credential store unreadable. Using memory-only storage.')
      }
    }
  }
  get persistent(): boolean {
    return this.storageReadable && isSecureStorageAvailable(this.cipher)
  }
  private commit(next: Map<string, Grant>): void {
    if (!this.storageReadable) {
      this.grants = next
      return
    }
    const stored = [...next.values()].filter((item) => item.storageMode === 'persisted')
    if (!stored.length) rmSync(this.path, { force: true })
    else {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
      const temp = this.path + '.' + randomUUID()
      try {
        writeFileSync(temp, JSON.stringify(stored), { mode: 0o600, flag: 'wx' })
        renameSync(temp, this.path)
      } finally {
        rmSync(temp, { force: true })
      }
    }
    this.grants = next
  }
  list(): SecretSnapshot['grants'] {
    return [...this.grants.values()].map(({ projectId, sessionId, envVar }) => ({
      projectId,
      sessionId,
      envVar
    }))
  }
  save(request: PendingSecret, value: string): void {
    if (
      !validSecretName(request.envVar) ||
      typeof value !== 'string' ||
      value.length < 4 ||
      value.length > 8192 ||
      value.includes('\0') ||
      Buffer.from(value).toString() !== value
    )
      throw new Error('Invalid session credential.')
    if (request.persistent && !this.persistent) throw new Error('Secure storage unavailable.')
    const { projectId, sessionId, sourceMessageId, envVar, purpose, hostHint } = request
    const metadata = { projectId, sessionId, sourceMessageId, envVar, purpose, hostHint }
    const key = keyOf(request, envVar)
    const grant: Grant = request.persistent
      ? {
          ...metadata,
          storageMode: 'persisted',
          ciphertextBase64: this.cipher
            .encryptString(JSON.stringify({ key, value }))
            .toString('base64')
        }
      : { ...metadata, storageMode: 'memory-only' }
    this.commit(new Map(this.grants).set(key, grant))
    if (request.persistent) this.memory.delete(key)
    else this.memory.set(key, value)
  }
  read(scope: Scope, name: string): string | undefined {
    if (!validSecretName(name)) return
    const key = keyOf(scope, name)
    const entry = this.grants.get(key)
    if (!entry) return
    if (entry.storageMode === 'memory-only') return this.memory.get(key)
    if (!this.persistent) return
    const record = JSON.parse(
      this.cipher.decryptString(Buffer.from(entry.ciphertextBase64!, 'base64'))
    )
    if (record.key === key && typeof record.value === 'string') return record.value
    throw new Error('Session credential scope mismatch.')
  }
  readable(scope: Scope): AvailableGrant[] {
    const result: AvailableGrant[] = []
    for (const grant of this.grants.values()) {
      if (!sameSession(grant, scope)) continue
      const { envVar, hostHint, purpose } = grant
      try {
        // Metadata can survive an unavailable keychain or an unreadable ciphertext.
        if (!this.read(scope, envVar)) continue
      } catch {
        continue
      }
      result.push({ envVar, ...(hostHint ? { hostHint } : {}), purpose })
    }
    return result.sort((a, b) => a.envVar.localeCompare(b.envVar))
  }
  remove(scope: Scope, name?: string): void {
    const next = new Map(this.grants)
    for (const [key, item] of next)
      if (sameSession(item, scope) && (!name || item.envVar === name)) next.delete(key)
    if (next.size === this.grants.size) return
    this.commit(next)
    for (const key of this.memory.keys()) if (!next.has(key)) this.memory.delete(key)
  }
}

type DeliveryState = {
  issued: number
  accepted?: { sequence: number; revision: string; nonempty: boolean }
}

export class SessionCredentialsDelivery {
  private readonly contexts = new WeakMap<object, DeliveryState>()
  private readonly compactionEpoch = new Map<string, number>()
  constructor(private readonly read: (scope: Scope) => AvailableGrant[]) {}

  invalidateSession(sessionId: string): void {
    const epoch = this.compactionEpoch.get(sessionId)
    if (epoch !== undefined) this.compactionEpoch.set(sessionId, epoch + 1)
  }

  clearSession(sessionId: string): void {
    this.compactionEpoch.delete(sessionId)
  }

  prepare(context: object, scope: Scope): { text: string; commit: () => void } | undefined {
    const grants = this.read(scope)
    const state = this.contexts.get(context) ?? { issued: 0 }
    const nonempty = grants.length > 0
    if (!nonempty && !state.accepted?.nonempty) return
    const epoch = this.compactionEpoch.get(scope.sessionId) ?? 0
    const payload = JSON.stringify(grants.map(({ envVar, hostHint }) => ({ envVar, hostHint })))
    const revision = JSON.stringify([scope.projectId, scope.sessionId, epoch, payload])
    if (state.accepted?.revision === revision) return
    this.compactionEpoch.set(scope.sessionId, epoch)
    this.contexts.set(context, state)
    const sequence = ++state.issued
    return {
      text: `<session_credentials>${payload}</session_credentials>`,
      commit: () => {
        if (sequence > (state.accepted?.sequence ?? 0))
          state.accepted = { sequence, revision, nonempty }
      }
    }
  }
}

export class SessionSecretRequestBroker {
  private pending = new Map<string, Entry>()
  private denied = new Map<string, number>()
  private readonly remindedMissing = new Map<string, Set<string>>()
  readonly delivery = new SessionCredentialsDelivery((scope) => this.availableGrants(scope))
  constructor(
    private readonly vault: SessionSecretVault,
    private readonly available: () => boolean,
    private readonly changed: () => void
  ) {}
  availableGrants(scope: Scope): AvailableGrant[] {
    return this.available() ? this.vault.readable(scope) : []
  }
  replayPending(): SecretSnapshot {
    return { pending: [...this.pending.values()].map((x) => x.request), grants: this.vault.list() }
  }
  hasPending(sessionId: string): boolean {
    return [...this.pending.values()].some((x) => x.request.sessionId === sessionId)
  }
  async request(
    scope: Scope,
    sourceMessageId: string,
    input: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<Decision> {
    const { envVar, purpose, hostHint, reason } = input
    if (
      !validSecretName(envVar) ||
      !validPurpose(purpose) ||
      !sourceMessageId ||
      !validHostHint(hostHint) ||
      typeof reason !== 'string' ||
      !['missing', '401', '403', '429'].includes(reason)
    )
      return { status: 'denied', envVar: '' }
    if (!this.available())
      return { status: 'requires-user', envVar, reason: 'approval-surface-unavailable' }
    const key = keyOf(scope, envVar)
    if (signal.aborted || (this.denied.get(key) ?? 0) > Date.now() || this.pending.has(key))
      return { status: 'denied', envVar }
    if (reason === 'missing') {
      const availableEnvVars = this.availableGrants(scope)
      if (availableEnvVars.some((grant) => grant.envVar === envVar))
        return { status: 'granted', envVar }
      if (availableEnvVars.length) {
        const sessionKey = keyOf(scope, '')
        const reminded = this.remindedMissing.get(sessionKey) ?? new Set<string>()
        if (!reminded.has(envVar)) {
          reminded.add(envVar)
          this.remindedMissing.set(sessionKey, reminded)
          return { status: 'existing-credentials', envVar, availableEnvVars }
        }
      }
    }
    const request: PendingSecret = {
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      envVar,
      purpose,
      hostHint,
      sourceMessageId,
      id: randomUUID(),
      persistent: this.vault.persistent
    }
    return new Promise((resolve) => {
      const abort = (): void => settle(false)
      const timer = setTimeout(abort, 300000)
      timer.unref()
      const settle = (granted: boolean): void => {
        if (this.pending.get(key)?.request !== request) return
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        this.pending.delete(key)
        resolve({ status: granted ? 'granted' : 'denied', envVar })
        this.changed()
      }
      this.pending.set(key, { request, settle })
      signal.addEventListener('abort', abort, { once: true })
      this.changed()
    })
  }
  command(command: SecretCommand): SecretSnapshot {
    if (command.action === 'respond') {
      const item = [...this.pending.values()].find((x) => x.request.id === command.id)
      if (!item) throw new Error('Session credential request expired.')
      const { request } = item
      if (command.value === undefined)
        this.denied.set(keyOf(request, request.envVar), Date.now() + 300_000)
      else {
        this.vault.save(request, command.value)
        this.remindedMissing.delete(keyOf(request, ''))
      }
      item.settle(command.value !== undefined)
    } else if (command.action === 'revoke') {
      if (!command.envVar) throw new Error('Missing credential name.')
      this.vault.remove(command, command.envVar)
      this.remindedMissing.delete(keyOf(command, ''))
      const key = keyOf(command, command.envVar)
      this.denied.set(key, Date.now() + 300_000)
      this.pending.get(key)?.settle(false)
      this.changed()
    }
    return this.replayPending()
  }
  clearSession(scope: Scope): void {
    for (const item of this.pending.values())
      if (sameSession(item.request, scope)) item.settle(false)
    for (const key of this.denied.keys())
      if (key.startsWith(JSON.stringify([scope.projectId, scope.sessionId]).slice(0, -1) + ','))
        this.denied.delete(key)
    this.vault.remove(scope)
    this.delivery.clearSession(scope.sessionId)
    this.remindedMissing.delete(keyOf(scope, ''))
    this.changed()
  }
  dispose(): void {
    for (const item of this.pending.values()) item.settle(false)
  }
  clearProject(projectId: string): void {
    const { pending, grants } = this.replayPending()
    for (const scope of [...pending, ...grants])
      if (scope.projectId === projectId) this.clearSession(scope)
  }
  environment(scope: Scope, names: string[]): Record<string, string> {
    if (names.length && !this.available())
      throw new Error('Session credentials require the desktop app.')
    const env: Record<string, string> = {}
    for (const name of names) {
      const value = this.vault.read(scope, name)
      if (!value) throw new Error('Session credential unavailable. Request authorization first.')
      env[name] = value
    }
    return env
  }
}

export let sessionSecrets: SessionSecretRequestBroker | undefined
export function installSessionSecrets(owner: SessionSecretRequestBroker): () => void {
  sessionSecrets = owner
  return () => {
    owner.dispose()
    if (sessionSecrets === owner) sessionSecrets = undefined
  }
}

// Only a foreground, session-bound Agent call may select variables. The async
// context contains names, never values, and is not part of any Run snapshot.
const selection = new AsyncLocalStorage<Scope & { names: string[] }>()
export const validSecretSelection = (names: unknown): names is string[] =>
  Array.isArray(names) && names.length <= 16 && names.every(validSecretName)

export function withSessionSecrets<T>(scope: Scope, names: unknown, run: () => T): T {
  if (!validSecretSelection(names)) throw new Error('Invalid session credential selection.')
  return selection.run({ ...scope, names }, run)
}
export function selectedSecrets(scope: Partial<Scope>): Record<string, string> {
  const active = selection.getStore()
  if (!active) return {}
  if (scope.projectId !== active.projectId || scope.sessionId !== active.sessionId)
    throw new Error('Session credential scope mismatch.')
  if (!sessionSecrets) throw new Error('Session credentials unavailable.')
  return sessionSecrets.environment(active, active.names)
}

// Approval and sandbox setup can block. A grant may be revoked or replaced
// while a prepared launch is waiting for admission.
export function assertCurrentSessionSecrets(
  scope: Partial<Scope>,
  expected?: Record<string, string>
): void {
  if (!expected || !Object.keys(expected).length) return
  const current = selectedSecrets(scope)
  for (const [name, value] of Object.entries(expected)) {
    if (current[name] !== value) throw new Error('Session credential changed before execution.')
  }
}

export function maskSecretOutput<T>(
  result: T,
  env: Record<string, string> | string[],
  captureLimit?: number
): T {
  const variants = [
    ...new Set(
      Object.values(env)
        .filter((v) => v.length >= 4)
        .flatMap((v) => [
          v,
          encodeURIComponent(v),
          Buffer.from(v).toString('base64'),
          JSON.stringify(v).slice(1, -1)
        ])
    )
  ].sort((a, b) => b.length - a.length)
  if (!variants.length) return result
  const clean = (v: unknown): unknown => {
    if (typeof v === 'string') {
      // Kernel metadata can be clipped before the host receives it.
      if (
        captureLimit &&
        Array.from(v).length === captureLimit &&
        variants.some((variant) => variant.startsWith(v))
      )
        return '[redacted]'
      return variants.reduce((text, variant) => text.replaceAll(variant, '[redacted]'), v)
    }
    if (Array.isArray(v)) return v.map(clean)
    if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype)
      return Object.fromEntries(Object.entries(v).map(([k, item]) => [k, clean(item)]))
    return v
  }
  return clean(result) as T
}
