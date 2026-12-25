import {
  PACKAGE_ATTACHMENT_DROP_DEPTH_LIMIT,
  PACKAGE_ATTACHMENT_DROP_VISIT_LIMIT,
  type PackageAttachmentDropResult
} from '../../../shared/package-attachment'

type DropInput = { roots: File[]; entries: (FileSystemEntry | null)[] }
export type PackageAttachmentFileInput = {
  file: File
  folders?: readonly string[]
  rootIndex?: number
}
export type PackageAttachmentFileSelection = {
  items: PackageAttachmentFileInput[]
  skipped: number
  limitReached?: true
}

const skipEntry = (name: string): boolean =>
  name.startsWith('.') || name.toLowerCase() === 'thumbs.db'

export function packageFolderPath(file: File): string[] | undefined {
  const path = file.webkitRelativePath.split('/')
  return path.slice(1).some(skipEntry) ? undefined : path
}

export function readPackageAttachmentFolderSelection(
  files: File[]
): PackageAttachmentFileSelection {
  if (files.length > PACKAGE_ATTACHMENT_DROP_VISIT_LIMIT)
    return { items: [], skipped: 0, limitReached: true }
  const items = files.flatMap((file) => {
    const path = packageFolderPath(file)
    return path ? [{ file, folders: path.slice(0, -1) }] : []
  })
  return { items, skipped: files.length - items.length }
}

export function capturePackageAttachmentDrop(transfer: DataTransfer): DropInput {
  return {
    roots: Array.from(transfer.files),
    entries: Array.from(transfer.items)
      .filter((item) => item.kind === 'file')
      .map((item) => item.webkitGetAsEntry?.() ?? null)
  }
}

function indexAllowedDrop(
  result: PackageAttachmentDropResult
): Map<number, { files: Set<string>; directories: Set<string> }> {
  const roots = new Map<number, { files: Set<string>; directories: Set<string> }>()
  for (const { root, relative } of result.files) {
    const index = roots.get(root) ?? { files: new Set<string>(), directories: new Set<string>() }
    roots.set(root, index)
    index.files.add(relative)
    let slash = relative.lastIndexOf('/')
    while (slash > 0) {
      index.directories.add(relative.slice(0, slash))
      slash = relative.lastIndexOf('/', slash - 1)
    }
    if (relative) index.directories.add('')
  }
  return roots
}

export async function readPackageAttachmentDrop(
  { roots, entries }: DropInput,
  signal: AbortSignal
): Promise<PackageAttachmentFileSelection> {
  const limited: PackageAttachmentFileSelection = { items: [], skipped: 0, limitReached: true }
  if (Math.max(roots.length, entries.length) > PACKAGE_ATTACHMENT_DROP_VISIT_LIMIT) return limited
  const api = window.api.packageAttachments
  const id = crypto.randomUUID()
  const cancel = (): void => {
    void api?.cancelDroppedPaths?.(id).catch(() => undefined)
  }
  signal.throwIfAborted()
  signal.addEventListener('abort', cancel, { once: true })
  let allowed: PackageAttachmentDropResult | undefined
  try {
    allowed = await api?.expandDroppedPaths?.(roots, id)
  } finally {
    signal.removeEventListener('abort', cancel)
  }
  signal.throwIfAborted()
  if (allowed?.limitReached) return limited
  const allowedRoots = allowed && indexAllowedDrop(allowed)
  const items: PackageAttachmentFileSelection['items'] = []
  let skipped = 0
  let remaining = PACKAGE_ATTACHMENT_DROP_VISIT_LIMIT
  const visit = async (
    entry: FileSystemEntry,
    root: number,
    relative: string,
    depth: number,
    folders: readonly string[] = []
  ): Promise<boolean> => {
    signal.throwIfAborted()
    if (--remaining < 0 || depth > PACKAGE_ATTACHMENT_DROP_DEPTH_LIMIT) return false
    const index = allowedRoots?.get(root)
    if (folders.length && skipEntry(entry.name)) {
      skipped++
    } else if (entry.isFile) {
      if (!allowedRoots || index?.files.has(relative))
        items.push({
          file: await new Promise<File>((ok, fail) =>
            (entry as FileSystemFileEntry).file(ok, fail)
          ),
          ...(folders.length ? { folders, rootIndex: root } : {})
        })
    } else if (entry.isDirectory) {
      if (!allowedRoots || index?.directories.has(relative)) {
        const reader = (entry as FileSystemDirectoryEntry).createReader()
        for (;;) {
          const children = await new Promise<FileSystemEntry[]>((ok, fail) =>
            reader.readEntries(ok, fail)
          )
          signal.throwIfAborted()
          if (!children.length) break
          for (const child of children)
            if (
              !(await visit(
                child,
                root,
                relative ? `${relative}/${child.name}` : child.name,
                depth + 1,
                [...folders, entry.name]
              ))
            )
              return false
        }
      }
    } else {
      skipped++
    }
    return true
  }
  for (let root = 0; root < Math.max(roots.length, entries.length); root++) {
    const entry = entries[root]
    if (entry) {
      if (!(await visit(entry, root, '', 0))) return limited
    } else if (roots[root] && (!allowedRoots || allowedRoots.get(root)?.files.has(''))) {
      items.push({ file: roots[root] })
    }
  }
  return { items, skipped: allowed?.skipped ?? skipped }
}
