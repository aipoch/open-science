import { it, expect } from 'vitest'
import { createProvenanceTestFixture } from '../artifacts/provenance-test-fixtures'
import { readSessionFileVersions } from './session-file-versions'
it('resolves the branch-pinned scene versions within their visible file lineages', async () => {
  const f = await createProvenanceTestFixture()
  try {
    const origin = { projectId: 'film-project', sessionId: 'film-session' }
    const session = { projectId: origin.projectId, id: origin.sessionId }
    const name = 'scene.html'
    await f.client.fileOriginSession.create({ data: origin })
    await f.client.artifactLineage.create({
      data: { ...origin, id: 'artifact', filename: name, normalizedFilename: name }
    })
    await f.client.uploadFile.create({
      data: { ...origin, id: 'upload', filename: name, originalFilename: name }
    })
    for (const versionNumber of [1, 2]) {
      const fields = {
        versionNumber,
        filename: name,
        checksum: String(versionNumber),
        sizeBytes: 10n
      }
      await f.client.artifactVersion.create({
        data: {
          ...fields,
          id: 'a' + versionNumber,
          artifactId: 'artifact',
          state: 'finalized',
          originKind: 'legacy',
          contentStorageKey: 'artifacts/' + versionNumber
        }
      })
      await f.client.uploadVersion.create({
        data: {
          ...fields,
          id: 'u' + versionNumber,
          uploadFileId: 'upload',
          originalFilename: name,
          state: 'ready',
          contentStorageKey: 'uploads/' + versionNumber
        }
      })
    }
    await f.client.artifactLineage.update({
      where: { id: 'artifact' },
      data: { currentVersionId: 'a2' }
    })
    await f.client.uploadFile.update({ where: { id: 'upload' }, data: { currentVersionId: 'u2' } })
    for (const n of [1, 2]) {
      const files = await readSessionFileVersions(f.client, session, [
        { source: 'artifact', id: 'artifact', versionId: 'a' + n },
        { source: 'upload', id: 'upload', versionId: 'u' + n }
      ])
      expect(files.map((f) => f.storageKey)).toEqual(['artifacts/' + n, 'uploads/' + n])
    }
  } finally {
    await f.dispose()
  }
})
