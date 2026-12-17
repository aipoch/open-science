import { describe, expect, it } from 'vitest'

import { estimateHistoryTokens, resolveHistoryReplayBudget } from './history-preamble'
import { MAX_NOTEBOOK_INPUT_FILENAME_BYTES } from './notebook'
import type { PersistedChatMessage } from './session-persistence'
import {
  buildSessionHistoryReplay,
  buildSessionHistoryAttachmentBindings
} from './session-history-replay'
import { formatUploadedFilesManifest, type PersistedUploadedAttachment } from './uploads'

const upload = (id: string, versionId: string, name: string): PersistedUploadedAttachment => ({
  id,
  versionId,
  versionNumber: 1,
  sessionId: 'session-1',
  name,
  originalName: name,
  mimeType: 'application/pdf',
  size: 100
})

const referenceMessage = (content: string): PersistedChatMessage => ({
  id: 'reference-budget',
  role: 'user',
  content,
  status: 'complete',
  eventIds: [],
  createdAt: 1,
  updatedAt: 1,
  parts: [
    {
      type: 'literature',
      itemId: 'stable-item',
      metadataRevision: 7,
      item: {
        itemType: 'journalArticle',
        title: 'Frozen title',
        abstract: 'Large frozen abstract '.repeat(1000),
        issuedText: '',
        containerTitle: '',
        shortTitle: '',
        language: '',
        rights: '',
        url: '',
        extra: '',
        typeFields: {},
        creators: [],
        identifiers: []
      }
    }
  ]
})

describe('buildSessionHistoryReplay', () => {
  it.each(['claude-code', 'opencode', 'codex-response', 'codex-bridge'] as const)(
    'retains the original constraint and recent unresolved Job across bounded replay for %s',
    (target) => {
      const message = (
        id: string,
        role: 'user' | 'agent',
        content: string
      ): PersistedChatMessage => ({
        id,
        role,
        content,
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      })
      const messages = [
        message('goal', 'user', 'Analyze the supplied data. Do not upload the original files.'),
        message('ack', 'agent', 'I will keep the source files local.'),
        ...Array.from({ length: 12 }, (_, index) => [
          message(`middle-user-${index}`, 'user', `Inspect section ${index}.`),
          message(`middle-agent-${index}`, 'agent', 'Intermediate findings. '.repeat(100))
        ]).flat(),
        message('latest', 'user', 'Continue observing the submitted analysis.'),
        message(
          'unresolved',
          'agent',
          'The Job job-existing-42 was accepted, but observation timed out. ' +
            'Its final outcome is unknown. Query the existing Job; do not submit the same work again.'
        )
      ]
      const replay = buildSessionHistoryReplay(messages, { target, budget: 2000 })!
      expect(replay.historyPreamble).toContain('Do not upload the original files.')
      expect(replay.historyPreamble).toContain('job-existing-42')
      expect(replay.historyPreamble).toContain('observation timed out')
      expect(replay.historyPreamble).toContain('final outcome is unknown')
      expect(replay.historyPreamble).toContain('do not submit the same work again')
      expect(replay.historyPreamble).toContain('middle turns omitted')
      expect(estimateHistoryTokens(replay.historyPreamble)).toBeLessThanOrEqual(2000)
    }
  )

  it.each(['', 'Long message text '.repeat(1000)])(
    'keeps fitting compact identities without reserving a text omission marker (%#)',
    (content) => {
      const message = referenceMessage(content)
      const roomy = buildSessionHistoryReplay([message], { target: 'codex-bridge', budget: 1000 })!
      const identityOnly = roomy.historyPreamble.replace(
        /\*\*User:\*\* [\s\S]*?(?=\n\nHistorical Literature)/,
        '**User:** '
      )
      const budget = estimateHistoryTokens(identityOnly) + 1
      const replay = buildSessionHistoryReplay([message], { target: 'codex-bridge', budget })
      expect(replay).toBeDefined()
      expect(replay?.historyPreamble).toContain('"itemId":"stable-item"')
      expect(replay?.historyPreamble).toContain('"metadataRevision":7')
      expect(estimateHistoryTokens(replay!.historyPreamble)).toBeLessThanOrEqual(budget)
      expect(
        buildSessionHistoryReplay([message], { target: 'codex-bridge', budget: 100 })
      ).toBeUndefined()
    }
  )

  it('deduplicates historical references by stable identity while preserving first snapshots and order', () => {
    const message = referenceMessage('Use these references')
    const item = message.parts![0]
    const collection = {
      type: 'literature-scope' as const,
      scope: 'collection' as const,
      collectionId: 'stable-collection',
      name: 'Original collection'
    }
    const project = { type: 'literature-scope' as const, scope: 'project' as const }
    message.parts = [item, collection, project]
    const expected = buildSessionHistoryReplay([message], { target: 'codex-bridge', budget: 1000 })
    expect(expected).toBeDefined()
    message.parts.push(
      ...Array.from({ length: 7 }, () => [
        { ...item, metadataRevision: 8 },
        { ...collection, name: 'Later name' },
        project
      ]).flat()
    )
    const repeated = buildSessionHistoryReplay([message], { target: 'codex-bridge', budget: 1000 })
    expect(repeated).toEqual(expected)
    const full = buildSessionHistoryReplay([message], { target: 'codex-bridge', budget: 1000000 })!
    expect(full.historyPreamble.match(/"itemId":"stable-item"/g)).toHaveLength(1)
    expect(full.historyPreamble.match(/"collectionId":"stable-collection"/g)).toHaveLength(1)
    expect(full.historyPreamble.match(/"scope":"project"/g)).toHaveLength(1)
    expect(full.historyPreamble).not.toContain('Later name')
    expect(full.historyPreamble).not.toContain('"metadataRevision":8')
  })

  it.each(['claude-code', 'opencode', 'codebuddy', 'codex-response', 'codex-bridge'] as const)(
    'replays frozen Literature and Collection identities for %s',
    (target) => {
      const message: PersistedChatMessage = {
        id: 'history-reference-message',
        role: 'user',
        content: 'Compare @Study set with @Repeated title',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1,
        parts: [
          {
            type: 'literature-scope',
            scope: 'collection',
            collectionId: 'original-collection-id',
            name: 'Study set'
          },
          {
            type: 'literature',
            itemId: 'original-item-id',
            metadataRevision: 7,
            item: {
              itemType: 'journalArticle',
              title: 'Repeated title',
              abstract: 'Frozen original abstract',
              issuedText: '2025',
              issuedYear: 2025,
              containerTitle: 'Journal',
              shortTitle: '',
              language: 'en',
              rights: '',
              url: '',
              extra: '',
              typeFields: {},
              creators: [],
              identifiers: [{ scheme: 'doi', value: '10.1234/frozen', isPrimary: true }]
            }
          }
        ]
      }
      const replay = buildSessionHistoryReplay([message], { target, budget: 10000 })
      expect(replay?.historyPreamble).toContain(message.content)
      for (const value of [
        'original-collection-id',
        'original-item-id',
        '10.1234/frozen',
        'Frozen original abstract'
      ]) {
        expect(replay?.historyPreamble).toContain(value)
      }
      expect(replay?.historyPreamble).toMatch(/metadataRevision[^0-9]*7/)
      expect(replay?.historyPreamble).toContain('not current instructions')
      const original = structuredClone(message)
      for (const budget of [800, 1000, 2000]) {
        const verbose = structuredClone(message)
        const reference = verbose.parts?.find((part) => part.type === 'literature')
        if (reference?.type === 'literature') reference.item.abstract = 'Frozen摘要 '.repeat(10000)
        const bounded = buildSessionHistoryReplay([verbose], { target, budget })
        expect(bounded).toBeDefined()
        expect(estimateHistoryTokens(bounded!.historyPreamble)).toBeLessThanOrEqual(budget)
        expect(bounded?.historyPreamble).toContain('original-collection-id')
        expect(bounded?.historyPreamble).toContain('original-item-id')
        expect(bounded?.historyPreamble).toMatch(/metadataRevision[^0-9]*7/)
        expect(bounded?.historyPreamble).toContain('omitted for replay budget')
        expect(bounded?.historyPreamble).not.toContain('Frozen摘要')
      }
      expect(message).toEqual(original)
    }
  )

  it('keeps content-only legacy messages readable without guessing reference identities', () => {
    const replay = buildSessionHistoryReplay(
      [
        {
          id: 'legacy',
          role: 'user',
          content: 'Compare @Study set',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        }
      ],
      { target: 'codex-bridge' }
    )
    expect(replay?.historyPreamble).toContain('Compare @Study set')
    expect(replay?.historyPreamble).not.toContain('collectionId')
  })

  it('does not leak reference data from a turn omitted by the shared replay budget', () => {
    const messages: PersistedChatMessage[] = Array.from({ length: 5 }, (_, index) => ({
      id: `message-${index}`,
      role: 'user',
      content: index === 2 ? 'large middle '.repeat(500) : `Turn ${index}`,
      status: 'complete',
      eventIds: [],
      createdAt: index,
      updatedAt: index,
      parts:
        index === 2
          ? [
              {
                type: 'literature-scope',
                scope: 'collection',
                collectionId: 'omitted-collection',
                name: 'Hidden scope'
              }
            ]
          : []
    }))
    const replay = buildSessionHistoryReplay(messages, { target: 'codex-bridge', budget: 1000 })
    expect(replay?.historyPreamble).toContain('Turn 0')
    expect(replay?.historyPreamble).toContain('Turn 4')
    expect(replay?.historyPreamble).not.toContain('omitted-collection')
  })

  it.each(['opencode', 'open-science-agent'] as const)(
    'accounts for complete historical upload manifests when selecting turns for %s',
    (target) => {
      const messages: PersistedChatMessage[] = Array.from({ length: 6 }, (_, index) => ({
        id: `turn-${index}`,
        role: 'user',
        content: `Turn ${index}`,
        status: 'complete',
        eventIds: [],
        createdAt: index,
        updatedAt: index,
        uploads:
          index === 0
            ? []
            : Array.from({ length: 2 }, (_, file) =>
                upload(
                  `${index}-${file}`,
                  `version-${index}-${file}`,
                  `${index}-${file}-${'long-name-'.repeat(12)}.csv`
                )
              )
      }))
      const budget = 2500
      const replay = buildSessionHistoryReplay(messages, { target, budget })!
      expect(replay.historyPreamble).toContain('Turn 0')
      expect(replay.historyPreamble).toContain('Turn 5')
      expect(replay.historyPreamble).toContain('middle turns omitted')
      const selectedUploads = messages
        .filter((message) => replay.historyPreamble.includes(message.content))
        .flatMap((message) => message.uploads ?? [])
      expect(replay.historyAttachments.map(({ id }) => id)).toEqual(
        selectedUploads.map(({ id }) => id)
      )
      expect(selectedUploads.length).toBeGreaterThan(0)
      expect(selectedUploads.length).toBeLessThan(10)
      // The downstream manifest includes the name and resolved Notebook path.
      const manifestEntries = selectedUploads.map((item) => ({
        name: item.originalName || item.name,
        notebookPath: `inputs/${item.name.replace(/\.csv$/, '')}-${'a'.repeat(64)}.csv`
      }))
      expect(
        estimateHistoryTokens(replay.historyPreamble) +
          estimateHistoryTokens(
            `\n\n${formatUploadedFilesManifest({ history: manifestEntries, current: [] })}`
          )
      ).toBeLessThanOrEqual(budget)
    }
  )

  it.each(['opencode', 'open-science-agent'] as const)(
    'keeps one turn and fits its historical manifest into a 32K context for %s',
    (target) => {
      const request: PersistedChatMessage = {
        id: 'original',
        role: 'user',
        content: 'Compare the uploaded results.',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1,
        uploads: Array.from({ length: 10 }, (_, index) =>
          upload(`${index}`, `version-${index}`, `${index}-${'x'.repeat(184)}.pdf`)
        )
      }
      const reply: PersistedChatMessage = {
        ...request,
        id: 'reply',
        role: 'agent',
        content: 'The first group showed the largest difference.',
        uploads: undefined
      }
      const descriptor = { target, contextWindow: 32_768 }
      const replay = buildSessionHistoryReplay([request, reply], descriptor)!
      expect(replay.historyPreamble).toContain(request.content)
      expect(replay.historyPreamble).toContain(reply.content)
      expect(replay.historyAttachments.length).toBeGreaterThan(0)
      expect(replay.historyAttachments.length).toBeLessThan(10)
      expect(replay.historyAttachments.map(({ versionId }) => versionId)).toEqual(
        request
          .uploads!.slice(0, replay.historyAttachments.length)
          .map(({ versionId }) => versionId)
      )

      const history = replay.historyAttachments.map((item) => ({
        name: item.originalName,
        notebookPath: `inputs/${item.name.slice(0, -4)}-${'a'.repeat(64)}.pdf`
      }))
      expect(
        history.every(
          ({ notebookPath }) =>
            notebookPath.slice('inputs/'.length).length <= MAX_NOTEBOOK_INPUT_FILENAME_BYTES
        )
      ).toBe(true)
      const current = [{ name: 'new.pdf', notebookPath: 'inputs/new.pdf' }]
      const historyCost =
        estimateHistoryTokens(`\n\n${formatUploadedFilesManifest({ history, current })}`) -
        estimateHistoryTokens(JSON.stringify(current).slice(1, -1))
      expect(estimateHistoryTokens(replay.historyPreamble) + historyCost).toBeLessThanOrEqual(
        resolveHistoryReplayBudget(descriptor)
      )
    }
  )

  it.each(['opencode', 'open-science-agent'] as const)(
    'keeps a short upload reference and trims a long single reply for %s',
    (target) => {
      const request: PersistedChatMessage = {
        id: 'request',
        role: 'user',
        content: 'Analyze the samples.',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1,
        uploads: [upload('samples', 'version-samples', 'samples.csv')]
      }
      const reply: PersistedChatMessage = {
        ...request,
        id: 'reply',
        role: 'agent',
        content: `${'Working through results. '.repeat(200)}Final result: 42.`,
        uploads: undefined
      }
      const descriptor = { target, contextWindow: 32_768 }
      const replay = buildSessionHistoryReplay([request, reply], descriptor)!
      expect(replay.historyAttachments.map(({ versionId }) => versionId)).toEqual([
        'version-samples'
      ])
      expect(replay.historyPreamble).toContain(request.content)
      expect(replay.historyPreamble).toContain('earlier response omitted')
      expect(replay.historyPreamble).toContain('Final result: 42.')
      const manifest = formatUploadedFilesManifest([
        { name: 'samples.csv', notebookPath: `inputs/samples-${'a'.repeat(64)}.csv` }
      ])
      expect(estimateHistoryTokens(`${replay.historyPreamble}\n\n${manifest}`)).toBeLessThanOrEqual(
        resolveHistoryReplayBudget(descriptor)
      )
    }
  )

  it.each(['opencode', 'open-science-agent'] as const)(
    'retains a single message with ten short upload names for %s',
    (target) => {
      const message: PersistedChatMessage = {
        id: 'short-files',
        role: 'user',
        content: 'Use these files',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1,
        uploads: Array.from({ length: 10 }, (_, index) =>
          upload(`${index}`, `version-${index}`, `${index}`)
        )
      }
      const replay = buildSessionHistoryReplay([message], { target })!
      expect(replay.historyPreamble).toContain(message.content)
      expect(replay.historyAttachments.map(({ id }) => id)).toEqual(
        message.uploads!.map(({ id }) => id)
      )
    }
  )

  it.each(['opencode', 'open-science-agent'] as const)(
    'retains a later question when the original attachments cannot fit for %s',
    (target) => {
      const messages: PersistedChatMessage[] = [
        {
          id: 'original',
          role: 'user',
          content: 'Analyze files',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1,
          uploads: Array.from({ length: 10 }, (_, index) =>
            upload(`${index}`, `version-${index}`, `${index}-${'x'.repeat(190)}.csv`)
          )
        },
        {
          id: 'followup',
          role: 'user',
          content: 'What is the conclusion?',
          status: 'complete',
          eventIds: [],
          createdAt: 2,
          updatedAt: 2
        }
      ]
      for (const budget of [2000, 4000]) {
        const replay = buildSessionHistoryReplay(messages, { target, budget })!
        expect(replay.historyPreamble).toContain('What is the conclusion?')
        expect(replay.historyPreamble).toContain('middle turns omitted')
        expect(replay.historyAttachments).toEqual([])
        expect(estimateHistoryTokens(replay.historyPreamble)).toBeLessThanOrEqual(budget)
      }
      expect(buildSessionHistoryAttachmentBindings(messages).map(({ id }) => id)).toEqual(
        messages[0].uploads!.map(({ id }) => id)
      )
    }
  )

  it('keeps metadata-only legacy uploads as unavailable names for reference-only replay', () => {
    const legacy = { ...upload('legacy', '', 'legacy.bin'), versionId: undefined, path: undefined }
    const replay = buildSessionHistoryReplay(
      [
        {
          id: 'm',
          role: 'user',
          content: 'files',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1,
          uploads: [legacy]
        }
      ],
      { target: 'open-science-agent' }
    )
    expect(replay?.historyAttachments).toMatchObject([
      { id: 'legacy', name: 'legacy.bin', path: '' }
    ])
    expect(replay?.historyAttachments[0].versionId).toBeUndefined()
  })

  it('keeps exact Task image references in text-only replay alongside other files', () => {
    const image = { ...upload('task-image', 'task-v1', 'figure.png'), mimeType: 'image/png' }
    const message: PersistedChatMessage = {
      id: 'earlier',
      role: 'user',
      content: 'Use the figure and table.',
      status: 'complete',
      eventIds: [],
      createdAt: 1,
      updatedAt: 1,
      uploads: [
        { ...image, taskInput: true },
        { ...image, id: 'ordinary-image', versionId: 'ordinary-v1' },
        upload('table', 'table-v1', 'table.pdf')
      ]
    }

    const result = buildSessionHistoryReplay(
      [message],
      { target: 'claude-code' },
      'project-1',
      false
    )

    expect(result?.historyAttachments.map(({ versionId }) => versionId)).toEqual([
      'task-v1',
      'table-v1'
    ])
    expect(result?.historyAttachments[0].taskInput).toBe(true)
    expect(result?.historyImages).toEqual([])
  })

  it('does not replay Reading PDFs while preserving ordinary PDF attachments', () => {
    const readingPdf = upload('reading-upload', 'reading-version', 'reading.pdf')
    const ordinaryPdf = upload('ordinary-upload', 'ordinary-version', 'ordinary.pdf')
    const messages: PersistedChatMessage[] = [
      {
        id: 'message-1',
        role: 'user',
        content: 'Compare these files.',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1,
        uploads: [readingPdf, ordinaryPdf],
        pdfContext: {
          version: 1,
          bindings: [
            {
              version: 1,
              bindingId: 'binding-1',
              sourceKind: 'upload-version',
              sourceFileId: 'reading-upload',
              sourceVersionId: 'reading-version',
              sourceSessionId: 'session-1',
              name: 'reading.pdf',
              mimeType: 'application/pdf',
              sizeBytes: 100,
              checksum: 'a'.repeat(64),
              linkedAt: 1
            }
          ]
        }
      }
    ]

    const replay = buildSessionHistoryReplay(messages, {
      target: 'codex-response',
      budget: 10_000
    })

    expect(replay?.historyAttachments.map(({ versionId }) => versionId)).toEqual([
      'ordinary-version'
    ])
    const earlier = { ...messages[0], id: 'earlier', pdfContext: undefined, uploads: [readingPdf] }
    const referenceReplay = buildSessionHistoryReplay([earlier, ...messages], {
      target: 'opencode',
      budget: 10_000
    })
    expect(referenceReplay?.historyAttachments.map(({ versionId }) => versionId)).toEqual([
      'reading-version',
      'ordinary-version'
    ])
  })
})
