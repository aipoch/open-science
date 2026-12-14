import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'

import type {
  SkillBundleImportItem,
  SkillReplacementPreview,
  SkillBundlePreview,
  SkillBundlePreviewResult
} from './types'
import { SKILL_NAME_CONFLICT_MESSAGE } from './types'
import { SKILL_IMPORT_LIMITS, isAppOwnedSkillRootFile } from './skill-import-limits'
import {
  fetchSkillFiles,
  fetchSkillPreview,
  parseGitHubSkillUrl,
  parseGitHubRepo,
  scanRepoForSkills,
  type FetchLike,
  type FetchedSkillFile,
  type GitHubFetchOptions,
  type ScannedSkill
} from './github-import'
import { parseSkillDocument } from './frontmatter'
import { createTwoFilesPatch } from 'diff'
import {
  readSpecialistPackageSkillMetadata,
  specialistSkillContentHash
} from './specialist-package-adapter'
import type { BundledSkill } from './registry'
import { canonicalSkillDocument } from './skill-document-name'
import { normalizeImportedSkillName } from './skill-name'
import {
  assertOrdinarySkillFiles,
  discoverSkillRoots,
  formatMegabytes,
  reasonFromError,
  skillContentSignature,
  type SkillRoot
} from './skill-bundle-content'
import { inspectSkillPackage } from './skill-package-inspection'
import type { SkillPackageTransactionOwner } from './skill-package-transaction-owner'
import type { ImportOutcome, ParsedSkillPreview } from './user-skill-import-contracts'
import type {
  SkillReleaseInstallation,
  SkillReleaseConflictReason,
  SkillReleaseUpdateGuard,
  SkillReleaseUpdatePreview
} from './skill-release'
import {
  assertSkillReleasePolicy,
  type SkillReleasePolicy,
  type SkillReleasePackage,
  type InstalledSkillReleaseReceipt
} from './skill-release'
import { UserSkillStore, isUsableSkillName, parseUserSkillId } from './user-skill-store'

// Installation identity excludes the pinned revision; package paths remain case-sensitive.
const githubSourceKey = (url: string): string | undefined => {
  const location = parseGitHubSkillUrl(url)
  return location
    ? JSON.stringify([location.owner.toLowerCase(), location.repo.toLowerCase(), location.path])
    : undefined
}

const parsedSkillPreview = (
  raw: string,
  files: string[],
  fallbackName: string
): ParsedSkillPreview => {
  const { name: frontmatterName, description = '', metadata, body } = parseSkillDocument(raw)
  return {
    name: frontmatterName?.trim() || fallbackName,
    description,
    metadata,
    body,
    files: [...files].sort()
  }
}

const canonicalImportedSkillDocument = (content: Buffer, name: string): Buffer => {
  return Buffer.from(canonicalSkillDocument(content.toString('utf8'), name), 'utf8')
}

export class SkillReleaseInstallConflict extends Error {
  constructor(
    message = 'Release installation conflicts with local content',
    readonly reason: SkillReleaseConflictReason = 'installation-unverifiable'
  ) {
    super(message)
  }
}

type ReleaseImpactReader = SkillReleaseUpdateGuard
type ReleaseTarget = {
  skill: BundledSkill & { source: 'personal' | 'imported' }
  files: FetchedSkillFile[]
  digest: string
  fingerprint: string
  metadata?: NonNullable<Awaited<ReturnType<typeof readSpecialistPackageSkillMetadata>>>
  receipt?: InstalledSkillReleaseReceipt
  usageRevision: string
}

// Owns GitHub and ZIP discovery, preview, deduplication and import. Remote/archive work stays outside
// the shared filesystem lock; recovery through promotion remains one transaction per operation.
export class SkillBundleImportOwner {
  private readonly releasePreviews = new Map<
    string,
    {
      expiresAt: number
      id: string
      release: string
      fingerprint: string
      completedFingerprint?: string
      localSkillId: string
    }
  >()

  constructor(
    private readonly store: UserSkillStore,
    private readonly transactions: SkillPackageTransactionOwner
  ) {}

  async importFromGitHub(
    url: string,
    fetchImpl?: FetchLike,
    reservedNames: readonly string[] = [],
    options: GitHubFetchOptions = {}
  ): Promise<ImportOutcome> {
    const location = parseGitHubSkillUrl(url)
    if (!location) throw new Error('Not a recognizable GitHub URL.')

    const fetcher = fetchImpl ?? (globalThis.fetch as unknown as FetchLike | undefined)
    if (!fetcher) throw new Error('No fetch implementation available.')

    const files = await fetchSkillFiles(location, fetcher, options)
    assertOrdinarySkillFiles(files)
    const signature = skillContentSignature(files)
    const preview = parsedSkillPreview(
      files
        .find((file) => file.relativePath.toLowerCase() === 'skill.md')!
        .content.toString('utf8'),
      files.map((file) => file.relativePath),
      location.path.split('/').filter(Boolean).pop() ?? location.repo
    )
    const baseName = normalizeImportedSkillName(preview.name) || 'skill'

    return this.transactions.runMutationRecovered(async () => {
      const existingDirectoryName = await this.findImportedDirectoryNameByUrl(url)
      if (existingDirectoryName) {
        const existing = await this.transactions.readImportedSource(existingDirectoryName)
        if (
          existing?.signature === signature &&
          (await this.installedMatches(existingDirectoryName, files))
        ) {
          return { status: 'unchanged', id: `imported-${existingDirectoryName}` }
        }
        await this.writeImported(existingDirectoryName, files, url, signature)
        return { status: 'updated', id: `imported-${existingDirectoryName}` }
      }

      const name = await this.store.uniqueImportedName(baseName, reservedNames)
      await this.writeImported(name, files, url, signature)
      return { status: 'imported', id: `imported-${name}` }
    })
  }

  async previewGitHubSkill(
    url: string,
    fetchImpl?: FetchLike,
    options: GitHubFetchOptions = {}
  ): Promise<ParsedSkillPreview> {
    const location = parseGitHubSkillUrl(url)
    if (!location) throw new Error('Not a recognizable GitHub URL.')

    const fetcher = fetchImpl ?? (globalThis.fetch as unknown as FetchLike | undefined)
    if (!fetcher) throw new Error('No fetch implementation available.')

    const fallbackName = location.path.split('/').filter(Boolean).pop() ?? location.repo
    const existing = await this.transactions.runRecovered(() =>
      this.findImportedDirectoryNameByUrl(url)
    )
    if (!existing) {
      const { skillMd, files } = await fetchSkillPreview(location, fetcher, options)
      return parsedSkillPreview(skillMd.toString('utf8'), files, fallbackName)
    }
    // Updating needs actual bytes, including resources; a directory listing cannot identify edits.
    const files = await fetchSkillFiles(location, fetcher, options)
    assertOrdinarySkillFiles(files)
    const skillMd = files.find((file) => file.relativePath.toLowerCase() === 'skill.md')!
    return this.transactions.runRecovered(async () => ({
      ...parsedSkillPreview(
        skillMd.content.toString('utf8'),
        files.map((file) => file.relativePath),
        fallbackName
      ),
      replacement: await this.replacementPreview(existing, files)
    }))
  }

  async previewZip(zip: Buffer): Promise<SkillBundlePreviewResult> {
    const { roots, skipped } = discoverSkillRoots(zip)
    return this.transactions.runRecovered(async () => {
      const previews: SkillBundlePreview[] = []
      const contentSignatures: string[] = []
      let previewContentBytes = 0
      for (const root of roots) {
        try {
          const skillMd = root.files.find((file) => file.relativePath.toLowerCase() === 'skill.md')!
          const previewContentUnavailable =
            previewContentBytes + skillMd.content.length >
            SKILL_IMPORT_LIMITS.maxPreviewContentBytes
          const parsed = parseSkillDocument(skillMd.content.toString('utf8'))
          const name = parsed.name?.trim()
          if (!name) {
            skipped.push({ source: root.subPath || 'skill', reason: 'SKILL.md has no name' })
            continue
          }

          assertOrdinarySkillFiles(root.files)
          const signature = skillContentSignature(root.files)
          const existing = await this.findImportedDirectoryNameBySignature(signature)
          const alreadyImported =
            existing !== undefined && (await this.installedMatches(existing, root.files))
          const replaceableId = alreadyImported
            ? undefined
            : existing
              ? `imported-${existing}`
              : await this.replaceableImportedId(name)

          if (!previewContentUnavailable) previewContentBytes += skillMd.content.length
          previews.push({
            name,
            description: previewContentUnavailable ? '' : (parsed.description ?? ''),
            metadata: previewContentUnavailable ? {} : parsed.metadata,
            body: previewContentUnavailable ? '' : parsed.body,
            previewError: previewContentUnavailable
              ? `SKILL.md preview content exceeds the ${formatMegabytes(SKILL_IMPORT_LIMITS.maxPreviewContentBytes)} cumulative limit. You can still import it.`
              : undefined,
            files: root.files.map((file) => file.relativePath).sort(),
            alreadyImported,
            replaceableId,
            ...(replaceableId
              ? {
                  replacement: await this.replacementPreview(
                    parseUserSkillId(replaceableId)!.directoryName,
                    root.files
                  )
                }
              : {}),
            subPath: root.subPath
          })
          contentSignatures.push(signature)
        } catch (error) {
          skipped.push({ source: root.subPath || 'skill', reason: reasonFromError(error) })
        }
      }
      return {
        previews,
        skipped,
        ...(contentSignatures.length > 0 &&
          skipped.length === 0 && {
            contentSha256: createHash('sha256')
              .update(JSON.stringify(contentSignatures.sort()))
              .digest('hex')
          })
      }
    })
  }

  async importFromZip(
    zip: Buffer,
    options: { subPath?: string; replaceId?: string; reservedNames?: readonly string[] } = {}
  ): Promise<ImportOutcome> {
    const { roots } = discoverSkillRoots(zip)
    if (roots.length === 0) throw new Error('The bundle must contain a SKILL.md.')
    const root = this.selectRoot(roots, options.subPath)
    return this.transactions.runMutationRecovered(() =>
      this.writeRootLocked(root, options, options.reservedNames)
    )
  }

  async releaseInstallation(
    policy: SkillReleasePolicy,
    id: string,
    offeredVersion: string,
    reservedNames: readonly string[],
    localSkills?: readonly BundledSkill[]
  ): Promise<SkillReleaseInstallation> {
    assertSkillReleasePolicy(policy)
    if (!isUsableSkillName(id)) return { kind: 'conflict', reason: 'invalid-name' }
    return this.transactions.runRecovered(async () => {
      try {
        const target = await this.releaseTarget(policy, id, reservedNames, undefined, localSkills)
        if (target) {
          const { skill, receipt, digest, metadata } = target
          if (!receipt) return { kind: 'conflict', reason: 'name-taken', localSkillId: skill.id }
          if (receipt.installedContentSha256 !== digest)
            return { kind: 'conflict', reason: 'local-content-changed', localSkillId: skill.id }
          const requiresPreview = skill.source === 'personal' || Boolean(metadata)
          return {
            kind: 'installed',
            version: receipt.version,
            canUpdate: policy.isNewerVersion(offeredVersion, receipt.version),
            ...(requiresPreview
              ? {
                  localSkillId: skill.id,
                  requiresPreview: true,
                  protected: Boolean(metadata?.ownerIds.length)
                }
              : {})
          }
        }
        if (await this.releaseNameTaken(id, reservedNames))
          return { kind: 'conflict', reason: 'name-taken' }
        return { kind: 'not-installed' }
      } catch (error) {
        return {
          kind: 'conflict',
          reason:
            error instanceof SkillReleaseInstallConflict
              ? error.reason
              : 'installation-unverifiable'
        }
      }
    })
  }

  private async releaseTarget(
    policy: SkillReleasePolicy,
    id: string,
    reservedNames: readonly string[],
    readImpact?: ReleaseImpactReader,
    localSkills?: readonly BundledSkill[]
  ): Promise<ReleaseTarget | undefined> {
    if (!isUsableSkillName(id)) throw new SkillReleaseInstallConflict(undefined, 'invalid-name')
    if (reservedNames.some((name) => name.toLowerCase() === id))
      throw new SkillReleaseInstallConflict(undefined, 'name-taken')
    const matches = (localSkills ?? (await this.store.listSkillsLocked())).filter(
      (skill) => skill.name.toLowerCase() === id
    )
    if (matches.length > 1)
      throw new SkillReleaseInstallConflict(undefined, 'installation-unverifiable')
    const match = matches[0]
    if (!match) return undefined
    if (match.source !== 'personal' && match.source !== 'imported')
      throw new SkillReleaseInstallConflict()
    const skill = { ...match, source: match.source }
    const dir = this.store.skillDirectory(skill.source, skill.name)
    if (
      (await readdir(dir)).some(
        (name) =>
          isAppOwnedSkillRootFile(name) &&
          name !== '.source.json' &&
          name !== '.specialist-package.json'
      )
    )
      throw new SkillReleaseInstallConflict()

    const readMarker = async (name: string): Promise<string | undefined> => {
      const path = join(dir, name)
      try {
        const info = await lstat(path)
        if (!info.isFile() || info.nlink > 1 || info.size > 65536)
          throw new SkillReleaseInstallConflict()
        return await readFile(path, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      }
    }
    const sourceRaw = await readMarker('.source.json')
    const metadataRaw = await readMarker('.specialist-package.json')
    const metadata =
      metadataRaw === undefined ? undefined : await readSpecialistPackageSkillMetadata(dir)
    if (metadataRaw !== undefined && (!metadata || metadata.id !== skill.id))
      throw new SkillReleaseInstallConflict()
    let receipt: InstalledSkillReleaseReceipt | undefined
    if (sourceRaw !== undefined) {
      let record: Record<string, unknown>
      try {
        record = JSON.parse(sourceRaw)
      } catch {
        throw new SkillReleaseInstallConflict()
      }
      if (!record || typeof record !== 'object') throw new SkillReleaseInstallConflict()
      if (record[policy.metadataKey] !== undefined) {
        try {
          receipt = policy.parseReceipt(record[policy.metadataKey])
        } catch {
          throw new SkillReleaseInstallConflict()
        }
        if (receipt.id !== id) throw new SkillReleaseInstallConflict()
      }
    }
    const files = await Promise.all(
      (
        await inspectSkillPackage(dir, {
          validateHelper: this.store.validateHelper,
          storageRoot: this.store.runtimeStorageRoot()
        })
      ).map(async (file) => ({
        relativePath: file.relativePath,
        content: await readFile(file.absolutePath)
      }))
    )
    const digest = policy.contentDigest(files)
    const usageRevision = readImpact ? await readImpact(skill.id, metadata?.ownerIds ?? []) : ''
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          id: skill.id,
          source: skill.source,
          name: skill.name,
          digest,
          sourceRaw,
          metadataRaw,
          usageRevision
        })
      )
      .digest('hex')
    return { skill, files, digest, fingerprint, metadata, receipt, usageRevision }
  }

  async previewReleaseUpdate(
    policy: SkillReleasePolicy,
    pkg: SkillReleasePackage,
    reservedNames: readonly string[],
    readImpact?: ReleaseImpactReader
  ): Promise<SkillReleaseUpdatePreview> {
    assertSkillReleasePolicy(policy)
    return this.transactions.runRecovered(async () => {
      const target = await this.releaseTarget(policy, pkg.receipt.id, reservedNames, readImpact)
      if (!target) throw new SkillReleaseInstallConflict(undefined, 'name-taken')
      this.assertRelease(policy, pkg, target.receipt)
      const incoming = pkg.files.map((file) => ({
        ...file,
        content:
          file.relativePath.toLowerCase() === 'skill.md'
            ? canonicalImportedSkillDocument(file.content, target.skill.name)
            : file.content
      }))
      const before = new Map(target.files.map((file) => [file.relativePath, file.content]))
      const added: string[] = [],
        modified: string[] = [],
        removed: string[] = []
      const differences: SkillReleaseUpdatePreview['differences'] = []
      let budget = 128 * 1024
      const difference = (path: string, oldBytes: Buffer, newBytes: Buffer): void => {
        let patch: string | undefined
        if (
          oldBytes.length + newBytes.length <= 32768 &&
          !oldBytes.includes(0) &&
          !newBytes.includes(0)
        ) {
          const oldText = oldBytes.toString('utf8'),
            newText = newBytes.toString('utf8')
          if (Buffer.from(oldText).equals(oldBytes) && Buffer.from(newText).equals(newBytes)) {
            const result = createTwoFilesPatch(
              path,
              path,
              oldText,
              newText,
              'Installed',
              policy.diffLabel,
              { context: 3, timeout: 25, maxEditLength: 4000 }
            )
            if (result && Buffer.byteLength(result) <= budget) {
              patch = result
              budget -= Buffer.byteLength(result)
            }
          }
        }
        differences.push({ path, ...(patch === undefined ? {} : { patch }) })
      }
      for (const file of incoming) {
        const old = before.get(file.relativePath)
        if (!old) added.push(file.relativePath)
        else if (!old.equals(file.content)) modified.push(file.relativePath)
        if (!old || !old.equals(file.content))
          difference(file.relativePath, old ?? Buffer.alloc(0), file.content)
        before.delete(file.relativePath)
      }
      for (const [path, bytes] of before) {
        removed.push(path)
        difference(path, bytes, Buffer.alloc(0))
      }
      const token = randomUUID()
      for (const [key, value] of this.releasePreviews)
        if (value.expiresAt < Date.now()) this.releasePreviews.delete(key)
      while (this.releasePreviews.size >= 20)
        this.releasePreviews.delete(this.releasePreviews.keys().next().value!)
      this.releasePreviews.set(token, {
        id: pkg.receipt.id,
        release: JSON.stringify([policy.metadataKey, pkg.receipt]),
        fingerprint: target.fingerprint,
        expiresAt: Date.now() + 10 * 60_000,
        localSkillId: target.skill.id
      })
      return {
        token,
        localSkillId: target.skill.id,
        displayName: target.skill.displayName,
        source: target.skill.source,
        ...(target.receipt || target.metadata
          ? { installedVersion: target.receipt?.version ?? target.metadata?.version }
          : {}),
        localChanges: target.receipt
          ? target.receipt.installedContentSha256 === target.digest
            ? 'unchanged'
            : 'modified'
          : 'unknown',
        added: added.sort(),
        modified: modified.sort(),
        removed: removed.sort(),
        differences
      }
    })
  }

  private assertRelease(
    policy: SkillReleasePolicy,
    pkg: SkillReleasePackage,
    current?: InstalledSkillReleaseReceipt
  ): void {
    policy.parseRelease(pkg.receipt)
    if (policy.contentDigest(pkg.files) !== pkg.receipt.contentSha256)
      throw new Error('Release content changed before installation')
    assertOrdinarySkillFiles(pkg.files)
    if (
      current &&
      (current.version === pkg.receipt.version
        ? current.contentSha256 !== pkg.receipt.contentSha256 ||
          current.descriptorSha256 !== pkg.receipt.descriptorSha256
        : !policy.isNewerVersion(pkg.receipt.version, current.version))
    )
      throw new SkillReleaseInstallConflict(undefined, 'release-mismatch')
  }

  async installRelease(
    policy: SkillReleasePolicy,
    pkg: SkillReleasePackage,
    expectedVersion: string | null,
    reservedNames: readonly string[],
    updateToken?: string,
    readImpact?: ReleaseImpactReader,
    withImpactLock?: <T>(operation: () => Promise<T>) => Promise<T>
  ): Promise<ImportOutcome> {
    assertSkillReleasePolicy(policy)
    if (!isUsableSkillName(pkg.receipt.id)) {
      throw new SkillReleaseInstallConflict('Release installation conflicts with local name rules')
    }
    return this.transactions.runMutationRecovered(async () => {
      if (updateToken !== undefined) {
        const update = async (): Promise<ImportOutcome> => {
          const preview = this.releasePreviews.get(updateToken)
          if (
            !preview ||
            preview.expiresAt < Date.now() ||
            preview.id !== pkg.receipt.id ||
            preview.release !== JSON.stringify([policy.metadataKey, pkg.receipt])
          )
            throw new SkillReleaseInstallConflict(undefined, 'version-changed')
          const target = await this.releaseTarget(policy, pkg.receipt.id, reservedNames, readImpact)
          if (!target || target.skill.id !== preview.localSkillId)
            throw new SkillReleaseInstallConflict(undefined, 'version-changed')
          if (preview.completedFingerprint === target.fingerprint)
            return { id: target.skill.id, status: 'unchanged' }
          if (target.fingerprint !== preview.fingerprint)
            throw new SkillReleaseInstallConflict(undefined, 'version-changed')
          this.assertRelease(policy, pkg, target.receipt)
          const guard = async (): Promise<void> => {
            const current = await this.releaseTarget(
              policy,
              pkg.receipt.id,
              reservedNames,
              readImpact
            )
            if (current?.fingerprint !== preview.fingerprint)
              throw new SkillReleaseInstallConflict(undefined, 'version-changed')
          }
          await this.writeImported(
            target.skill.name,
            pkg.files,
            '',
            skillContentSignature(pkg.files),
            { policy, receipt: pkg.receipt },
            { source: target.skill.source, metadata: target.metadata, guard }
          )
          // Receipt promotion has committed. A subsequent read failure must not report a failed write.
          preview.completedFingerprint = await this.releaseTarget(
            policy,
            pkg.receipt.id,
            reservedNames,
            readImpact
          ).then(
            (current) => current?.fingerprint,
            () => undefined
          )
          return { id: target.skill.id, status: 'updated' }
        }
        return withImpactLock ? withImpactLock(update) : update()
      }
      const receipt = policy.parseRelease(pkg.receipt)
      const { id } = receipt
      const source = await this.transactions.readImportedSource(id)
      let existing: InstalledSkillReleaseReceipt | undefined
      try {
        if (source?.[policy.metadataKey] !== undefined)
          existing = policy.parseReceipt(source[policy.metadataKey])
      } catch {
        throw new SkillReleaseInstallConflict()
      }
      const conflict = (reason: SkillReleaseConflictReason): never => {
        throw new SkillReleaseInstallConflict(undefined, reason)
      }
      if (existing) {
        await this.store.assertOrdinaryReplacement('imported', id).catch(() => {
          throw new SkillReleaseInstallConflict(undefined, 'name-taken')
        })
        if (
          existing.id !== id ||
          (await this.installedDigest(policy, id).catch(() => '')) !==
            existing.installedContentSha256
        )
          conflict('local-content-changed')
        // Repeated delivery after a successful install is safe only for the exact same release.
        if (
          existing.version === receipt.version &&
          existing.contentSha256 === receipt.contentSha256 &&
          existing.descriptorSha256 === receipt.descriptorSha256
        )
          return { status: 'unchanged', id: `imported-${id}` }
        if (
          expectedVersion !== existing.version ||
          !policy.isNewerVersion(receipt.version, existing.version)
        )
          conflict(expectedVersion !== existing.version ? 'version-changed' : 'release-mismatch')
      } else if (expectedVersion !== null || (await this.releaseNameTaken(id, reservedNames)))
        conflict(expectedVersion !== null ? 'version-changed' : 'name-taken')
      if (policy.contentDigest(pkg.files) !== receipt.contentSha256)
        throw new Error('Release content changed before installation')
      await this.writeImported(id, pkg.files, '', skillContentSignature(pkg.files), {
        policy,
        receipt
      })
      return { status: existing ? 'updated' : 'imported', id: `imported-${id}` }
    })
  }

  private async releaseNameTaken(id: string, reservedNames: readonly string[]): Promise<boolean> {
    return (
      reservedNames.some((name) => name.toLowerCase() === id) ||
      (await this.store.directoryNameTaken('imported', id)) ||
      (await this.store.listSkillsLocked()).some((skill) => skill.name.toLowerCase() === id)
    )
  }

  private async installedDigest(policy: SkillReleasePolicy, id: string): Promise<string> {
    const files = await inspectSkillPackage(this.store.skillDirectory('imported', id), {
      validateHelper: this.store.validateHelper,
      storageRoot: this.store.runtimeStorageRoot()
    })
    return policy.contentDigest(
      await Promise.all(
        files.map(async (file) => ({
          relativePath: file.relativePath,
          content: await readFile(file.absolutePath)
        }))
      )
    )
  }

  async importFromZipBatch(
    zip: Buffer,
    items: SkillBundleImportItem[],
    reservedNames: readonly string[] = []
  ): Promise<{ subPath: string; outcome?: ImportOutcome; error?: string }[]> {
    const { roots } = discoverSkillRoots(zip)
    const bySubPath = new Map(roots.map((root) => [root.subPath, root]))

    return this.transactions.runMutationRecovered(async () => {
      const results: { subPath: string; outcome?: ImportOutcome; error?: string }[] = []
      for (const item of items) {
        const root = bySubPath.get(item.subPath)
        if (!root) {
          results.push({
            subPath: item.subPath,
            error: `The bundle has no skill at "${item.subPath}".`
          })
          continue
        }
        try {
          results.push({
            subPath: item.subPath,
            outcome: await this.writeRootLocked(root, item, reservedNames)
          })
        } catch (error) {
          results.push({ subPath: item.subPath, error: reasonFromError(error) })
        }
      }
      return results
    })
  }

  async scanRepo(
    repoInput: string,
    fetchImpl?: FetchLike,
    options: GitHubFetchOptions = {}
  ): Promise<(ScannedSkill & { alreadyImported: boolean; installedId?: string })[]> {
    const repo = parseGitHubRepo(repoInput)
    if (!repo) throw new Error('Not a recognizable GitHub repo (owner/repo or a github.com URL).')

    const fetcher = fetchImpl ?? (globalThis.fetch as unknown as FetchLike | undefined)
    if (!fetcher) throw new Error('No fetch implementation available.')

    const [found, index] = await Promise.all([
      scanRepoForSkills(repo, fetcher, options),
      this.transactions.runRecovered(() => this.importedIndex())
    ])
    return found.map((skill) => {
      const matches = index.filter((entry) => entry.sourceKey === githubSourceKey(skill.url))
      const installed = matches.length === 1 ? matches[0] : undefined
      return {
        ...skill,
        alreadyImported:
          installed !== undefined &&
          parseGitHubSkillUrl(installed.url)?.ref === parseGitHubSkillUrl(skill.url)?.ref,
        ...(installed ? { installedId: `imported-${installed.directoryName}` } : {})
      }
    })
  }

  private async findImportedDirectoryNameByUrl(url: string): Promise<string | undefined> {
    const matches = (await this.importedIndex()).filter(
      (entry) => entry.sourceKey === githubSourceKey(url)
    )
    if (matches.length > 1) {
      throw new Error(
        'Multiple installed Skills match this GitHub source. Resolve the duplicate imports before updating.'
      )
    }
    return matches[0]?.directoryName
  }

  private async replaceableImportedId(name: string): Promise<string | undefined> {
    const target = normalizeImportedSkillName(name)
    const matches = (await this.store.listSkillsLocked()).filter(
      (skill) => skill.source === 'imported' && skill.name.trim().toLowerCase() === target
    )
    return matches.length === 1 ? matches[0].id : undefined
  }

  private selectRoot(roots: SkillRoot[], subPath?: string): SkillRoot {
    if (subPath !== undefined) {
      const match = roots.find((root) => root.subPath === subPath)
      if (!match) throw new Error(`The bundle has no skill at "${subPath}".`)
      return match
    }
    if (roots.length > 1) {
      throw new Error('The bundle contains multiple skills; specify which one to import.')
    }
    return roots[0]
  }

  private async writeRootLocked(
    root: SkillRoot,
    { replaceId, preserveExisting }: Pick<SkillBundleImportItem, 'replaceId' | 'preserveExisting'>,
    reservedNames: readonly string[] = []
  ): Promise<ImportOutcome> {
    const files = root.files
    assertOrdinarySkillFiles(files)
    const skillMd = files.find((file) => file.relativePath.toLowerCase() === 'skill.md')!
    const signature = skillContentSignature(files)

    if (replaceId !== undefined) {
      if (preserveExisting) throw new Error(SKILL_NAME_CONFLICT_MESSAGE)
      const parsed = parseUserSkillId(replaceId)
      if (
        !parsed ||
        parsed.source !== 'imported' ||
        !(await this.store.directoryNameTaken('imported', parsed.directoryName))
      ) {
        throw new Error(`Not an imported skill to replace: ${replaceId}`)
      }
      await this.writeImported(parsed.directoryName, files, '', signature)
      return { status: 'updated', id: `imported-${parsed.directoryName}` }
    }

    const existingDirectoryName = await this.findImportedDirectoryNameBySignature(signature)
    if (existingDirectoryName) {
      if (await this.installedMatches(existingDirectoryName, files)) {
        return { status: 'unchanged', id: `imported-${existingDirectoryName}` }
      }
      // A matching source receipt can outlive local edits. Automatic imports may acknowledge
      // exact bytes, but only the ordinary upload flow may repair such an installation.
      if (preserveExisting) throw new Error(SKILL_NAME_CONFLICT_MESSAGE)
      const existing = await this.transactions.readImportedSource(existingDirectoryName)
      await this.writeImported(existingDirectoryName, files, existing?.url ?? '', signature)
      return { status: 'updated', id: `imported-${existingDirectoryName}` }
    }

    const name = parseSkillDocument(skillMd.content.toString('utf8')).name?.trim()
    const baseName = normalizeImportedSkillName(name ?? 'skill') || 'skill'
    const assignedName = await this.store.uniqueImportedName(baseName, reservedNames)
    if (preserveExisting && assignedName !== baseName) throw new Error(SKILL_NAME_CONFLICT_MESSAGE)
    await this.writeImported(assignedName, files, '', signature)
    return { status: 'imported', id: `imported-${assignedName}` }
  }

  private async findImportedDirectoryNameBySignature(
    signature: string
  ): Promise<string | undefined> {
    for (const directoryName of await this.store.listDirectoryNames('imported')) {
      const source = await this.transactions.readImportedSource(directoryName)
      if (source?.signature === signature) return directoryName
    }
    return undefined
  }

  private async importedIndex(): Promise<
    Array<{ directoryName: string; url: string; sourceKey: string }>
  > {
    const entries: Array<{ directoryName: string; url: string; sourceKey: string }> = []
    for (const directoryName of await this.store.listDirectoryNames('imported')) {
      const source = await this.transactions.readImportedSource(directoryName)
      const sourceKey = source?.url ? githubSourceKey(source.url) : undefined
      if (source?.url && sourceKey) entries.push({ directoryName, url: source.url, sourceKey })
    }
    return entries
  }

  // Compare the actual normalized installation, not its historical source receipt. Inspection
  // bounds reads and rejects symlinks/unsupported entries; a broken copy is repairable by reimport.
  private async installedMatches(
    directoryName: string,
    files: readonly FetchedSkillFile[]
  ): Promise<boolean> {
    try {
      const installed = await inspectSkillPackage(
        this.store.skillDirectory('imported', directoryName),
        { validateHelper: this.store.validateHelper, storageRoot: this.store.runtimeStorageRoot() }
      )
      if (installed.length !== files.length) return false
      const byPath = new Map(installed.map((file) => [file.relativePath, file]))
      for (const file of files) {
        const target = byPath.get(file.relativePath)
        if (!target) return false
        const expected =
          file.relativePath.toLowerCase() === 'skill.md'
            ? canonicalImportedSkillDocument(file.content, directoryName)
            : file.content
        if (
          target.size !== expected.length ||
          !(await readFile(target.absolutePath)).equals(expected)
        )
          return false
      }
      return true
    } catch {
      return false
    }
  }

  private async replacementPreview(
    directoryName: string,
    files: readonly FetchedSkillFile[]
  ): Promise<SkillReplacementPreview> {
    const source = await this.transactions.readImportedSource(directoryName)
    const location = source?.url ? parseGitHubSkillUrl(source.url) : undefined
    const preview: SkillReplacementPreview = {
      targetId: `imported-${directoryName}`,
      ...(location
        ? {
            sourceLabel: `github.com/${location.owner}/${location.repo}${location.ref ? `@${location.ref}` : ''}/${location.path}`
          }
        : {}),
      added: [],
      modified: [],
      removed: []
    }
    try {
      const installed = await inspectSkillPackage(
        this.store.skillDirectory('imported', directoryName),
        { validateHelper: this.store.validateHelper, storageRoot: this.store.runtimeStorageRoot() }
      )
      const byPath = new Map(installed.map((file) => [file.relativePath, file]))
      for (const file of files) {
        const target = byPath.get(file.relativePath)
        if (!target) preview.added.push(file.relativePath)
        else {
          const expected =
            file.relativePath.toLowerCase() === 'skill.md'
              ? canonicalImportedSkillDocument(file.content, directoryName)
              : file.content
          if (
            target.size !== expected.length ||
            !(await readFile(target.absolutePath)).equals(expected)
          ) {
            preview.modified.push(file.relativePath)
          }
          byPath.delete(file.relativePath)
        }
      }
      preview.removed = [...byPath.keys()]
      preview.added.sort()
      preview.modified.sort()
      preview.removed.sort()
      return preview
    } catch {
      return { ...preview, added: [], modified: [], removed: [], comparisonUnavailable: true }
    }
  }

  private async writeImported(
    directoryName: string,
    files: FetchedSkillFile[],
    url: string,
    signature: string,
    release?: {
      policy: SkillReleasePolicy
      receipt: import('./skill-release').SkillReleaseReceipt
    },
    replacement?: {
      source: 'personal' | 'imported'
      metadata?: ReleaseTarget['metadata']
      guard: () => Promise<void>
    }
  ): Promise<void> {
    assertOrdinarySkillFiles(files)
    const source = replacement?.source ?? 'imported'
    if (!replacement) await this.store.assertOrdinaryReplacement(source, directoryName)
    const dir = this.store.skillDirectory(source, directoryName)
    const root = resolve(dir)
    const seen = new Set<string>()
    for (const file of files) {
      const target = resolve(dir, file.relativePath)
      if (target === root || !target.startsWith(root + sep)) {
        throw new Error(`Refusing to write skill file outside its directory: ${file.relativePath}`)
      }
      if (isAppOwnedSkillRootFile(file.relativePath)) {
        throw new Error(`Skill import may not include the reserved file ${file.relativePath}.`)
      }
      if (seen.has(target)) {
        throw new Error(`Duplicate file path in skill import: ${file.relativePath}`)
      }
      seen.add(target)
    }
    for (const target of seen) {
      for (let parent = dirname(target); parent !== root; parent = dirname(parent)) {
        if (seen.has(parent)) {
          throw new Error('Conflicting file and directory at the same path in skill import.')
        }
      }
    }

    const staged = await this.transactions.stage(source, directoryName, async (staging) => {
      for (const file of files) {
        const target = join(staging, file.relativePath)
        await mkdir(dirname(target), { recursive: true })
        try {
          await writeFile(
            target,
            file.relativePath.toLowerCase() === 'skill.md'
              ? canonicalImportedSkillDocument(file.content, directoryName)
              : file.content,
            { flag: 'wx' }
          )
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new Error(
              `Conflicting file paths in skill import (collision at ${file.relativePath}).`
            )
          }
          throw error
        }
      }
      const installedContentSha256 =
        release &&
        release.policy.contentDigest(
          files.map((file) => ({
            ...file,
            content:
              file.relativePath.toLowerCase() === 'skill.md'
                ? canonicalImportedSkillDocument(file.content, directoryName)
                : file.content
          }))
        )
      if (replacement?.metadata) {
        await writeFile(
          join(staging, '.specialist-package.json'),
          JSON.stringify({
            ...replacement.metadata,
            version: release!.receipt.version,
            contentHash: await specialistSkillContentHash(staging)
          }),
          { flag: 'wx' }
        )
      }
      await this.transactions.writeSourceManifest(staging, {
        url,
        signature,
        ...(release
          ? {
              [release.policy.metadataKey]: {
                ...release.receipt,
                installedContentSha256: installedContentSha256!
              }
            }
          : {})
      })
    })
    try {
      await replacement?.guard()
      await this.transactions.promote(staged)
    } catch (error) {
      await this.transactions.discard(staged)
      throw error
    }
  }
}
