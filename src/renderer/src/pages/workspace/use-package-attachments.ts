import { useCallback, useEffect, useState } from 'react'
import type { PackageAttachmentGroup } from '../../../../shared/package-attachment'

export function usePackageAttachments(projectId?: string): {
  groups: PackageAttachmentGroup[]
  error?: string
  refresh: () => void
} {
  const [result, setResult] = useState<{
    projectId?: string
    groups: PackageAttachmentGroup[]
    error?: string
  }>({ groups: [] })
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision((r) => r + 1), [])
  useEffect(() => {
    if (!projectId || !window.api?.packageAttachments) return
    let live = true
    void window.api.packageAttachments.list({ projectId }).then(
      (groups) => {
        if (live) setResult({ projectId, groups })
      },
      (error) => {
        if (live) setResult({ projectId, groups: [], error: String(error) })
      }
    )
    return () => {
      live = false
    }
  }, [projectId, revision])
  useEffect(() => {
    window.addEventListener('focus', refresh)
    const unsubscribe = window.api?.projectFiles?.onChanged?.(refresh)
    return () => {
      window.removeEventListener('focus', refresh)
      unsubscribe?.()
    }
  }, [refresh])
  return {
    groups: result.projectId === projectId ? result.groups : [],
    error: result.projectId === projectId ? result.error : undefined,
    refresh
  }
}
