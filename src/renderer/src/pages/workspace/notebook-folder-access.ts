import type { NotebookRunRecord } from '../../../../shared/notebook'
import { extractNotebookFolderAccessPath } from '../../../../shared/sandbox-folder-approval'

// A diagnostic is a navigation suggestion, never proof of a sandbox denial or authority to grant.
// Prefer the runtime annotation, but recover a quoted absolute path from a raw permission error
// when a platform launcher could not attach the structured annotation.
export const notebookFolderAccessPath = (
  run: NotebookRunRecord,
  platform: string
): string | undefined => {
  if (
    run.status !== 'failed' &&
    !(run.status === 'completed' && typeof run.exitCode === 'number' && run.exitCode !== 0)
  )
    return undefined
  if (run.shellRuntime?.kind === 'wsl2-bash') return undefined
  const diagnostics = [
    run.text.stderr,
    run.text.traceback,
    ...run.outputs.flatMap((output) =>
      output.type === 'stream' && output.name === 'stderr'
        ? [output.text]
        : output.type === 'error'
          ? [output.message ?? '', output.traceback ?? '']
          : []
    )
  ]
  return extractNotebookFolderAccessPath(diagnostics, platform)
}
