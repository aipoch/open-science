import { lstat, opendir } from 'node:fs/promises'
import { basename, join, isAbsolute } from 'node:path'
import { z } from 'zod'
import {
  PACKAGE_ATTACHMENT_DROP_DEPTH_LIMIT,
  PACKAGE_ATTACHMENT_DROP_VISIT_LIMIT,
  type PackageAttachmentDropResult
} from '../../shared/package-attachment'
import type { ApplicationCallerLease } from '../application-command-router'

// Native paths originate in the preload File adapter. Never return a host path to the renderer.
export async function expandPackageAttachmentDrop(
  input: unknown,
  signal: AbortSignal
): Promise<PackageAttachmentDropResult> {
  if (Array.isArray(input) && input.length > PACKAGE_ATTACHMENT_DROP_VISIT_LIMIT)
    return { files: [], skipped: 0, limitReached: true }
  const roots = z.array(z.string().min(1).refine(isAbsolute)).parse(input)
  const files: PackageAttachmentDropResult['files'] = []
  let skipped = 0
  let remaining = PACKAGE_ATTACHMENT_DROP_VISIT_LIMIT
  const visit = async (
    root: number,
    path: string,
    relative: string,
    depth: number
  ): Promise<boolean> => {
    signal.throwIfAborted()
    if (--remaining < 0 || depth > PACKAGE_ATTACHMENT_DROP_DEPTH_LIMIT) return false
    const name = basename(path)
    if (relative && (name.startsWith('.') || name.toLowerCase() === 'thumbs.db')) {
      skipped++
      return true
    }
    const info = await lstat(path)
    signal.throwIfAborted()
    if (info.isFile()) {
      files.push({ root, relative })
      return true
    }
    if (!info.isDirectory()) {
      skipped++
      return true
    }
    for await (const { name: child } of await opendir(path))
      if (
        !(await visit(
          root,
          join(path, child),
          relative ? `${relative}/${child}` : child,
          depth + 1
        ))
      )
        return false
    signal.throwIfAborted()
    return true
  }
  for (const [i, path] of roots.entries())
    if (!(await visit(i, path, '', 0))) return { files: [], skipped, limitReached: true }
  return { files, skipped }
}

export function createPackageAttachmentDropControl(): {
  expand: (
    lease: ApplicationCallerLease,
    roots: string[],
    id: string
  ) => Promise<PackageAttachmentDropResult>
  cancel: (lease: ApplicationCallerLease, id: string) => void
  close: () => void
} {
  const active = new Map<string, { id: string; abort: AbortController }>()
  const keyFor = (lease: ApplicationCallerLease): string =>
    `${lease.leaseId}\u0000${lease.generation}`
  return {
    async expand(lease, roots, rawId) {
      const id = z.uuid().parse(rawId)
      const abort = new AbortController()
      const key = keyFor(lease)
      active.get(key)?.abort.abort()
      active.set(key, { id, abort })
      try {
        return await expandPackageAttachmentDrop(
          roots,
          AbortSignal.any([lease.signal, abort.signal])
        )
      } finally {
        if (active.get(key)?.abort === abort) active.delete(key)
      }
    },
    cancel(lease, id) {
      const drop = active.get(keyFor(lease))
      if (drop?.id === id) drop.abort.abort()
    },
    close() {
      for (const drop of active.values()) drop.abort.abort()
      active.clear()
    }
  }
}
