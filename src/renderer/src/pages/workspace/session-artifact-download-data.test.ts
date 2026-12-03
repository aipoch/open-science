import { describe, expect, it, vi } from 'vitest'

import type { ProjectFileItem } from '../../../../shared/project-files'
import { listAllSessionArtifacts } from './session-artifact-download-data'

const artifact = (id: string): ProjectFileItem => ({
  id,
  source: 'artifact',
  sourceFileId: id,
  sourceVersionId: id,
  projectId: 'project-1',
  sessionId: 'session-1',
  name: `${id}.csv`,
  path: `artifact://${id}`,
  size: 1024,
  sortAtMs: 1
})

describe('Session Artifact download data', () => {
  it('reads every session export member from one snapshot', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => artifact(`artifact-${index}`))
    const finalArtifact = artifact('artifact-100')
    const readExportFiles = vi.fn().mockResolvedValue([...firstPage, finalArtifact])
    const getOverview = vi.fn().mockResolvedValue({
      totalCount: 101,
      uploadCount: 0,
      artifactCount: 101,
      artifactGroupCount: 1,
      isIndexComplete: true
    })
    const repairIndex = vi.fn()

    await expect(
      listAllSessionArtifacts({
        getOverview,
        readExportFiles,
        repairIndex,
        projectId: 'project-1',
        sessionId: 'session-1'
      })
    ).resolves.toEqual([...firstPage, finalArtifact])
    expect(repairIndex).not.toHaveBeenCalled()
    expect(readExportFiles).toHaveBeenCalledExactlyOnceWith({
      projectId: 'project-1',
      sessionId: 'session-1'
    })
  })

  it('rechecks the Session scope after repairing the index', async () => {
    const getOverview = vi
      .fn()
      .mockResolvedValueOnce({
        totalCount: 0,
        uploadCount: 0,
        artifactCount: 0,
        artifactGroupCount: 0,
        isIndexComplete: false
      })
      .mockResolvedValueOnce({
        totalCount: 1,
        uploadCount: 0,
        artifactCount: 1,
        artifactGroupCount: 1,
        isIndexComplete: true
      })
    const repairIndex = vi.fn().mockResolvedValue(undefined)
    const readExportFiles = vi.fn().mockResolvedValue([artifact('artifact-1')])

    await expect(
      listAllSessionArtifacts({
        getOverview,
        readExportFiles,
        repairIndex,
        projectId: 'project-1',
        sessionId: 'session-1'
      })
    ).resolves.toEqual([artifact('artifact-1')])
    expect(repairIndex).toHaveBeenCalledWith({ projectId: 'project-1' })
    expect(getOverview.mock.calls).toEqual([
      [{ projectId: 'project-1', sessionId: 'session-1' }],
      [{ projectId: 'project-1', sessionId: 'session-1' }]
    ])
    expect(readExportFiles).toHaveBeenCalledTimes(1)
  })

  it.each([
    { complete: true, outcome: 'loads the recovered Session' },
    { complete: false, outcome: 'keeps the repair error for an incomplete Session' }
  ])('$outcome when the global repair fails', async ({ complete }) => {
    const scope = { projectId: 'project-1', sessionId: 'session-1' }
    const items = [artifact('artifact-1')]
    const readExportFiles = vi.fn().mockResolvedValue(items)
    const repairError = new Error('Session file sync failed')
    const repairIndex = vi.fn().mockRejectedValue(repairError)
    const getOverview = vi
      .fn()
      .mockResolvedValueOnce({ isIndexComplete: false })
      .mockResolvedValueOnce({ isIndexComplete: complete })

    const result = listAllSessionArtifacts({ ...scope, getOverview, repairIndex, readExportFiles })

    if (complete) {
      await expect(result).resolves.toEqual(items)
      expect(readExportFiles).toHaveBeenCalledExactlyOnceWith(scope)
    } else {
      await expect(result).rejects.toBe(repairError)
      expect(readExportFiles).not.toHaveBeenCalled()
    }
    expect(getOverview.mock.calls).toEqual([[scope], [scope]])
  })
})
