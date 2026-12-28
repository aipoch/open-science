import { randomUUID } from 'node:crypto'
import { SkillReleaseInstallConflict } from '@aipoch/skills'
import type { SkillReleasePackage } from '@aipoch/skills/sources'
import { readBoundedResponseBytes } from '@aipoch/providers/transport'
import { z } from 'zod'
import { TeamApiError, type TeamView } from '../../shared/team'
import { buildTeamConnectionKey, isAllowedTeamCaseDownloadUrl } from '../../shared/team-cases'
import {
  teamSkillReceiptSchema,
  teamSkillResponses,
  teamSkillsRequest,
  type TeamSkill,
  type TeamSkillError,
  type TeamSkillDetail,
  type TeamSkillLocal,
  type TeamSkillLookup,
  type TeamSkillPrepared,
  type TeamSkillReceipt,
  type TeamSkillStatus,
  type TeamSkillTicket,
  type TeamSkillsRequest,
  type TeamSkillsResponse,
  type TeamSkillsResult
} from '../../shared/team-skills'
import { netFetchStandard } from '../network-fetch'
import type { TeamAccountOwner } from '../settings/team-account-owner'
import { TeamSkillHiddenFilesError, type SkillCatalogModule } from '../skills/catalog'
import {
  bindImportedTeamSkillReceipt,
  buildTeamSkillUpload,
  canShareLocalSkill,
  localTeamSkillStatus,
  TeamSkillFailure,
  teamSkillReceipt,
  teamSkillReleasePolicy,
  readInstalledTeamSkillDigest,
  readInstalledTeamSkillSnapshot,
  readSkillSource,
  refreshTeamSkillReceipt,
  sameTeamSkillSource,
  verifyTeamSkillPackage,
  type LocalTeamSkill
} from './package'

type Scope = { serverUrl: string; orgId: string; accountId: string }
type Request = TeamSkillsRequest
type Response = TeamSkillsResponse[keyof TeamSkillsResponse]
type Prepared = {
  localId: string
  view: TeamSkillPrepared
  archive: Uint8Array
  previous?: TeamSkillReceipt
  rebindRemoved?: boolean
  bindImported?: boolean
  publishedDiskDigest?: string
  expires: number
}
type Run = { scope: Scope; signal: AbortSignal }
const cacheLifetime = 10 * 60_000

export async function lookupTeamSkills(
  ids: string[],
  request: (ids: string[]) => Promise<TeamSkillLookup[]>
): Promise<Map<string, TeamSkillLookup>> {
  const uniqueIds = [...new Set(ids)]
  const found = new Map<string, TeamSkillLookup>()
  for (let start = 0; start < uniqueIds.length; start += 100) {
    const batch = uniqueIds.slice(start, start + 100)
    const expected = new Set(batch)
    for (const item of await request(batch)) {
      if (expected.has(item.id)) found.set(item.id, item)
    }
  }
  return found
}

function releaseMatches(ticket: TeamSkillTicket, skill: TeamSkill): boolean {
  return (
    ticket.version === skill.version &&
    ticket.size_bytes === skill.size_bytes &&
    ticket.skill_name === skill.skill_name &&
    ticket.display_name === skill.display_name &&
    ticket.code === skill.code &&
    ticket.sha256 === skill.sha256 &&
    ticket.content_sha256 === skill.content_sha256 &&
    ticket.descriptor_sha256 === skill.descriptor_sha256
  )
}

export async function downloadTeamSkill(
  skill: TeamSkill,
  ticketFor: () => Promise<TeamSkillTicket>,
  signal: AbortSignal,
  baseFetch: typeof fetch = netFetchStandard
): Promise<ReturnType<typeof verifyTeamSkillPackage>> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const ticket = await ticketFor()
    if (!releaseMatches(ticket, skill)) throw new TeamSkillFailure('version-changed')
    if (!isAllowedTeamCaseDownloadUrl(ticket.url)) throw new TeamSkillFailure('integrity')
    const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(120_000)])
    const response = await baseFetch(ticket.url, {
      headers: new Headers(),
      credentials: 'omit',
      redirect: 'error',
      signal: downloadSignal
    }).catch(() => {
      throw new TeamSkillFailure(downloadSignal.aborted ? 'timeout' : 'network')
    })
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => undefined)
      throw new TeamSkillFailure('integrity')
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      if (response.status === 403 || response.status === 404) {
        if (attempt === 0) continue
        throw new TeamSkillFailure('version-changed')
      }
      throw new TeamSkillFailure('network')
    }
    const bytes = await readBoundedResponseBytes(
      response,
      ticket.size_bytes,
      'Team Skill ZIP',
      undefined,
      downloadSignal
    ).catch(() => {
      throw new TeamSkillFailure(downloadSignal.aborted ? 'timeout' : 'integrity')
    })
    signal.throwIfAborted()
    return verifyTeamSkillPackage(bytes, ticket, skill)
  }
  throw new TeamSkillFailure('version-changed')
}

const errorFor = (error: unknown): TeamSkillsResult<never> => {
  if (error instanceof TeamSkillFailure) return { ok: false, error: error.code, ...error.details }
  if (error instanceof TeamSkillHiddenFilesError)
    return {
      ok: false,
      error: 'hidden-files',
      files: error.files.map((file) => file.slice(0, 200))
    }
  if (error instanceof SkillReleaseInstallConflict) return { ok: false, error: 'version-changed' }
  if (error instanceof TeamApiError) {
    if (error.code === 'network' || error.code === 'timeout' || error.code === 'cancelled') {
      return { ok: false, error: error.code }
    }
    if (error.status === 401 || error.status === 403) return { ok: false, error: 'unavailable' }
    const codes: Record<string, TeamSkillError> = {
      SKILL_NOT_FOUND: 'version-changed',
      SKILL_SESSION_CHANGED: 'cancelled',
      SKILL_NAME_TAKEN: 'name-taken',
      VERSION_CONFLICT: 'version-changed',
      VERSION_NOT_NEWER: 'version-not-newer',
      PACKAGE_TOO_LARGE: 'package-limit',
      PACKAGE_INVALID: 'package-invalid',
      MULTIPLE_SKILLS_NOT_SUPPORTED: 'package-invalid',
      SKILL_NAME_MISMATCH: 'package-invalid',
      STORAGE_NOT_CONFIGURED: 'storage',
      STORAGE_UNAVAILABLE: 'storage',
      UPLOAD_BUSY: 'upload-busy'
    }
    const owner = error.details?.owner_display_name
    const code = error.details?.code
    return {
      ok: false,
      error: (error.reason && codes[error.reason]) || 'unknown',
      ...(typeof owner === 'string' ? { owner: owner.slice(0, 200) } : {}),
      ...(typeof code === 'string' ? { code: code.slice(0, 8) } : {})
    }
  }
  return { ok: false, error: 'unknown' }
}

export class TeamSkillService {
  private key = ''
  private connection = new AbortController()
  // A prepared upload or reviewed download can each retain a full package in memory.
  private prepared?: Prepared
  private reviewed?: { pkg: SkillReleasePackage; token: string; expires: number }
  private cacheTimer?: ReturnType<typeof setTimeout>
  private packageBusy = false
  private preparing?: { controller: AbortController; done: Promise<void> }
  private upload?: {
    token: string
    controller: AbortController
    progress: { sent: number; total: number }
  }

  constructor(
    private readonly team: Pick<TeamAccountOwner, 'getView' | 'teamSkill'>,
    private readonly catalog: Pick<
      SkillCatalogModule,
      'organizationLocalSkills' | 'withHostSkillRead' | 'previewTeamSkill' | 'installTeamSkill'
    >,
    private readonly storageRoot: string,
    private readonly downloadFetch: typeof fetch = netFetchStandard
  ) {}

  handleTeamViewChanged(view: TeamView = this.team.getView()): void {
    const key = buildTeamConnectionKey(view)
    if (key === this.key) return
    this.dispose()
    this.key = key
    this.connection = new AbortController()
  }

  dispose(): void {
    this.connection.abort()
    this.preparing?.controller.abort()
    this.preparing = undefined
    this.prepared = undefined
    this.reviewed = undefined
    this.upload = undefined
    clearTimeout(this.cacheTimer)
  }

  private scheduleCacheExpiry(): void {
    clearTimeout(this.cacheTimer)
    const expires = Math.min(this.prepared?.expires ?? Infinity, this.reviewed?.expires ?? Infinity)
    if (!Number.isFinite(expires)) return
    this.cacheTimer = setTimeout(
      () => {
        if (this.prepared && this.prepared.expires <= Date.now()) this.prepared = undefined
        if (this.reviewed && this.reviewed.expires <= Date.now()) this.reviewed = undefined
        this.scheduleCacheExpiry()
      },
      Math.max(1, expires - Date.now())
    )
    this.cacheTimer.unref()
  }

  async execute(
    raw: unknown,
    expectedConnection: string,
    callerSignal: AbortSignal
  ): Promise<TeamSkillsResult<Response>> {
    const request = teamSkillsRequest.parse(raw)
    const view = this.team.getView()
    this.handleTeamViewChanged(view)
    if (view.state !== 'authenticated' || !view.serverUrl || !view.orgId || !view.accountId)
      return { ok: false, error: 'unavailable' }
    if (expectedConnection !== this.key) return { ok: false, error: 'cancelled' }
    const signal = AbortSignal.any([this.connection.signal, callerSignal])
    const run = {
      signal,
      scope: { serverUrl: view.serverUrl, orgId: view.orgId, accountId: view.accountId }
    }
    try {
      signal.throwIfAborted()
      const value = await this.dispatch(request, run)
      signal.throwIfAborted()
      return { ok: true, value }
    } catch (error) {
      return signal.aborted ? { ok: false, error: 'cancelled' } : errorFor(error)
    }
  }

  private async read<S extends z.ZodType>(
    schema: S,
    input: Parameters<TeamAccountOwner['teamSkill']>[0],
    signal: AbortSignal
  ): Promise<z.output<S>> {
    const body = await this.team.teamSkill(input, signal)
    signal.throwIfAborted()
    return schema.parse(body)
  }

  private readList(
    filters: Extract<Parameters<TeamAccountOwner['teamSkill']>[0], { kind: 'list' }>['filters'],
    signal: AbortSignal
  ): Promise<z.output<typeof teamSkillResponses.list>> {
    return this.read(teamSkillResponses.list, { kind: 'list', filters }, signal)
  }

  private async detail(id: string, signal: AbortSignal): Promise<TeamSkillDetail> {
    const { skill } = await this.read(teamSkillResponses.detail, { kind: 'detail', id }, signal)
    if (skill.id !== id) throw new TeamSkillFailure('integrity')
    return skill
  }

  private async localSkills(): Promise<LocalTeamSkill[]> {
    const entries = await this.catalog.organizationLocalSkills()
    return Promise.all(
      entries.map(async (entry) => ({
        ...entry,
        marker: await readSkillSource(entry.skill)
      }))
    )
  }

  private async dispatch(request: Request, run: Run): Promise<Response> {
    const { signal } = run
    switch (request.action) {
      case 'local':
        return this.local(run)
      case 'categories':
        return (await this.read(teamSkillResponses.categories, { kind: 'categories' }, signal))
          .dictionary.items
      case 'list': {
        const { q, category, page } = request
        const [list, locals] = await Promise.all([
          this.readList({ q: q.trim(), category, page }, signal),
          this.localSkills()
        ])
        const statuses: Record<string, TeamSkillStatus> = {}
        for (const item of list.items) {
          signal.throwIfAborted()
          statuses[item.id] = await this.statusFor(item, locals, run)
        }
        return { ...list, statuses }
      }
      case 'detail': {
        const skill = await this.detail(request.id, signal)
        return {
          skill,
          status: await this.statusFor(skill, await this.localSkills(), run)
        }
      }
      case 'progress':
        return this.upload?.token === request.token ? this.upload.progress : null
      case 'cancel': {
        if (this.prepared?.view.token === request.token) this.prepared = undefined
        if (this.upload?.token !== request.token) return false
        this.upload.controller.abort()
        return true
      }
      case 'prepare': {
        if (this.packageBusy) throw new TeamSkillFailure('upload-busy')
        while (this.preparing) {
          const previous = this.preparing
          previous.controller.abort()
          await previous.done.catch(() => undefined)
          signal.throwIfAborted()
          if (this.packageBusy) throw new TeamSkillFailure('upload-busy')
        }
        const controller = new AbortController()
        const prepareSignal = AbortSignal.any([signal, controller.signal])
        const work = this.prepare(request.localId, { ...run, signal: prepareSignal })
        const current = {
          controller,
          done: work.then(
            () => undefined,
            () => undefined
          )
        }
        this.preparing = current
        try {
          return await work
        } catch (error) {
          if (controller.signal.aborted) throw new TeamSkillFailure('cancelled')
          throw error
        } finally {
          if (this.preparing === current) this.preparing = undefined
        }
      }
      case 'publish':
      case 'preview':
      case 'install':
        if (this.packageBusy) throw new TeamSkillFailure('upload-busy')
        this.packageBusy = true
        try {
          if (request.action === 'publish') return await this.publish(request, run)
          return await this.installOrPreview(request, run)
        } finally {
          this.packageBusy = false
        }
    }
  }

  private async statusFor(
    skill: TeamSkill,
    locals: LocalTeamSkill[],
    run: Run
  ): Promise<TeamSkillStatus> {
    return this.readStatus(
      {
        name: skill.skill_name,
        id: skill.id,
        ownerId: skill.owner.id,
        version: skill.version,
        contentSha256: skill.content_sha256,
        updatedAt: skill.updated_at
      },
      locals,
      run
    )
  }

  private async readStatus(
    remoteSkill: {
      name: string
      id: string
      ownerId: string
      version: string
      contentSha256: string
      updatedAt: string
    },
    locals: LocalTeamSkill[],
    run: Run
  ): Promise<TeamSkillStatus> {
    run.signal.throwIfAborted()
    const { scope } = run
    const { name, id, ownerId, version, contentSha256, updatedAt } = remoteSkill
    const matches = locals.filter((local) => local.skill.name.toLowerCase() === name)
    const local =
      matches.find((entry) => entry.skill.source === 'featured') ??
      matches.find((entry) => entry.marker.lab !== undefined) ??
      matches[0]
    const remote = {
      name,
      ownerId,
      source: { serverUrl: scope.serverUrl, orgId: scope.orgId, skillId: id },
      version
    }
    const status = localTeamSkillStatus(local, remote, scope.accountId)
    if (!local) return { ...status, remoteId: id }
    if (status.kind === 'personal') {
      const remoteUpdatedAtMs = Date.parse(updatedAt)
      if (!Number.isFinite(remoteUpdatedAtMs)) return { ...status, remoteId: id }
      try {
        const snapshot = await readInstalledTeamSkillSnapshot(
          local.skill,
          this.storageRoot,
          run.signal
        )
        let personalUpdate =
          snapshot.digest !== contentSha256 && remoteUpdatedAtMs > snapshot.latestMtimeMs
        if (personalUpdate) {
          const uploaded = await buildTeamSkillUpload(
            local.skill,
            this.storageRoot,
            run.signal
          ).catch(() => undefined)
          if (uploaded?.contentSha256 === contentSha256) personalUpdate = false
        }
        return {
          ...localTeamSkillStatus(local, remote, scope.accountId, false, personalUpdate),
          remoteId: id
        }
      } catch {
        return { ...status, remoteId: id }
      }
    }
    if (!['installed', 'update'].includes(status.kind)) return { ...status, remoteId: id }
    const receipt = teamSkillReceiptSchema.parse(local.marker.lab)
    let changed = true
    try {
      const digest = await readInstalledTeamSkillDigest(local.skill, this.storageRoot, run.signal)
      changed = digest !== receipt.installedContentSha256
    } catch {
      // An unreadable package must never be presented as a clean installation.
    }
    return { ...localTeamSkillStatus(local, remote, scope.accountId, changed), remoteId: id }
  }

  private async lookupOwnedPersonalRemotes(
    names: string[],
    run: Run
  ): Promise<Map<string, TeamSkill>> {
    const found = new Map<string, TeamSkill>()
    if (names.length === 0) return found
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < names.length) {
        if (run.signal.aborted) return
        const name = names[cursor++]
        try {
          const { items } = await this.readList({ name }, run.signal)
          const match = items.find(
            (item) => item.skill_name === name && item.owner.id === run.scope.accountId
          )
          if (match) found.set(name, match)
        } catch {
          // Best-effort lookup for receipt-less personal skills.
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, names.length) }, () => worker()))
    return found
  }

  private async local(run: Run): Promise<TeamSkillsResponse['local']> {
    const locals = await this.localSkills()
    const matches = locals.map((local) => {
      const parsed = teamSkillReceiptSchema.safeParse(local.marker.lab)
      const receipt =
        parsed.success &&
        sameTeamSkillSource(parsed.data, {
          serverUrl: run.scope.serverUrl,
          orgId: run.scope.orgId,
          skillId: parsed.data.skillId
        })
          ? parsed.data
          : undefined
      return { local, receipt }
    })
    const ids = matches.flatMap(({ receipt }) => (receipt ? [receipt.skillId] : []))
    const personalNames = [
      ...new Set(
        matches
          .filter(
            ({ local, receipt }) =>
              !receipt && local.skill.source === 'personal' && canShareLocalSkill(local, run.scope)
          )
          .map(({ local }) => local.skill.name.toLowerCase())
      )
    ]
    const [lookup, personalRemotes] = await Promise.all([
      lookupTeamSkills(
        ids,
        async (batch) =>
          (await this.read(teamSkillResponses.lookup, { kind: 'lookup', ids: batch }, run.signal))
            .items
      ).catch(() => undefined),
      this.lookupOwnedPersonalRemotes(personalNames, run)
    ])
    const projection: Record<string, TeamSkillLocal> = Object.create(null)
    for (const { local, receipt } of matches) {
      const receiptRemote = receipt && lookup?.get(receipt.skillId)
      const personalRemote =
        !receipt && local.skill.source === 'personal'
          ? personalRemotes.get(local.skill.name.toLowerCase())
          : undefined
      const remote = receiptRemote
        ? {
            name: receiptRemote.skill_name,
            id: receiptRemote.id,
            ownerId: receiptRemote.owner_id,
            version: receiptRemote.version,
            contentSha256: receiptRemote.content_sha256,
            updatedAt: receiptRemote.updated_at,
            canUpdate: receiptRemote.can_update
          }
        : personalRemote
          ? {
              name: personalRemote.skill_name,
              id: personalRemote.id,
              ownerId: personalRemote.owner.id,
              version: personalRemote.version,
              contentSha256: personalRemote.content_sha256,
              updatedAt: personalRemote.updated_at,
              canUpdate: personalRemote.can_update
            }
          : undefined
      const share = canShareLocalSkill(local, run.scope)
        ? remote?.canUpdate
          ? 'update'
          : 'share'
        : undefined
      let status: TeamSkillStatus | undefined
      if (remote) status = await this.readStatus(remote, locals, run)
      else if (receipt && lookup) status = { kind: 'removed', localId: local.skill.id }
      if (share || status) projection[local.skill.id] = { share, status }
    }
    return projection
  }

  private async prepare(localId: string, run: Run): Promise<TeamSkillPrepared> {
    this.prepared = undefined
    const local = (await this.localSkills()).find((entry) => entry.skill.id === localId)
    if (!local || !canShareLocalSkill(local, run.scope))
      throw new TeamSkillFailure('source-conflict')
    const { signal } = run
    const { items } = await this.readList({ name: local.skill.name }, signal)
    const existing = items.find(({ skill_name }) => skill_name === local.skill.name)
    let removedReceiptId: string | undefined
    if (!existing) {
      const parsed = teamSkillReceiptSchema.safeParse(local.marker.lab)
      if (
        parsed.success &&
        parsed.data.id === local.skill.name &&
        sameTeamSkillSource(parsed.data, {
          serverUrl: run.scope.serverUrl,
          orgId: run.scope.orgId,
          skillId: parsed.data.skillId
        })
      ) {
        const confirmed = await lookupTeamSkills(
          [parsed.data.skillId],
          async (batch) =>
            (await this.read(teamSkillResponses.lookup, { kind: 'lookup', ids: batch }, signal))
              .items
        ).catch(() => undefined)
        if (confirmed && !confirmed.has(parsed.data.skillId)) removedReceiptId = parsed.data.skillId
      }
    }
    const result = await this.catalog.withHostSkillRead(localId, async (skill) => {
      signal.throwIfAborted()
      const marker = await readSkillSource(skill)
      if (!canShareLocalSkill({ ...local, skill, marker }, run.scope))
        throw new TeamSkillFailure('source-conflict')
      const receipt = teamSkillReceiptSchema.safeParse(marker.lab)
      const rebindRemoved = Boolean(
        !existing &&
        receipt.success &&
        removedReceiptId &&
        receipt.data.skillId === removedReceiptId
      )
      const previous =
        receipt.success && (receipt.data.skillId === existing?.id || rebindRemoved)
          ? receipt.data
          : undefined
      const bindImported = skill.source === 'imported' && marker.lab === undefined
      const publishedDiskDigest =
        previous || bindImported
          ? await readInstalledTeamSkillDigest(skill, this.storageRoot, signal)
          : undefined
      return {
        ...(await buildTeamSkillUpload(skill, this.storageRoot, signal)),
        previous,
        rebindRemoved,
        bindImported,
        publishedDiskDigest,
        skill
      }
    })
    if (!result) throw new TeamSkillFailure('unavailable')
    signal.throwIfAborted()
    const view = {
      token: randomUUID(),
      skillName: result.skill.name,
      displayName: result.skill.displayName,
      description: Array.from(result.skill.description.slice(0, 8002)).slice(0, 4001).join(''),
      fileCount: result.fileCount,
      sizeBytes: result.archive.archiveBytes.length,
      unpackedBytes: result.unpackedBytes,
      hasScripts: result.hasScripts,
      existing
    }
    this.prepared = {
      localId,
      view,
      archive: result.archive.archiveBytes,
      previous: result.previous,
      rebindRemoved: result.rebindRemoved,
      bindImported: result.bindImported,
      publishedDiskDigest: result.publishedDiskDigest,
      expires: Date.now() + cacheLifetime
    }
    this.scheduleCacheExpiry()
    return view
  }

  private async publish(
    request: Extract<Request, { action: 'publish' }>,
    run: Run
  ): Promise<TeamSkillsResponse['publish']> {
    const prepared = this.prepared
    if (!prepared || prepared.view.token !== request.token || prepared.expires < Date.now())
      throw new TeamSkillFailure('version-changed')
    const { existing } = prepared.view
    if (existing && !existing.can_update)
      throw new TeamSkillFailure('name-taken', {
        owner: existing.owner.display_name,
        code: existing.code
      })
    const controller = new AbortController()
    const upload = {
      token: request.token,
      controller,
      progress: { sent: 0, total: prepared.archive.length }
    }
    this.upload = upload
    const signal = AbortSignal.any([controller.signal, run.signal])
    try {
      const fields = Object.fromEntries(
        Object.entries(request.fields).filter(
          (entry): entry is [string, string] => entry[1] !== undefined
        )
      )
      if (existing) fields.expected_version = existing.version
      if (!fields.category || fields.category === existing?.category) delete fields.category
      if (!existing) delete fields.changelog
      const { skill } = await this.read(
        teamSkillResponses.detail,
        {
          kind: 'publish',
          id: existing?.id,
          fields,
          archive: prepared.archive,
          onProgress: (sent, total) => {
            if (!signal.aborted) upload.progress = { sent, total }
          }
        },
        signal
      )
      if (skill.skill_name !== prepared.view.skillName || (existing && skill.id !== existing.id))
        throw new TeamSkillFailure('integrity')
      this.prepared = undefined
      if ((!prepared.previous && !prepared.bindImported) || !prepared.publishedDiskDigest)
        return { skill }
      const previous = prepared.previous
      const diskDigest = prepared.publishedDiskDigest
      const refreshed = await this.catalog
        .withHostSkillRead(prepared.localId, async (local) => {
          const release = teamSkillReceipt(
            { serverUrl: run.scope.serverUrl, orgId: run.scope.orgId, skillId: skill.id },
            skill
          )
          if (previous) {
            const sourceMatches = prepared.rebindRemoved
              ? sameTeamSkillSource(previous, { ...release, skillId: previous.skillId })
              : sameTeamSkillSource(previous, release)
            if (!sourceMatches || previous.id !== release.id) return false
            await refreshTeamSkillReceipt(local, previous, release, diskDigest, signal)
            return true
          }
          await bindImportedTeamSkillReceipt(local, release, diskDigest, signal)
          return true
        })
        .catch(() => false)
      signal.throwIfAborted()
      return { skill, ...(!refreshed && { receiptRefreshFailed: true }) }
    } catch (error) {
      if (signal.aborted) throw new TeamSkillFailure('cancelled')
      throw error
    } finally {
      if (this.upload === upload) this.upload = undefined
    }
  }

  private async installOrPreview(
    request: Extract<Request, { action: 'install' | 'preview' }>,
    run: Run
  ): Promise<TeamSkillsResponse['install' | 'preview']> {
    const { signal, scope } = run
    const skill = await this.detail(request.id, signal)
    if (skill.descriptor_sha256 !== request.descriptor)
      throw new TeamSkillFailure('version-changed')
    const status = await this.statusFor(skill, await this.localSkills(), run)
    if (status.kind === 'builtin' || status.kind === 'source-conflict')
      throw new TeamSkillFailure(status.kind)
    const source = { serverUrl: scope.serverUrl, orgId: scope.orgId, skillId: skill.id }
    const policy = teamSkillReleasePolicy(source, signal)
    if (request.action === 'install' && request.token) {
      const review = this.reviewed
      if (
        !review ||
        review.token !== request.token ||
        review.expires < Date.now() ||
        review.pkg.receipt.descriptorSha256 !== request.descriptor ||
        review.pkg.receipt.skillId !== skill.id
      )
        throw new TeamSkillFailure('version-changed')
      try {
        const result = await this.catalog.installTeamSkill(
          review.pkg,
          policy,
          signal,
          request.token
        )
        this.reviewed = undefined
        return result
      } catch (error) {
        if (error instanceof TeamSkillHiddenFilesError) this.reviewed = undefined
        throw error
      }
    }
    if (request.action === 'install' && status.kind !== 'available')
      throw new TeamSkillFailure('review-required')
    const files = await downloadTeamSkill(
      skill,
      () => this.read(teamSkillResponses.ticket, { kind: 'ticket', id: skill.id }, signal),
      signal,
      this.downloadFetch
    )
    const pkg = { files, receipt: teamSkillReceipt(source, skill) }
    signal.throwIfAborted()
    if (request.action === 'install') return this.catalog.installTeamSkill(pkg, policy, signal)
    const preview = await this.catalog.previewTeamSkill(pkg, policy, signal)
    signal.throwIfAborted()
    this.reviewed = { pkg, token: preview.token, expires: Date.now() + cacheLifetime }
    this.scheduleCacheExpiry()
    return preview
  }
}
