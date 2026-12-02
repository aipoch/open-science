import { lstat, readdir } from 'node:fs/promises'
import { basename, join, isAbsolute } from 'node:path'
import { z } from 'zod'
import type { PackageAttachmentDropResult } from '../../shared/package-attachment'

// Native paths originate in the preload File adapter. Never return a host path to the renderer.
export async function expandPackageAttachmentDrop(
  input: unknown
): Promise<PackageAttachmentDropResult> {
  const roots = z.array(z.string().min(1).refine(isAbsolute)).parse(input)
  const files: PackageAttachmentDropResult['files'] = []
  let skipped = 0
  const visit = async (root: number, path: string, relative: string): Promise<void> => {
    const name = basename(path)
    if (relative && (name.startsWith('.') || name.toLowerCase() === 'thumbs.db')) {
      skipped++
      return
    }
    const info = await lstat(path)
    if (info.isFile()) {
      files.push({ root, relative })
      return
    }
    if (!info.isDirectory()) {
      skipped++
      return
    }
    for (const child of await readdir(path))
      await visit(root, join(path, child), relative ? `${relative}/${child}` : child)
  }
  for (const [i, path] of roots.entries()) await visit(i, path, '')
  return { files, skipped }
}
