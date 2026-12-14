import { sessionPackageCommandContracts, sessionPackageManifestSchema } from './session-package'
import { expect, it } from 'vitest'
import { packageOperationRequestSchema, sessionPackageImportRequestSchema } from './session-package'

it('admits description page requests only for Markdown', () => {
  const request = { action: 'read-attachment-note-page', operationId: 'op', offset: 64 * 1024 }
  expect(packageOperationRequestSchema.safeParse(request).success).toBe(true)
  expect(
    packageOperationRequestSchema.safeParse({ ...request, introductionFormat: 'md' }).success
  ).toBe(true)
  expect(
    packageOperationRequestSchema.safeParse({ ...request, introductionFormat: 'html', offset: 0 })
      .success
  ).toBe(false)
})

it('accepts one bounded destination and keeps project-name drafts ephemeral', () => {
  expect(sessionPackageImportRequestSchema.parse({ projectName: '  Research  ' })).toEqual({
    projectName: 'Research'
  })
  expect(
    sessionPackageImportRequestSchema.safeParse({ projectId: 'existing', projectName: 'New' })
      .success
  ).toBe(false)
  expect(sessionPackageImportRequestSchema.safeParse({ projectName: ' ' }).success).toBe(false)
  expect(
    sessionPackageImportRequestSchema.safeParse({ projectName: 'a'.repeat(201) }).success
  ).toBe(false)
  for (const target of [{ projectId: 'existing' }, { projectName: 'New research' }]) {
    expect(
      packageOperationRequestSchema.parse({ action: 'select-project', operationId: 'op', target })
    ).toMatchObject({ target })
  }
  expect(
    packageOperationRequestSchema.safeParse({
      action: 'select-project',
      operationId: 'op',
      target: {}
    }).success
  ).toBe(false)
})

it('transports Literature selection through the package operation contract', () => {
  const snapshot = {
    id: 'operation',
    kind: 'export',
    state: 'awaiting-selection',
    progress: { phase: 'selecting' },
    files: [
      {
        storageKey: 'uploads/p/s/a/versions/v/content',
        filename: 'paper.pdf',
        sizeBytes: 42,
        groupId: 'a',
        source: 'literature',
        versionNumber: 1,
        dependentFiles: []
      }
    ]
  }
  expect(sessionPackageCommandContracts.operation.result.parse(snapshot)).toEqual(snapshot)
})

it('transports optional completed-film selection metadata and rejects invalid totals', () => {
  const snapshot = {
    id: 'operation',
    kind: 'export',
    state: 'awaiting-selection',
    progress: { phase: 'selecting' },
    summary: { metadataBytes: 0, retainedFiles: [] }
  }
  for (const researchFilms of [undefined, { count: 2, sizeBytes: 4096 }]) {
    const value = { ...snapshot, summary: { ...snapshot.summary, researchFilms } }
    expect(sessionPackageCommandContracts.operation.result.parse(value)).toEqual(value)
  }
  for (const researchFilms of [
    { count: 0, sizeBytes: 4096 },
    { count: 1001, sizeBytes: 4096 },
    { count: 1, sizeBytes: -1 },
    { count: 1, sizeBytes: 4096, sourcePath: '/private/file' }
  ]) {
    expect(() =>
      sessionPackageCommandContracts.operation.result.parse({
        ...snapshot,
        summary: { ...snapshot.summary, researchFilms }
      })
    ).toThrow()
  }
})

it('requires a bounded operation identity for an explicit sensitive-content export', () => {
  expect(
    packageOperationRequestSchema.parse({
      action: 'export-with-sensitive-content',
      operationId: 'failed-export'
    })
  ).toEqual({ action: 'export-with-sensitive-content', operationId: 'failed-export' })
  for (const request of [
    { action: 'export-with-sensitive-content' },
    { action: 'export-with-sensitive-content', operationId: '../source' },
    {
      action: 'export-with-sensitive-content',
      operationId: 'failed-export',
      allowSensitiveContent: true
    }
  ])
    expect(packageOperationRequestSchema.safeParse(request).success).toBe(false)
})

it('preserves verified selection digests through the transport and accepts old snapshots', () => {
  const file = { storageKey: 'evidence/p/blob', filename: 'blob', sizeBytes: 42 }
  for (const checksum of [undefined, 'a'.repeat(64)]) {
    const snapshot = {
      id: 'operation',
      kind: 'export',
      state: 'awaiting-selection',
      progress: { phase: 'selecting' },
      files: [
        { ...file, checksum, groupId: 'a', source: 'upload', versionNumber: 1, dependentFiles: [] }
      ],
      summary: { metadataBytes: 0, retainedFiles: [{ ...file, checksum }] }
    }
    expect(sessionPackageCommandContracts.operation.result.parse(snapshot)).toEqual(snapshot)
  }
  expect(() =>
    sessionPackageCommandContracts.operation.result.parse({
      id: 'operation',
      kind: 'export',
      state: 'awaiting-selection',
      progress: { phase: 'selecting' },
      summary: { metadataBytes: 0, retainedFiles: [{ ...file, checksum: 'invalid' }] }
    })
  ).toThrow()
})

it('weights import stages using completed work and reserves 100 percent for success', async () => {
  const { packageImportPercent, PACKAGE_IMPORT_STAGES } = await import('./session-package')
  expect(packageImportPercent({ phase: 'copying' })).toBeUndefined()
  expect(
    packageImportPercent({
      phase: 'validating',
      importStage: 'read-archive',
      completedBytes: 50,
      totalBytes: 100
    })
  ).toBe(4)
  expect(
    packageImportPercent({
      phase: 'validating',
      importStage: 'verify-archive',
      completedFiles: 1,
      totalFiles: 2
    })
  ).toBe(10)
  expect(
    packageImportPercent({
      phase: 'validating',
      importStage: 'prepare-preview',
      totalBytes: 0,
      completedBytes: 0
    })
  ).toBe(12)
  expect(
    packageImportPercent({ phase: 'importing', importStage: 'publish', stageProgress: 1 })
  ).toBe(99)
  for (const importStage of Object.keys(
    PACKAGE_IMPORT_STAGES
  ) as (keyof typeof PACKAGE_IMPORT_STAGES)[]) {
    const progress = {
      phase: 'validating' as const,
      importStage,
      stageProgress: 0.5,
      overallPercent: 50
    }
    const snapshot = { id: 'progress', kind: 'import', state: 'running', progress }
    expect(sessionPackageCommandContracts.operation.result.parse(snapshot)?.progress).toEqual(
      progress
    )
  }
  expect(() =>
    sessionPackageCommandContracts.operation.result.parse({
      id: 'progress',
      kind: 'import',
      state: 'running',
      progress: { phase: 'validating', overallPercent: 101 }
    })
  ).toThrow()
})

it('accepts faster transfer budgets while retaining existing numeric requests', () => {
  const request = (bytesPerSecond: number | null): Record<string, unknown> => ({
    action: 'set-speed',
    operationId: 'operation',
    bytesPerSecond
  })
  for (const rate of [null, 4 * 1024 ** 2, 64 * 1024 ** 2, 512 * 1024 ** 2, 1024 ** 3]) {
    expect(packageOperationRequestSchema.parse(request(rate))).toEqual(request(rate))
  }
  for (const rate of [0, -1, NaN, Infinity, 1024 ** 3 + 1]) {
    expect(packageOperationRequestSchema.safeParse(request(rate)).success).toBe(false)
  }
})

it('allows every supported package feature in one manifest', () => {
  const features = sessionPackageManifestSchema.shape.requiredFeatures.unwrap()
  expect(features.parse(features.element.options)).toEqual(features.element.options)
})

it('validates org-case upload metadata and result snapshots on package export contracts', () => {
  expect(
    packageOperationRequestSchema.parse({
      action: 'select',
      operationId: 'op-1',
      excludedStorageKeys: [],
      destination: 'org-case',
      orgCase: { name: '  Trimmed Case  ', description: '  Details  ' }
    })
  ).toMatchObject({
    destination: 'org-case',
    orgCase: { name: 'Trimmed Case', description: 'Details' }
  })

  for (const bad of [
    { action: 'select', operationId: 'op-1', excludedStorageKeys: [], destination: 'org-case' },
    {
      action: 'select',
      operationId: 'op-1',
      excludedStorageKeys: [],
      orgCase: { name: 'Valid' }
    },
    {
      action: 'select',
      operationId: 'op-1',
      excludedStorageKeys: [],
      destination: 'org-case',
      orgCase: { name: '   ' }
    },
    {
      action: 'select',
      operationId: 'op-1',
      excludedStorageKeys: [],
      destination: 'org-case',
      orgCase: { name: 'x'.repeat(201) }
    }
  ]) {
    expect(packageOperationRequestSchema.safeParse(bad).success).toBe(false)
  }

  const uploadedSnapshot = {
    id: 'op-upload',
    kind: 'export',
    exportDestination: 'org-case',
    state: 'succeeded',
    progress: { phase: 'uploading', completedBytes: 50, totalBytes: 50 },
    result: {
      uploadedCase: { id: 'case_1', name: 'Trimmed Case', code: '7Q2M9X4B' },
      webOmissions: [{ component: 'fetch_body', reason: 'policy-unknown', count: 1 }]
    }
  }
  expect(sessionPackageCommandContracts.operation.result.parse(uploadedSnapshot)).toEqual(
    uploadedSnapshot
  )
  expect(
    sessionPackageCommandContracts.export.result.parse({
      saved: true,
      uploadedCase: { id: 'case_1', name: 'Trimmed Case', code: '7Q2M9X4B' }
    })
  ).toEqual({
    saved: true,
    uploadedCase: { id: 'case_1', name: 'Trimmed Case', code: '7Q2M9X4B' }
  })
})

it('requires a reviewed attachment tree for a folder deletion', () => {
  const request = {
    action: 'delete-attachment-folder',
    operationId: 'export',
    categoryId: 'cat_data',
    expected: { baseRevision: 1, categories: [{ id: 'cat_data', name: 'Data' }], files: [] }
  }
  expect(packageOperationRequestSchema.parse(request)).toEqual(request)
  expect(packageOperationRequestSchema.safeParse({ ...request, expected: undefined }).success).toBe(
    false
  )
  expect(packageOperationRequestSchema.safeParse({ ...request, categoryId: '../' }).success).toBe(
    false
  )
})
