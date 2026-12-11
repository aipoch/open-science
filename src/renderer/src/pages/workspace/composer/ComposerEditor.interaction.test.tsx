// @vitest-environment jsdom
import { createLiteratureTestRenderer } from '../../../../../../test/renderer/literature'
import { act, createRef } from 'react'
import { type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ComposerEditor,
  type ComposerEditorHandle,
  type DictationInsertion
} from './ComposerEditor'
import {
  domToDoc,
  emptyDoc,
  LONG_PASTE_CHARACTER_THRESHOLD,
  type ComposerDoc,
  type ComposerPastedTextNode,
  type ComposerPastedTextStage
} from './composer-doc'
import {
  createInitialGrantedFoldersState,
  useGrantedFoldersStore
} from '@/stores/granted-folders-store'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { useProjectStore } from '@/stores/project-store'
import { createInitialSettingsState, useSettingsStore } from '@/stores/settings-store'
import { useNavigationStore } from '@/stores/navigation-store'
import {
  createInitialSessionState,
  useSessionStore,
  type ChatMessage,
  type ChatSession
} from '@/stores/session-store'

const { createRoot } = createLiteratureTestRenderer({
  get api() {
    return window.api
  },
  onRecovered: () => () => {}
})

let container: HTMLDivElement
let root: Root

// jsdom omits Range.getBoundingClientRect, which the mention hook uses to anchor the popup.
Range.prototype.getBoundingClientRect = () =>
  ({
    left: 0,
    top: 0,
    right: 0,
    bottom: 0,
    width: 0,
    height: 0,
    x: 0,
    y: 0,
    toJSON: () => ({})
  }) as DOMRect

const seedSkills = [
  {
    id: 'lit',
    name: 'Literature',
    displayName: 'Literature',
    description: 'Find, verify, and synthesize scientific papers',
    source: 'featured' as const,
    updatedAt: '2026-07-08T00:00:00.000Z',
    enabled: true
  },
  {
    id: 'mpnn',
    name: 'ProteinMPNN',
    displayName: 'ProteinMPNN',
    description: 'Inverse-fold a protein backbone into sequence',
    source: 'personal' as const,
    updatedAt: '2026-07-08T00:00:00.000Z',
    enabled: true
  }
]

const createMessage = (overrides: Partial<ChatMessage>): ChatMessage => ({
  id: 'message-1',
  role: 'user',
  content: 'Prompt',
  status: 'complete',
  eventIds: [],
  createdAt: 1710000000000,
  updatedAt: 1710000000000,
  ...overrides
})

const createSession = (overrides: Partial<ChatSession>): ChatSession => ({
  id: 'session-1',
  projectId: 'default',
  title: 'Analysis session',
  cwd: '/workspace',
  status: 'idle',
  messages: [],
  createdAt: 1710000000000,
  updatedAt: 1710000000000,
  ...overrides
})

// A project with one uploaded file and one generated output artifact for the `@` popup.
const seedProjectFiles = (): void => {
  useSessionStore.setState({
    ...createInitialSessionState(),
    sessions: [
      createSession({
        messages: [
          createMessage({
            uploads: [
              {
                id: 'up-1',
                sessionId: 'session-1',
                name: 'safe-sequence.csv',
                originalName: 'sequence.csv',
                path: '/uploads/session-1/sequence.csv',
                mimeType: 'text/csv',
                size: 2048
              }
            ]
          })
        ],
        artifacts: [
          {
            id: 'art-1',
            kind: 'managed-file',
            path: '/workspace/report.pdf',
            fileUrl: 'file:///workspace/report.pdf',
            name: 'report.pdf',
            mimeType: 'application/pdf',
            size: 4096,
            mtimeMs: 1710000002000
          }
        ]
      })
    ]
  })
  useNavigationStore.setState({ activeProjectId: 'default' })
}

const pickerProjectFiles = [
  {
    id: 'upload:up-1',
    source: 'upload' as const,
    sourceFileId: 'up-1',
    sourceVersionId: 'up-1-v1',
    projectId: 'default',
    sessionId: 'session-1',
    name: 'sequence.csv',
    path: 'upload-version:default/session-1/up-1-v1',
    mimeType: 'text/csv',
    size: 2048,
    sortAtMs: 1710000001000
  },
  {
    id: 'art-1',
    source: 'artifact' as const,
    sourceFileId: 'art-1',
    sourceVersionId: 'art-1-v1',
    projectId: 'default',
    sessionId: 'session-1',
    name: 'report.pdf',
    path: 'artifact-version:default/session-1/art-1/art-1-v1',
    mimeType: 'application/pdf',
    size: 4096,
    sortAtMs: 1710000002000
  }
]

beforeEach(() => {
  useSettingsStore.setState({ ...createInitialSettingsState(), skills: seedSkills })
  useProjectStore.setState({
    projects: [
      {
        id: 'default',
        name: 'Current Project',
        description: '',
        agentContext: '',
        isExample: false,
        createdAt: 1,
        updatedAt: 1
      }
    ]
  })
  seedProjectFiles()
  // The artifact popup icon may read image previews; stub the api so it never throws.
  ;(window as unknown as { api: unknown }).api = {
    uploads: {
      readPreview: vi.fn().mockResolvedValue({ content: '', encoding: 'base64', size: 0 })
    },
    artifacts: {
      readPreview: vi.fn().mockResolvedValue({ content: '', encoding: 'base64', size: 0 })
    },
    projectFiles: {
      listFiles: vi.fn().mockResolvedValue({
        items: pickerProjectFiles,
        totalCount: pickerProjectFiles.length
      })
    },
    managedFileVersions: {
      inspect: vi.fn().mockImplementation(async (request) => {
        const file = pickerProjectFiles.find(
          (candidate) =>
            candidate.source === request.source && candidate.sourceFileId === request.fileId
        )!
        return {
          ok: true,
          value: {
            source: file.source,
            projectId: file.projectId,
            fileId: file.sourceFileId,
            sessionId: file.sessionId,
            displayName: file.name,
            headVersionId: file.sourceVersionId,
            selectedVersionId: file.sourceVersionId,
            versions: [
              {
                id: file.sourceVersionId,
                source: file.source,
                fileId: file.sourceFileId,
                versionNumber: 1,
                displayName: file.name,
                originKind: file.source === 'upload' ? 'user_upload' : 'agent_generated',
                basedOnVersionId: null,
                contentType: file.mimeType,
                sizeBytes: file.size,
                checksum: '1'.repeat(64),
                createdAt: '2026-08-14T00:00:00.000Z'
              }
            ],
            canEdit: false,
            canDiff: false
          }
        }
      })
    }
  }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
  useGrantedFoldersStore.setState(createInitialGrantedFoldersState())
  usePreviewWorkbenchStore.setState({ items: [], activeItemId: undefined })
})

// Default no-op props; individual tests override the ones they assert on.
const noop = (): void => {}

type Overrides = Partial<{
  editorHandleRef: React.Ref<ComposerEditorHandle>
  dictationRef: React.Ref<DictationInsertion>
  doc: ComposerDoc
  onDocChange: (doc: ComposerDoc) => void
  onSubmit: () => void
  onPaste: (event: React.ClipboardEvent<HTMLDivElement>) => void
  onLongTextPaste: (doc: ComposerDoc, node: ComposerPastedTextStage) => void
  onLocatePastedText: (pastedTextId: string) => void
  onUndo: (caret?: { nodeIndex: number; offset: number }) => boolean
  onRedo: (caret?: { nodeIndex: number; offset: number }) => boolean
  disabled: boolean
  isHistoryBrowsing: boolean
  historyStatus: string
  onNavigateHistory: (direction: 'previous' | 'next') => boolean
  mentionPreviewContext: { sessionId: string; projectId?: string }
  onPreviewMentionArtifact: React.ComponentProps<typeof ComposerEditor>['onPreviewMentionArtifact']
  focusRequest: string | number
  restoreFocusRequest: number
  caretRequest: { key: number; position: { nodeIndex: number; offset: number } }
}>

const renderEditor = (overrides: Overrides = {}): void => {
  act(() => {
    root.render(
      <ComposerEditor
        editorHandleRef={overrides.editorHandleRef}
        dictationRef={overrides.dictationRef}
        doc={overrides.doc ?? emptyDoc}
        onDocChange={overrides.onDocChange ?? noop}
        onSubmit={overrides.onSubmit ?? noop}
        onPaste={overrides.onPaste ?? noop}
        onLongTextPaste={overrides.onLongTextPaste}
        onLocatePastedText={overrides.onLocatePastedText}
        onUndo={overrides.onUndo}
        onRedo={overrides.onRedo}
        disabled={overrides.disabled}
        placeholder="Ask anything"
        ariaLabel="Ask anything"
        isHistoryBrowsing={overrides.isHistoryBrowsing}
        historyStatus={overrides.historyStatus}
        onNavigateHistory={overrides.onNavigateHistory}
        mentionPreviewContext={overrides.mentionPreviewContext}
        onPreviewMentionArtifact={overrides.onPreviewMentionArtifact}
        focusRequest={overrides.focusRequest}
        restoreFocusRequest={overrides.restoreFocusRequest}
        caretRequest={overrides.caretRequest}
      />
    )
  })
}

it('opens a Skill reference in the project pane without changing the draft or conversation', () => {
  const doc: ComposerDoc = {
    nodes: [
      { type: 'skill', id: 'lit', name: 'Literature' },
      { type: 'text', text: ' keep this draft' }
    ]
  }
  const onDocChange = vi.fn()
  usePreviewWorkbenchStore.getState().activateProject('default')
  useNavigationStore.setState({ view: 'workspace', activeProjectId: 'default' })
  const sessions = useSessionStore.getState().sessions
  renderEditor({ doc, onDocChange })
  act(() => editor().querySelector<HTMLElement>('[data-skill-id]')!.click())
  expect(usePreviewWorkbenchStore.getState()).toMatchObject({
    panelState: 'open',
    activeItemId: 'tool:project:marketplace',
    items: [
      expect.objectContaining({ resourceDetailRequest: { resource: 'skills', skillId: 'lit' } })
    ]
  })
  expect(domToDoc(editor())).toEqual(doc)
  expect(onDocChange).not.toHaveBeenCalled()
  expect(useNavigationStore.getState()).toMatchObject({
    view: 'workspace',
    activeProjectId: 'default'
  })
  expect(useSessionStore.getState().sessions).toBe(sessions)
})

const editor = (): HTMLElement =>
  document.body.querySelector<HTMLElement>('[role="textbox"]') as HTMLElement

// Set a collapsed caret at the given offset inside a node.
const setCaret = (node: Node, offset: number): void => {
  const range = document.createRange()
  range.setStart(node, offset)
  range.collapse(true)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

const dispatchKey = (target: EventTarget, key: string, init: KeyboardEventInit = {}): void => {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
    )
  })
}

const flushProjectFiles = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('ComposerEditor mention input safety', () => {
  it('does not insert a prior-project reference into an identical unsaved project draft', async () => {
    window.api.literature = {
      ...window.api.literature,
      search: vi.fn().mockImplementation((request) => {
        if (request.scope === 'collections') return Promise.resolve({ entries: [] })
        if (request.projectId === 'project-b') return new Promise(() => undefined)
        return Promise.resolve({
          entries: [
            {
              id: 'project-a-only-item',
              metadataRevision: 7,
              attachments: [],
              projectIds: ['default'],
              collectionIds: [],
              createdAt: 1,
              updatedAt: 1,
              item: {
                itemType: 'journalArticle',
                title: 'UniquePaper',
                abstract: '',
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
      })
    }
    const doc: ComposerDoc = { nodes: [{ type: 'text', text: '@Unique' }] }
    renderEditor({ doc })
    await typeQuery('@Unique')
    await vi.waitFor(() =>
      expect(document.body.querySelector('[role="option"]')?.textContent).toContain('UniquePaper')
    )
    await act(async () => useNavigationStore.setState({ activeProjectId: 'project-b' }))
    renderEditor({ doc: { nodes: [{ type: 'text', text: '@Unique' }] } })
    act(() => document.body.querySelector<HTMLElement>('[role="option"]')?.click())
    expect(useNavigationStore.getState().activeProjectId).toBe('project-b')
    expect(
      domToDoc(editor()).nodes.some(
        (node) => node.type === 'literature' && node.itemId === 'project-a-only-item'
      )
    ).toBe(false)
    expect(document.body.querySelector('[role="listbox"]')).toBeNull()
  })

  const typeQuery = async (text: string): Promise<void> => {
    act(() => {
      editor().textContent = text
      setCaret(editor().firstChild!, text.length)
      editor().dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flushProjectFiles()
  }

  it.each([
    { key: 'Enter', query: '@', outputFirst: true },
    { key: 'Tab', query: '@', outputFirst: true },
    { key: 'Enter', query: '@seq', outputFirst: true },
    { key: 'Enter', query: '@', outputFirst: false }
  ])(
    'inserts the hovered upload with $key for $query (output first: $outputFirst)',
    async ({ key, query, outputFirst }) => {
      window.api.projectFiles.listFiles = vi.fn().mockResolvedValue({
        items: outputFirst ? [pickerProjectFiles[1], pickerProjectFiles[0]] : pickerProjectFiles,
        totalCount: 2
      })
      renderEditor()
      await typeQuery(query)
      const upload = Array.from(
        document.body.querySelectorAll<HTMLElement>('[role="option"]')
      ).find((option) => option.textContent?.includes('sequence.csv'))!
      act(() => upload.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })))
      expect(upload.getAttribute('aria-selected')).toBe('true')
      dispatchKey(editor(), key)
      await flushProjectFiles()
      expect(editor().querySelector('[data-mention-type]')?.textContent).toBe('@sequence.csv')
    }
  )

  it.each(['/lit', '@seq', '#'])(
    'preserves %s while Enter confirms IME composition',
    async (query) => {
      renderEditor()
      await typeQuery(query)
      expect(document.body.querySelector('[role="option"]')).not.toBeNull()
      act(() => {
        editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      })
      dispatchKey(editor(), 'Enter', { isComposing: true })
      await flushProjectFiles()
      expect(editor().querySelector('[data-mention-type]')).toBeNull()
      expect(editor().textContent).toBe(query)
      expect(document.body.querySelector('[role="listbox"]')).not.toBeNull()
    }
  )

  it.each(
    ['/lit', '@seq', '#'].flatMap((query) =>
      ['Enter', 'ArrowDown', 'ArrowUp', 'Escape', 'Tab'].map((key) => ({ query, key }))
    )
  )('leaves $key to composition for $query without a native flag', async ({ query, key }) => {
    renderEditor()
    await typeQuery(query)
    const active = editor().getAttribute('aria-activedescendant')
    act(() => editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })))
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
    act(() => editor().dispatchEvent(event))
    await flushProjectFiles()
    expect(event.defaultPrevented).toBe(false)
    expect(editor().textContent).toBe(query)
    expect(editor().getAttribute('aria-activedescendant')).toBe(active)
    expect(document.body.querySelector('[role="listbox"]')).not.toBeNull()
    act(() => editor().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })))
    dispatchKey(editor(), 'Enter')
    await flushProjectFiles()
    expect(editor().querySelector('[data-mention-type]')).not.toBeNull()
  })

  it.each(['another token', 'cancel', 'replace draft', 'switch session', 'new selection'])(
    'ignores an earlier file lookup after %s',
    async (change) => {
      const inspect = vi.mocked(window.api.managedFileVersions.inspect)
      const result = await inspect({ source: 'upload', projectId: 'default', fileId: 'up-1' })
      let resolve!: (value: typeof result) => void
      inspect.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done
          })
      )
      renderEditor({ mentionPreviewContext: { sessionId: 'session-1', projectId: 'default' } })
      await typeQuery(change === 'another token' ? '@seq @seq' : '@seq')
      dispatchKey(editor(), 'Enter')
      let expected = '@seq'
      if (change === 'another token') {
        act(() => {
          setCaret(editor().firstChild!, 4)
          document.dispatchEvent(new Event('selectionchange'))
        })
        expected = '@seq @seq'
      } else if (change === 'cancel') {
        dispatchKey(editor(), 'Escape')
      } else if (change === 'switch session') {
        renderEditor({
          doc: { nodes: [{ type: 'text', text: '@seq' }] },
          mentionPreviewContext: { sessionId: 'session-2', projectId: 'default' }
        })
      } else if (change === 'replace draft') {
        renderEditor({
          doc: { nodes: [{ type: 'text', text: '@seq new draft' }] },
          mentionPreviewContext: { sessionId: 'session-1', projectId: 'default' }
        })
        // Preserve the query while replacing the controlled draft through public props.
        act(() => {
          setCaret(editor().firstChild!, 4)
          document.dispatchEvent(new Event('selectionchange'))
        })
        expected = '@seq new draft'
      } else {
        await typeQuery('@report')
        dispatchKey(editor(), 'Enter')
        await flushProjectFiles()
        expected = '@report.pdf'
      }
      await act(async () => resolve(result))
      expect(editor().textContent).toBe(expected)
      expect(editor().querySelectorAll('[data-mention-type]')).toHaveLength(
        change === 'new selection' ? 1 : 0
      )
    }
  )

  it('preserves a newer file query when an earlier version lookup finishes', async () => {
    const inspect = vi.mocked(window.api.managedFileVersions.inspect)
    const result = await inspect({ source: 'upload', projectId: 'default', fileId: 'up-1' })
    let resolve!: (value: typeof result) => void
    inspect.mockClear()
    inspect.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    renderEditor()
    await typeQuery('@seq')
    expect(document.body.querySelector('[role="option"]')?.textContent).toContain('sequence.csv')
    dispatchKey(editor(), 'Enter')
    expect(inspect).toHaveBeenCalledOnce()
    await typeQuery('@report')
    expect(document.body.querySelector('[role="option"]')?.textContent).toContain('report.pdf')
    await act(async () => resolve(result))
    expect(editor().textContent).toBe('@report')
    expect(editor().querySelector('[data-mention-type]')).toBeNull()
  })

  it.each([
    ['/does-not-exist', 'No matching skills'],
    ['#999999999', 'No matching sessions']
  ])('explains empty suggestions for %s', async (query, message) => {
    renderEditor()
    await typeQuery(query)
    expect(document.body.querySelector('[role="listbox"]')).not.toBeNull()
    expect(document.body.querySelectorAll('[role="option"]')).toHaveLength(0)
    expect(document.body.textContent).toContain(message)
  })
})

describe('ComposerEditor', () => {
  it('restores the dictation undo caret inside the slot after a replay reference', () => {
    const dictation = createRef<DictationInsertion>()
    const change = vi.fn()
    const prefix = { type: 'text', text: 'Before [step](#session-replay:abc) after ' } as const
    const slot = { type: 'slot', placeholder: 'subject', value: 'AB' } as const
    const doc = { nodes: [prefix, slot] }
    renderEditor({ doc, dictationRef: dictation, onDocChange: change })
    setCaret(editor().querySelector('[data-slot-placeholder]')!.firstChild!, 1)
    const capture = dictation.current!.capture()!
    act(() => {
      expect(capture.commit('spoken')).toBe(true)
    })
    const [after, undoCaret] = change.mock.calls[0]
    expect(after.nodes).toEqual([prefix, { ...slot, value: 'AspokenB' }])
    renderEditor({ doc, caretRequest: { key: 1, position: undoCaret } })
    const range = window.getSelection()!.getRangeAt(0)
    range.insertNode(document.createTextNode('X'))
    expect(domToDoc(editor()).nodes).toEqual([prefix, { ...slot, value: 'AXB' }])
  })

  it('dictates at the saved caret and discards a result after the draft changes', () => {
    const dictation = createRef<DictationInsertion>()
    const change = vi.fn()
    renderEditor({
      doc: { nodes: [{ type: 'text', text: 'a b' }] },
      dictationRef: dictation,
      onDocChange: change
    })
    setCaret(editor().firstChild!, 2)
    const insert = dictation.current!.capture()!
    setCaret(editor().firstChild!, 0)
    act(() => insert.preview('研究'))
    act(() => insert.preview('研究小组'))
    expect(editor().textContent).toBe('a b')
    expect(
      editor().querySelector('[data-dictation-preview]')?.getAttribute('data-dictation-preview')
    ).toBe('研究小组')
    expect(change).not.toHaveBeenCalled()
    act(() => {
      expect(insert.commit('你好')).toBe(true)
    })
    expect(editor().textContent).toBe('a 你好b')
    expect(change.mock.calls[0]?.[1]).toEqual({ nodeIndex: 0, offset: 2 })
    expect(change).toHaveBeenCalledOnce()
    const late = dictation.current!.capture()!
    editor().textContent = 'updated'
    act(() => {
      expect(late.commit('stale')).toBe(false)
    })
    expect(editor().textContent).toBe('updated')
    expect(change).toHaveBeenCalledOnce()
  })

  it('shows the placeholder when the doc is empty and hides it once there is content', () => {
    renderEditor({ doc: emptyDoc })
    expect(
      Array.from(document.body.querySelectorAll('[aria-hidden="true"]')).some(
        (node) => node.textContent === 'Ask anything'
      )
    ).toBe(true)

    act(() => {
      root.render(
        <ComposerEditor
          doc={{ nodes: [{ type: 'text', text: 'hi' }] }}
          onDocChange={noop}
          onSubmit={noop}
          onPaste={noop}
          placeholder="Ask anything"
          ariaLabel="Ask anything"
        />
      )
    })
    expect(
      Array.from(document.body.querySelectorAll('[aria-hidden="true"]')).some(
        (node) => node.textContent === 'Ask anything'
      )
    ).toBe(false)
  })

  it('exposes complete input help semantically and through a dismissible popover', () => {
    const placeholder = 'Ask anything — / skills · @ files · # sessions · ⌘K search · ↑↓ history'
    renderEditor({ doc: emptyDoc })
    act(() => {
      root.render(
        <ComposerEditor
          doc={emptyDoc}
          onDocChange={noop}
          onSubmit={noop}
          onPaste={noop}
          placeholder={placeholder}
          ariaLabel="Ask anything"
        />
      )
    })
    const describedBy = editor().getAttribute('aria-describedby')!.split(/\s+/)
    const description = describedBy
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ')
    expect(description).toContain(placeholder)

    const trigger = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Input help"]'
    )!
    expect(trigger).not.toBeNull()
    act(() => trigger.click())
    const popover = document.body.querySelector('[role="dialog"]')!
    expect(popover.textContent).toContain('Input help')
    expect(popover.textContent).toContain(placeholder)
    act(() => trigger.click())
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    act(() => trigger.click())
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()
    dispatchKey(document, 'Escape')
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()

    act(() => {
      root.render(
        <ComposerEditor
          doc={{ nodes: [{ type: 'text', text: 'Draft' }] }}
          onDocChange={noop}
          onSubmit={noop}
          onPaste={noop}
          placeholder={placeholder}
          ariaLabel="Ask anything"
        />
      )
    })
    expect(document.body.querySelector('button[aria-label="Input help"]')).toBe(trigger)
    act(() => trigger.click())
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(placeholder)
    dispatchKey(document, 'Escape')
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(editor().textContent).toBe('Draft')
  })

  it('hides the placeholder while an IME composition is active', () => {
    renderEditor({ doc: emptyDoc })
    const inputHelp = document.body.querySelector('button[aria-label="Input help"]')
    const hasPlaceholder = (): boolean =>
      Array.from(document.body.querySelectorAll('[aria-hidden="true"]')).some(
        (node) => node.textContent === 'Ask anything'
      )

    expect(hasPlaceholder()).toBe(true)

    act(() => {
      editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    })
    expect(hasPlaceholder()).toBe(false)
    expect(document.body.querySelector('button[aria-label="Input help"]')).toBe(inputHelp)

    act(() => {
      editor().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    })
    expect(hasPlaceholder()).toBe(true)
    expect(document.body.querySelector('button[aria-label="Input help"]')).toBe(inputHelp)
  })

  it('keeps an inline placeholder and a visible caret host after a pasted-text marker', () => {
    renderEditor({ focusRequest: 'session-a' })
    const root = editor()

    renderEditor({
      doc: {
        nodes: [{ type: 'pasted-text', id: 'paste-1', text: 'payload', attachmentId: 'upload-1' }]
      },
      focusRequest: 'session-a'
    })

    expect(root.getAttribute('data-inline-placeholder')).toBe('true')
    expect(root.className).toContain('after:content-[attr(data-placeholder)]')
    expect(root.querySelector('[data-pasted-text-id="paste-1"]')?.textContent).toBe('…')
    expect(document.body.querySelector('button[aria-label="Input help"]')).not.toBeNull()
    expect(
      Array.from(document.body.querySelectorAll('[aria-hidden="true"]')).some(
        (node) => node.textContent === 'Ask anything'
      )
    ).toBe(false)
    expect(document.activeElement).toBe(root)
    expect(window.getSelection()?.anchorNode?.nodeType).toBe(Node.TEXT_NODE)
    expect(window.getSelection()?.anchorNode?.textContent).toBe('\u2060')
    expect(window.getSelection()?.anchorOffset).toBe(0)

    renderEditor({
      doc: {
        nodes: [
          { type: 'pasted-text', id: 'paste-1', text: 'payload', attachmentId: 'upload-1' },
          { type: 'text', text: ' ' }
        ]
      },
      focusRequest: 'session-a'
    })
    expect(root.getAttribute('data-inline-placeholder')).toBeNull()
    expect(root.className).not.toContain('after:content-[attr(data-placeholder)]')
  })

  it('preserves the caret after a pasted-text anchor when upload metadata changes', () => {
    const pastedText = { type: 'pasted-text' as const, id: 'paste-1', text: 'payload' }
    renderEditor({
      doc: {
        nodes: [{ type: 'text', text: 'before ' }, pastedText, { type: 'text', text: ' after' }]
      },
      focusRequest: 'session-a'
    })
    const root = editor()
    const textAfterAnchor = root.childNodes[2]
    root.focus()
    setCaret(textAfterAnchor, 0)

    renderEditor({
      doc: {
        nodes: [
          { type: 'text', text: 'before ' },
          { ...pastedText, attachmentId: 'upload-1' },
          { type: 'text', text: ' after' }
        ]
      },
      focusRequest: 'session-a'
    })

    expect(window.getSelection()?.anchorNode).toBe(root.childNodes[2])
    expect(window.getSelection()?.anchorOffset).toBe(0)
    expect(domToDoc(root).nodes[1]).toEqual({ ...pastedText, attachmentId: 'upload-1' })
  })

  it('locates the matching pasted-text attachment by pointer and keyboard', () => {
    const onLocatePastedText = vi.fn()
    renderEditor({
      doc: { nodes: [{ type: 'pasted-text', id: 'paste-1', text: 'payload' }] },
      onLocatePastedText
    })
    const marker = editor().querySelector<HTMLElement>('[data-pasted-text-id="paste-1"]')!

    act(() => marker.click())
    dispatchKey(marker, 'Enter')
    dispatchKey(marker, ' ')

    expect(onLocatePastedText).toHaveBeenNthCalledWith(1, 'paste-1')
    expect(onLocatePastedText).toHaveBeenNthCalledWith(2, 'paste-1')
    expect(onLocatePastedText).toHaveBeenNthCalledWith(3, 'paste-1')
  })

  it('refreshes an artifact chip when only its MIME type changes', () => {
    const artifact = {
      type: 'artifact' as const,
      id: 'artifact-1',
      name: 'research-paper',
      path: '/workspace/research-paper',
      source: 'artifact' as const
    }
    renderEditor({ doc: { nodes: [artifact] } })
    expect(
      editor()
        .querySelector('[data-mention-type="artifact"]')
        ?.getAttribute('data-mention-mime-type')
    ).toBeNull()

    renderEditor({
      doc: { nodes: [{ ...artifact, mimeType: 'application/pdf' }] }
    })

    expect(
      editor()
        .querySelector('[data-mention-type="artifact"]')
        ?.getAttribute('data-mention-mime-type')
    ).toBe('application/pdf')
  })

  it('emits the typed text as a doc on input', () => {
    const onDocChange = vi.fn()
    renderEditor({ onDocChange })

    act(() => {
      editor().appendChild(document.createTextNode('hello'))
      editor().dispatchEvent(new Event('input', { bubbles: true }))
    })

    expect(onDocChange).toHaveBeenCalledWith({ nodes: [{ type: 'text', text: 'hello' }] })
  })

  it('emits browser-created multiline blocks with their logical caret position', () => {
    const onDocChange = vi.fn()
    renderEditor({ onDocChange })
    const secondLine = document.createElement('div')
    secondLine.textContent = 'second line'

    act(() => {
      editor().append('first line', secondLine)
      setCaret(secondLine.firstChild!, 'second'.length)
    })
    dispatchKey(editor(), 'x')
    act(() => editor().dispatchEvent(new Event('input', { bubbles: true })))

    expect(onDocChange).toHaveBeenCalledWith(
      { nodes: [{ type: 'text', text: 'first line\nsecond line' }] },
      { nodeIndex: 0, offset: 'first line\nsecond'.length }
    )
  })

  it('maps a multiline caret after an owned chip to the logical Composer node', () => {
    const onDocChange = vi.fn()
    renderEditor({
      doc: {
        nodes: [
          { type: 'text', text: 'first ' },
          { type: 'skill', id: 'analysis', name: 'analysis' },
          { type: 'text', text: 'second line' }
        ]
      },
      onDocChange
    })
    const root = editor()
    const firstLine = document.createElement('div')
    firstLine.append('first ')
    const skill = document.createElement('span')
    skill.setAttribute('contenteditable', 'false')
    skill.setAttribute('data-mention-type', 'skill')
    skill.setAttribute('data-skill-id', 'analysis')
    skill.textContent = '/analysis'
    firstLine.append(skill)
    const secondLine = document.createElement('div')
    secondLine.textContent = 'second line'
    root.replaceChildren(firstLine, secondLine)

    act(() => setCaret(secondLine.firstChild!, 'second'.length))
    dispatchKey(root, 'x')
    act(() => root.dispatchEvent(new Event('input', { bubbles: true })))

    expect(onDocChange).toHaveBeenCalledWith(
      {
        nodes: [
          { type: 'text', text: 'first ' },
          { type: 'skill', id: 'analysis', name: 'analysis' },
          { type: 'text', text: '\nsecond line' }
        ]
      },
      { nodeIndex: 2, offset: '\nsecond'.length }
    )
  })

  it('captures the selection start before replacing selected Composer text', () => {
    const onDocChange = vi.fn()
    renderEditor({ doc: { nodes: [{ type: 'text', text: 'hello' }] }, onDocChange })
    const text = editor().firstChild as Text
    const range = document.createRange()
    range.setStart(text, 1)
    range.setEnd(text, 4)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)

    dispatchKey(editor(), 'x')
    act(() => {
      editor().textContent = 'hXo'
      editor().dispatchEvent(new Event('input', { bubbles: true }))
    })

    expect(onDocChange).toHaveBeenCalledWith(
      { nodes: [{ type: 'text', text: 'hXo' }] },
      { nodeIndex: 0, offset: 1 }
    )
  })

  it('submits on Enter without shift and not on Shift+Enter', () => {
    const onSubmit = vi.fn()
    renderEditor({ onSubmit })

    dispatchKey(editor(), 'Enter', { shiftKey: true })
    expect(onSubmit).not.toHaveBeenCalled()

    dispatchKey(editor(), 'Enter')
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('does not submit while an IME composition is active', () => {
    const onSubmit = vi.fn()
    renderEditor({ onSubmit })

    act(() => {
      editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    })
    dispatchKey(editor(), 'Enter')
    expect(onSubmit).not.toHaveBeenCalled()

    // Ending composition restores Enter-to-submit.
    act(() => {
      editor().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    })
    dispatchKey(editor(), 'Enter')
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it.each([
    { boundary: 'before compositionstart', native: { isComposing: true } },
    { boundary: 'after compositionend', native: { isComposing: true } },
    { boundary: 'after compositionend with keyCode 229', native: { keyCode: 229 } }
  ])('leaves Enter to the IME $boundary', ({ boundary, native }) => {
    const onSubmit = vi.fn()
    renderEditor({ onSubmit })
    if (boundary.startsWith('after')) {
      act(() => {
        editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
        editor().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
      })
    }
    const enter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
      ...native
    })
    act(() => editor().dispatchEvent(enter))
    expect(onSubmit).not.toHaveBeenCalled()
    expect(enter.defaultPrevented).toBe(false)

    dispatchKey(editor(), 'Enter')
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('emits one undoable document edit for an IME composition', () => {
    const onDocChange = vi.fn()
    renderEditor({ onDocChange })
    setCaret(editor(), 0)

    act(() => {
      editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      editor().textContent = 'n'
      editor().dispatchEvent(new Event('input', { bubbles: true }))
      editor().textContent = '你'
      editor().dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(onDocChange).not.toHaveBeenCalled()

    act(() => {
      editor().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    })
    expect(onDocChange).toHaveBeenCalledOnce()
    expect(onDocChange).toHaveBeenCalledWith(
      { nodes: [{ type: 'text', text: '你' }] },
      { nodeIndex: 0, offset: 0 }
    )
  })

  it('recovers Enter-to-send and full text sync when compositionstart is orphaned before paste, non-composing input, blur, or submit flush', () => {
    let latestDoc: ComposerDoc = emptyDoc
    const onDocChange = vi.fn((next: ComposerDoc) => {
      latestDoc = next
    })
    const onSubmit = vi.fn()
    const handleRef: { current: ComposerEditorHandle | null } = { current: null }
    renderEditor({ editorHandleRef: handleRef, doc: latestDoc, onDocChange, onSubmit })
    setCaret(editor(), 0)

    // 1. Orphaned compositionstart followed by non-composing InputEvent heals composition state.
    act(() => {
      editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      editor().textContent = '“Notebook/连接器执行目前处于停止状态”是什么原因'
      editor().dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          inputType: 'insertText',
          isComposing: false,
          data: '是什么原因'
        })
      )
    })
    expect(latestDoc).toEqual({
      nodes: [{ type: 'text', text: '“Notebook/连接器执行目前处于停止状态”是什么原因' }]
    })
    const enterAfterInput = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true
    })
    act(() => editor().dispatchEvent(enterAfterInput))
    expect(enterAfterInput.defaultPrevented).toBe(true)
    expect(onSubmit).toHaveBeenCalledTimes(1)

    // 2. Orphaned compositionstart healed by blur flushes DOM edits and restores placeholder when cleared.
    onSubmit.mockClear()
    renderEditor({ editorHandleRef: handleRef, doc: emptyDoc, onDocChange, onSubmit })
    act(() => {
      editor().focus()
      editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      editor().textContent = '待发送内容'
      editor().blur()
    })
    expect(latestDoc).toEqual({ nodes: [{ type: 'text', text: '待发送内容' }] })

    // 3. Clicking Send before compositionend flushes live DOM through editorHandleRef without truncation.
    renderEditor({
      editorHandleRef: handleRef,
      doc: { nodes: [{ type: 'text', text: '“Notebook/连接器执行目前处于停止状态' }] },
      onDocChange,
      onSubmit
    })
    act(() => {
      editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      editor().textContent = '“Notebook/连接器执行目前处于停止状态”是什么原因'
    })
    let flushed: ComposerDoc | undefined
    act(() => {
      flushed = handleRef.current?.flush()
    })
    expect(flushed).toEqual({
      nodes: [{ type: 'text', text: '“Notebook/连接器执行目前处于停止状态”是什么原因' }]
    })
    expect(latestDoc).toEqual(flushed)

    // 4. Clearing doc or disabling resets orphaned composition so placeholder returns and Enter works.
    act(() => {
      editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    })
    renderEditor({
      editorHandleRef: handleRef,
      doc: emptyDoc,
      disabled: true,
      onDocChange,
      onSubmit
    })
    renderEditor({
      editorHandleRef: handleRef,
      doc: emptyDoc,
      disabled: false,
      onDocChange,
      onSubmit
    })
    expect(container.textContent).toContain('Ask anything')
    dispatchKey(editor(), 'Enter')
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('enters history with ArrowUp only from a collapsed caret at the logical start', () => {
    const onNavigateHistory = vi.fn(() => true)
    renderEditor({
      doc: { nodes: [{ type: 'text', text: 'scratch' }] },
      onNavigateHistory
    })
    const text = editor().firstChild as Text

    setCaret(text, 4)
    dispatchKey(editor(), 'ArrowUp')
    expect(onNavigateHistory).not.toHaveBeenCalled()

    setCaret(text, 0)
    const arrow = new KeyboardEvent('keydown', {
      key: 'ArrowUp',
      bubbles: true,
      cancelable: true
    })
    act(() => editor().dispatchEvent(arrow))
    expect(onNavigateHistory).toHaveBeenCalledWith('previous')
    expect(arrow.defaultPrevented).toBe(true)
  })

  it('enters history from an empty editor but not from after a mention chip', () => {
    const onNavigateHistory = vi.fn(() => true)
    renderEditor({ doc: emptyDoc, onNavigateHistory })
    setCaret(editor(), 0)
    dispatchKey(editor(), 'ArrowUp')
    expect(onNavigateHistory).toHaveBeenCalledOnce()

    onNavigateHistory.mockClear()
    renderEditor({
      doc: { nodes: [{ type: 'skill', id: 'lit', name: 'Literature' }] },
      onNavigateHistory
    })
    setCaret(editor(), 1)
    dispatchKey(editor(), 'ArrowUp')
    expect(onNavigateHistory).not.toHaveBeenCalled()
  })

  it('uses both arrows while browsing, but leaves modifier arrows and selections alone', () => {
    const onNavigateHistory = vi.fn(() => true)
    renderEditor({
      doc: { nodes: [{ type: 'text', text: 'history' }] },
      isHistoryBrowsing: true,
      onNavigateHistory
    })
    const text = editor().firstChild as Text

    setCaret(text, text.length)
    dispatchKey(editor(), 'ArrowDown')
    expect(onNavigateHistory).toHaveBeenLastCalledWith('next')

    dispatchKey(editor(), 'ArrowUp', { metaKey: true })
    expect(onNavigateHistory).toHaveBeenCalledTimes(1)

    const range = document.createRange()
    range.setStart(text, 0)
    range.setEnd(text, 2)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
    dispatchKey(editor(), 'ArrowUp')
    expect(onNavigateHistory).toHaveBeenCalledTimes(1)

    setCaret(text, 0)
    dispatchKey(editor(), 'ArrowUp', { isComposing: true })
    expect(onNavigateHistory).toHaveBeenCalledTimes(1)

    act(() => {
      editor().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    })
    setCaret(text, 0)
    dispatchKey(editor(), 'ArrowUp')
    expect(onNavigateHistory).toHaveBeenCalledTimes(1)
  })

  it('moves the caret to the end after applying a recalled history doc', () => {
    const onNavigateHistory = vi.fn(() => true)
    renderEditor({
      doc: { nodes: [{ type: 'text', text: 'scratch' }] },
      onNavigateHistory
    })
    setCaret(editor().firstChild as Text, 0)
    dispatchKey(editor(), 'ArrowUp')

    renderEditor({
      doc: { nodes: [{ type: 'text', text: 'recalled' }] },
      isHistoryBrowsing: true,
      historyStatus: 'History item 1 of 1',
      onNavigateHistory
    })

    const selection = window.getSelection()
    expect(document.activeElement).toBe(editor())
    expect(selection?.anchorNode).toBe(editor())
    expect(selection?.anchorOffset).toBe(editor().childNodes.length)
    expect(document.querySelector('[role="status"]')?.textContent).toBe('History item 1 of 1')
    expect(editor().getAttribute('aria-describedby')).toBeTruthy()
  })

  it('focuses the end of a restored draft when requested', () => {
    renderEditor({ focusRequest: 'session-b' })
    renderEditor({
      doc: { nodes: [{ type: 'text', text: 'restored draft' }] },
      focusRequest: 'session-b'
    })

    const selection = window.getSelection()
    expect(document.activeElement).toBe(editor())
    expect(selection?.anchorNode).toBe(editor())
    expect(selection?.anchorOffset).toBe(editor().childNodes.length)
  })

  it('forwards paste to onPaste and inserts clipboard text as plain text', () => {
    const onPaste = vi.fn()
    const onDocChange = vi.fn()
    renderEditor({ onPaste, onDocChange })

    // Place the caret inside the editor so the plain-text insertion has a target range.
    editor().appendChild(document.createTextNode(''))
    setCaret(editor().firstChild as Node, 0)

    const clipboardData = { getData: (type: string) => (type === 'text/plain' ? 'pasted' : '') }
    act(() => {
      const event = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
        clipboardData: unknown
      }
      event.clipboardData = clipboardData
      editor().dispatchEvent(event)
    })

    expect(onPaste).toHaveBeenCalledTimes(1)
    expect(editor().textContent).toContain('pasted')
    expect(onDocChange).toHaveBeenCalledWith(
      { nodes: [{ type: 'text', text: 'pasted' }] },
      { nodeIndex: 0, offset: 0 }
    )
  })

  it('replaces the active selection with a long-paste anchor at the exact document position', () => {
    const onDocChange = vi.fn()
    const onLongTextPaste = vi.fn()
    renderEditor({
      doc: { nodes: [{ type: 'text', text: 'before SELECT after' }] },
      onDocChange,
      onLongTextPaste
    })
    const textNode = editor().firstChild as Text
    const range = document.createRange()
    range.setStart(textNode, 'before '.length)
    range.setEnd(textNode, 'before SELECT'.length)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
    const payload = 'x'.repeat(LONG_PASTE_CHARACTER_THRESHOLD + 1)

    act(() => {
      const event = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
        clipboardData: unknown
      }
      event.clipboardData = {
        files: [],
        getData: (type: string) => (type === 'text/plain' ? payload : '')
      }
      editor().dispatchEvent(event)
    })

    expect(onDocChange).not.toHaveBeenCalled()
    const [nextDoc, node, caret] = onLongTextPaste.mock.calls[0] as [
      ComposerDoc,
      ComposerPastedTextNode,
      { nodeIndex: number; offset: number }
    ]
    expect(node).toMatchObject({ type: 'pasted-text', text: payload })
    expect(nextDoc).toEqual({
      nodes: [{ type: 'text', text: 'before ' }, node, { type: 'text', text: ' after' }]
    })
    expect(caret).toEqual({ nodeIndex: 0, offset: 'before '.length })
    expect(editor().textContent).not.toContain(payload)
  })

  it('does not stage a long paste when the selection is outside the editor', () => {
    const onLongTextPaste = vi.fn()
    renderEditor({ onLongTextPaste })
    const outside = document.createTextNode('outside')
    document.body.appendChild(outside)
    setCaret(outside, outside.textContent?.length ?? 0)
    const payload = 'x'.repeat(LONG_PASTE_CHARACTER_THRESHOLD + 1)

    act(() => {
      const event = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
        clipboardData: unknown
      }
      event.clipboardData = {
        files: [],
        getData: (type: string) => (type === 'text/plain' ? payload : '')
      }
      editor().dispatchEvent(event)
    })

    expect(onLongTextPaste).not.toHaveBeenCalled()
    expect(outside.textContent).toBe('outside')
    expect(editor().querySelector('[data-composer-node-type="pasted-text"]')).toBeNull()
  })

  it('does not serialize a split trailing caret marker after another long paste', () => {
    const onLongTextPaste = vi.fn()
    const firstPaste = { type: 'pasted-text' as const, id: 'paste-1', text: 'first payload' }
    renderEditor({
      doc: { nodes: [firstPaste] },
      onLongTextPaste,
      focusRequest: 'session-a'
    })
    const payload = 'x'.repeat(LONG_PASTE_CHARACTER_THRESHOLD + 1)

    act(() => {
      const event = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
        clipboardData: unknown
      }
      event.clipboardData = {
        files: [],
        getData: (type: string) => (type === 'text/plain' ? payload : '')
      }
      editor().dispatchEvent(event)
    })

    const [nextDoc, secondPaste] = onLongTextPaste.mock.calls[0] as [
      ComposerDoc,
      ComposerPastedTextNode
    ]
    expect(nextDoc.nodes).toEqual([firstPaste, secondPaste])
    expect(nextDoc.nodes).not.toContainEqual({ type: 'text', text: '\u2060' })
  })

  it('copies pasted-text markers as fresh independent anchors when pasted in the composer', () => {
    renderEditor({
      doc: {
        nodes: [
          { type: 'text', text: 'before ' },
          { type: 'pasted-text', id: 'paste-a', text: 'alpha' },
          { type: 'text', text: ' middle ' },
          { type: 'pasted-text', id: 'paste-b', text: 'bravo' },
          { type: 'text', text: ' after' }
        ]
      }
    })
    const range = document.createRange()
    range.selectNodeContents(editor())
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
    const clipboard = new Map<string, string>()
    const copy = new Event('copy', { bubbles: true, cancelable: true })
    Object.defineProperty(copy, 'clipboardData', {
      value: { setData: (type: string, value: string) => clipboard.set(type, value) }
    })

    act(() => editor().dispatchEvent(copy))

    expect(copy.defaultPrevented).toBe(true)
    expect(clipboard.get('text/plain')).toBe('before alpha middle bravo after')
    expect(clipboard.get('application/x-open-science-composer-fragment')).not.toContain('paste-a')

    const onLongTextPaste = vi.fn()
    renderEditor({ onLongTextPaste })
    setCaret(editor(), 0)
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', {
      value: {
        files: [],
        getData: (type: string) => clipboard.get(type) ?? ''
      }
    })
    act(() => editor().dispatchEvent(paste))

    const [nextDoc, staged] = onLongTextPaste.mock.calls[0] as [
      ComposerDoc,
      ComposerPastedTextNode[]
    ]
    expect(staged).toHaveLength(2)
    expect(staged.map((node) => node.id)).not.toContain('paste-a')
    expect(staged.map((node) => node.id)).not.toContain('paste-b')
    expect(staged.map((node) => node.text)).toEqual(['alpha', 'bravo'])
    expect(nextDoc.nodes).toEqual([
      { type: 'text', text: 'before ' },
      staged[0],
      { type: 'text', text: ' middle ' },
      staged[1],
      { type: 'text', text: ' after' }
    ])
    expect(editor().textContent).not.toContain('alpha')
    expect(editor().textContent).not.toContain('bravo')
  })

  it('cuts a focused pasted-text marker with its full payload', () => {
    const onDocChange = vi.fn()
    renderEditor({
      doc: {
        nodes: [
          { type: 'text', text: 'before ' },
          { type: 'pasted-text', id: 'paste-a', text: 'full payload' },
          { type: 'text', text: ' after' }
        ]
      },
      onDocChange
    })
    const marker = editor().querySelector<HTMLElement>('[data-pasted-text-id="paste-a"]')!
    setCaret(editor(), 1)
    const clipboard = new Map<string, string>()
    const cut = new Event('cut', { bubbles: true, cancelable: true })
    Object.defineProperty(cut, 'clipboardData', {
      value: { setData: (type: string, value: string) => clipboard.set(type, value) }
    })

    act(() => marker.dispatchEvent(cut))

    expect(cut.defaultPrevented).toBe(true)
    expect(clipboard.get('text/plain')).toBe('full payload')
    expect(clipboard.get('application/x-open-science-composer-fragment')).toContain('full payload')
    expect(onDocChange).toHaveBeenCalledWith(
      { nodes: [{ type: 'text', text: 'before  after' }] },
      { nodeIndex: 1, offset: 0 }
    )
  })

  it('routes Cmd+Z only through Composer undo, including after its history is empty', () => {
    const onUndo = vi.fn(() => true)
    renderEditor({ onUndo })
    const handled = new KeyboardEvent('keydown', {
      key: 'z',
      metaKey: true,
      bubbles: true,
      cancelable: true
    })
    act(() => editor().dispatchEvent(handled))
    expect(handled.defaultPrevented).toBe(true)
    expect(onUndo).toHaveBeenCalledOnce()

    onUndo.mockReturnValue(false)
    const native = new KeyboardEvent('keydown', {
      key: 'z',
      metaKey: true,
      bubbles: true,
      cancelable: true
    })
    act(() => editor().dispatchEvent(native))
    expect(native.defaultPrevented).toBe(true)
    expect(onUndo).toHaveBeenCalledTimes(2)
  })

  it('routes Cmd+Shift+Z and Ctrl+Shift+Z only through Composer redo', () => {
    const onRedo = vi.fn(() => true)
    renderEditor({ onRedo })

    for (const [index, modifier] of [{ metaKey: true }, { ctrlKey: true }].entries()) {
      if (index === 1) onRedo.mockReturnValue(false)
      const handled = new KeyboardEvent('keydown', {
        key: 'z',
        shiftKey: true,
        ...modifier,
        bubbles: true,
        cancelable: true
      })
      act(() => editor().dispatchEvent(handled))
      expect(handled.defaultPrevented).toBe(true)
    }

    expect(onRedo).toHaveBeenCalledTimes(2)
  })

  it('places the caret immediately after restored pasted text', () => {
    renderEditor({
      doc: {
        nodes: [
          { type: 'text', text: 'before ' },
          { type: 'pasted-text', id: 'paste-1', text: 'payload' },
          { type: 'text', text: ' after' }
        ]
      }
    })

    renderEditor({
      doc: { nodes: [{ type: 'text', text: 'before payload after' }] },
      caretRequest: { key: 1, position: { nodeIndex: 0, offset: 'before payload'.length } }
    })

    expect(document.activeElement).toBe(editor())
    expect(window.getSelection()?.anchorNode).toBe(editor().firstChild)
    expect(window.getSelection()?.anchorOffset).toBe('before payload'.length)
  })

  it('keeps pasted "/name" text as plain text, never a functional skill chip', () => {
    const onDocChange = vi.fn()
    renderEditor({ onDocChange })
    editor().appendChild(document.createTextNode(''))
    setCaret(editor().firstChild as Node, 0)

    const clipboardData = {
      getData: (type: string) => (type === 'text/plain' ? '/Literature' : '')
    }
    act(() => {
      const event = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
        clipboardData: unknown
      }
      event.clipboardData = clipboardData
      editor().dispatchEvent(event)
    })

    // No chip is created; the doc holds only a text node, so it carries no skill id.
    expect(editor().querySelector('[data-skill-id]')).toBeNull()
    expect(onDocChange).toHaveBeenLastCalledWith(
      { nodes: [{ type: 'text', text: '/Literature' }] },
      { nodeIndex: 0, offset: 0 }
    )
  })

  it('inserts a skill chip when a suggestion is chosen from the popup', () => {
    const onDocChange = vi.fn()
    renderEditor({ onDocChange })

    // Simulate typing "/lit": place the token in the DOM and the caret at its end, then let the
    // mention hook read the live selection via an input event.
    const textNode = document.createTextNode('/lit')
    editor().appendChild(textNode)
    setCaret(textNode, 4)
    act(() => {
      editor().dispatchEvent(new Event('input', { bubbles: true }))
    })

    // The popup opens for the query.
    const listbox = document.body.querySelector('[role="listbox"]')
    expect(listbox).not.toBeNull()

    // Enter selects the first match; the editor swaps the token for a chip and re-emits the doc.
    dispatchKey(document, 'Enter')

    const chip = editor().querySelector('[data-skill-id]')
    expect(chip).not.toBeNull()
    expect(chip?.getAttribute('data-skill-id')).toBe('lit')

    const lastCall = onDocChange.mock.calls.at(-1)?.[0] as ComposerDoc
    expect(lastCall.nodes.some((node) => node.type === 'skill' && node.id === 'lit')).toBe(true)
    expect(onDocChange.mock.calls.at(-1)?.[1]).toEqual({ nodeIndex: 0, offset: 4 })
  })

  it('exposes the active skill suggestion from the focused editor', () => {
    renderEditor()

    const textNode = document.createTextNode('/')
    editor().appendChild(textNode)
    setCaret(textNode, 1)
    act(() => {
      editor().dispatchEvent(new Event('input', { bubbles: true }))
    })

    const listbox = document.body.querySelector<HTMLElement>('[role="listbox"]')
    const options = document.body.querySelectorAll<HTMLElement>('[role="option"]')
    expect(editor().getAttribute('aria-autocomplete')).toBe('list')
    expect(editor().getAttribute('aria-controls')).toBe(listbox?.id)
    expect(editor().getAttribute('aria-activedescendant')).toBe(options[0]?.id)

    dispatchKey(document, 'ArrowDown')

    expect(editor().getAttribute('aria-activedescendant')).toBe(options[1]?.id)

    dispatchKey(document, 'Escape')

    expect(editor().getAttribute('aria-autocomplete')).toBeNull()
    expect(editor().getAttribute('aria-controls')).toBeNull()
    expect(editor().getAttribute('aria-activedescendant')).toBeNull()
  })
  it('deletes the whole chip on Backspace when the caret is right after it', () => {
    const onDocChange = vi.fn()
    renderEditor({
      doc: { nodes: [{ type: 'skill', id: 'lit', name: 'Literature' }] },
      onDocChange
    })

    // Caret at editor offset 1 sits right after the chip (the editor's only child).
    setCaret(editor(), 1)
    dispatchKey(editor(), 'Backspace')

    expect(editor().querySelector('[data-skill-id]')).toBeNull()
    expect(onDocChange).toHaveBeenLastCalledWith(emptyDoc, { nodeIndex: 1, offset: 0 })
  })

  it('suppresses the popup once a skill chip exists (one skill per message)', () => {
    renderEditor({ doc: { nodes: [{ type: 'skill', id: 'lit', name: 'Literature' }] } })

    // Type "/" after the existing chip — the trigger is suppressed, so no popup opens.
    const slash = document.createTextNode('/')
    editor().appendChild(slash)
    setCaret(slash, 1)
    act(() => {
      editor().dispatchEvent(new Event('input', { bubbles: true }))
    })

    expect(document.body.querySelector('[role="listbox"]')).toBeNull()
  })

  it('is not editable and never submits when disabled', () => {
    const onSubmit = vi.fn()
    renderEditor({ onSubmit, disabled: true })

    expect(editor().getAttribute('contenteditable')).toBe('false')
    expect(editor().getAttribute('aria-disabled')).toBe('true')

    dispatchKey(editor(), 'Enter')
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('inserts a green artifact chip when an artifact is chosen from the `@` popup', async () => {
    const onDocChange = vi.fn()
    renderEditor({ onDocChange })

    // Type "@seq": place the token and caret at its end, then let the mention hook read the selection.
    const textNode = document.createTextNode('@seq')
    editor().appendChild(textNode)
    setCaret(textNode, 4)
    act(() => {
      editor().dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flushProjectFiles()

    // The artifact popup opens and shows the matching upload.
    expect(document.body.querySelector('[role="listbox"]')).not.toBeNull()

    // Enter selects the highlighted row; the editor swaps the token for a green artifact chip.
    dispatchKey(document, 'Enter')
    await flushProjectFiles()

    const chip = editor().querySelector('[data-mention-type="artifact"]')
    expect(chip).not.toBeNull()
    expect(chip?.textContent).toBe('@sequence.csv')
    expect(chip?.getAttribute('data-mention-path')).toBe('upload-version:default/session-1/up-1-v1')
    expect(chip?.getAttribute('data-mention-source')).toBe('upload')
    expect(chip?.getAttribute('data-mention-source-file-id')).toBe('up-1')
    expect(chip?.className).toContain('bg-mention-chip')

    const lastCall = onDocChange.mock.calls.at(-1)?.[0] as ComposerDoc
    expect(
      lastCall.nodes.some(
        (node) =>
          node.type === 'artifact' &&
          node.source !== 'linked-folder' &&
          node.id === 'upload:up-1' &&
          node.sourceFileId === 'up-1'
      )
    ).toBe(true)
  })

  it('inserts a Session chip from `#` and navigates by Session id when clicked', () => {
    useSessionStore.setState({
      ...createInitialSessionState(),
      selectedSessionId: 'session-1',
      sessions: [
        createSession({ id: 'session-1', title: 'Current conversation' }),
        createSession({ id: 'session-2', title: 'Prior analysis', updatedAt: 1710000001000 })
      ]
    })
    const onDocChange = vi.fn()
    renderEditor({ onDocChange })

    const textNode = document.createTextNode('#prior')
    editor().appendChild(textNode)
    setCaret(textNode, 6)
    act(() => editor().dispatchEvent(new Event('input', { bubbles: true })))
    dispatchKey(document, 'Enter')

    const chip = editor().querySelector<HTMLElement>('[data-mention-type="session"]')
    expect(chip?.textContent).toBe('#Prior analysis')
    expect(chip?.getAttribute('data-session-id')).toBe('session-2')
    expect(chip?.getAttribute('data-project-id')).toBeNull()
    expect(chip?.getAttribute('data-frame-id')).toBeNull()
    const lastDoc = onDocChange.mock.calls.at(-1)?.[0] as ComposerDoc
    expect(lastDoc.nodes).toContainEqual({
      type: 'session',
      sessionId: 'session-2',
      title: 'Prior analysis'
    })

    act(() => chip?.click())
    expect(useSessionStore.getState().selectedSessionId).toBe('session-2')
  })

  it('exposes the active artifact suggestion from the focused editor', async () => {
    renderEditor()

    const textNode = document.createTextNode('@')
    editor().appendChild(textNode)
    setCaret(textNode, 1)
    act(() => {
      editor().dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flushProjectFiles()

    const listbox = document.body.querySelector<HTMLElement>('[role="listbox"]')
    const options = document.body.querySelectorAll<HTMLElement>('[role="option"]')
    expect(editor().getAttribute('aria-autocomplete')).toBe('list')
    expect(editor().getAttribute('aria-controls')).toBe(listbox?.id)
    expect(editor().getAttribute('aria-activedescendant')).toBe(options[0]?.id)

    dispatchKey(document, 'ArrowDown')

    expect(editor().getAttribute('aria-activedescendant')).toBe(options[1]?.id)
  })
  it('allows multiple artifact chips in one message', async () => {
    const onDocChange = vi.fn()
    renderEditor({
      doc: {
        nodes: [
          {
            type: 'artifact',
            id: 'up-1',
            name: 'sequence.csv',
            path: '/uploads/session-1/sequence.csv',
            source: 'upload'
          }
        ]
      },
      onDocChange
    })

    // Type "@rep" after the existing chip and select the generated artifact.
    const textNode = document.createTextNode('@rep')
    editor().appendChild(textNode)
    setCaret(textNode, 4)
    act(() => {
      editor().dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flushProjectFiles()
    dispatchKey(document, 'Enter')
    await flushProjectFiles()

    const chips = editor().querySelectorAll('[data-mention-type="artifact"]')
    expect(chips).toHaveLength(2)
    expect(chips[1]?.getAttribute('data-mention-path')).toBe(
      'artifact-version:default/session-1/art-1/art-1-v1'
    )
  })

  it('suppresses the `@` popup once the artifact mention cap is reached', () => {
    const cappedNodes = Array.from({ length: 10 }, (_, index) => ({
      type: 'artifact' as const,
      id: `art-${index}`,
      name: `file-${index}.csv`,
      path: `/workspace/file-${index}.csv`,
      source: 'artifact' as const
    }))
    renderEditor({ doc: { nodes: cappedNodes } })

    // Type "@" after the ten chips — the trigger is suppressed, so no popup opens.
    const at = document.createTextNode('@')
    editor().appendChild(at)
    setCaret(at, 1)
    act(() => {
      editor().dispatchEvent(new Event('input', { bubbles: true }))
    })

    expect(document.body.querySelector('[role="listbox"]')).toBeNull()
  })

  it('deletes the whole artifact chip on Backspace when the caret is right after it', () => {
    const onDocChange = vi.fn()
    renderEditor({
      doc: {
        nodes: [
          {
            type: 'artifact',
            id: 'up-1',
            name: 'sequence.csv',
            path: '/uploads/session-1/sequence.csv',
            source: 'upload'
          }
        ]
      },
      onDocChange
    })

    // Caret at editor offset 1 sits right after the chip (the editor's only child).
    setCaret(editor(), 1)
    dispatchKey(editor(), 'Backspace')

    expect(editor().querySelector('[data-mention-type="artifact"]')).toBeNull()
    expect(onDocChange).toHaveBeenLastCalledWith(emptyDoc, { nodeIndex: 1, offset: 0 })
  })

  it('opens a linked-folder chip in the preview workbench on click', () => {
    useGrantedFoldersStore.setState({
      ...createInitialGrantedFoldersState(),
      roots: [{ id: 'root-1', path: '/Users/roxi/data', name: 'data', access: 'ro' }],
      loaded: true
    })
    renderEditor({
      doc: {
        nodes: [
          {
            type: 'artifact',
            id: 'linked-1',
            name: 'study.csv',
            source: 'linked-folder',
            rootId: 'root-1',
            relativePath: 'study.csv'
          }
        ]
      }
    })

    const chip = editor().querySelector<HTMLElement>('[data-mention-source="linked-folder"]')
    act(() => chip?.click())

    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe(
      'local:/Users/roxi/data/study.csv'
    )
  })

  it('keeps a linked-folder chip inert on click when its root is revoked', () => {
    renderEditor({
      doc: {
        nodes: [
          {
            type: 'artifact',
            id: 'linked-1',
            name: 'study.csv',
            source: 'linked-folder',
            rootId: 'root-1',
            relativePath: 'study.csv'
          }
        ]
      }
    })

    const chip = editor().querySelector<HTMLElement>('[data-mention-source="linked-folder"]')
    act(() => chip?.click())

    expect(usePreviewWorkbenchStore.getState().items).toEqual([])
  })

  it.each(pickerProjectFiles)(
    'opens a pasted $source reference before a target Session exists',
    async (file) => {
      renderEditor()
      editor().focus()
      setCaret(editor(), 0)
      const part = {
        type: 'artifact',
        id: file.id,
        sourceFileId: file.sourceFileId,
        versionId: file.sourceVersionId,
        source: file.source,
        name: file.name,
        path: file.path,
        mimeType: file.mimeType
      }
      const carrier = document.createElement('span')
      carrier.setAttribute(
        'data-open-science-message',
        JSON.stringify({
          version: 1,
          origin: location.origin,
          projectId: 'default',
          parts: [part]
        })
      )
      const paste = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(paste, 'clipboardData', {
        value: {
          getData: (type: string) => (type === 'text/html' ? carrier.outerHTML : `@${file.name}`)
        }
      })
      act(() => editor().dispatchEvent(paste))
      const chip = editor().querySelector<HTMLElement>('[data-mention-type="artifact"]')
      expect(chip).not.toBeNull()
      await act(async () => chip!.click())
      expect(usePreviewWorkbenchStore.getState().panelState).toBe('open')
      expect(usePreviewWorkbenchStore.getState().items[0]).toMatchObject({
        projectId: 'default',
        sessionId: 'session-1',
        managedFileId: file.sourceFileId,
        path: file.path,
        name: file.name
      })
    }
  )

  it('opens an upload mention chip in the preview workbench on click through the shared preview surface', async () => {
    renderEditor({
      mentionPreviewContext: { sessionId: 'session-1', projectId: 'default' },
      doc: {
        nodes: [
          {
            type: 'artifact',
            id: 'up-1',
            name: 'sequence.csv',
            path: 'upload-version:default/session-1/up-1-v1',
            source: 'upload'
          }
        ]
      }
    })

    const chip = editor().querySelector<HTMLElement>('[data-mention-source="upload"]')
    await act(async () => {
      chip?.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('up-1')
  })

  it('opens the preview surface to handle unreadable files without a silent probe', async () => {
    ;(
      window as unknown as { api: { uploads: { readPreview: ReturnType<typeof vi.fn> } } }
    ).api.uploads.readPreview.mockRejectedValueOnce(new Error('gone'))
    renderEditor({
      mentionPreviewContext: { sessionId: 'session-1', projectId: 'default' },
      doc: {
        nodes: [
          {
            type: 'artifact',
            id: 'up-1',
            name: 'sequence.csv',
            path: 'upload-version:default/session-1/up-1-v1',
            source: 'upload'
          }
        ]
      }
    })

    const chip = editor().querySelector<HTMLElement>('[data-mention-source="upload"]')
    await act(async () => {
      chip?.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(window.api.uploads.readPreview).not.toHaveBeenCalled()
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('up-1')
  })

  it('opens a Literature PDF mention without probing Upload or Artifact storage', () => {
    const ownerPreview = vi.fn()
    renderEditor({
      onPreviewMentionArtifact: ownerPreview,
      mentionPreviewContext: { sessionId: 'session-1', projectId: 'default' },
      doc: {
        nodes: [
          {
            type: 'artifact',
            id: 'literature-item-1',
            name: 'Corrective Retrieval Augmented Generation',
            path: 'literature-attachment-version:literature-version-1',
            source: 'literature',
            mimeType: 'application/pdf',
            versionId: 'literature-version-1'
          }
        ]
      }
    })

    const chip = editor().querySelector<HTMLElement>('[data-mention-source="literature"]')
    act(() => chip?.click())

    expect(window.api.uploads.readPreview).not.toHaveBeenCalled()
    expect(window.api.artifacts.readPreview).not.toHaveBeenCalled()
    expect(ownerPreview).not.toHaveBeenCalled()
    expect(usePreviewWorkbenchStore.getState().activeItemId).toBe('literature-item-1')
    expect(usePreviewWorkbenchStore.getState().items[0]).toMatchObject({
      sessionId: '__literature__',
      source: 'literature',
      path: 'literature-attachment-version:literature-version-1',
      format: 'pdf'
    })
  })
})

describe('structured message paste', () => {
  const fragment = [{ type: 'skill' as const, id: 'lit', name: 'Literature' }]
  const pasteSkill = (): void => {
    const element = document.createElement('span')
    element.setAttribute(
      'data-open-science-message',
      JSON.stringify({
        version: 1,
        origin: location.origin,
        projectId: 'default',
        parts: fragment
      })
    )
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', {
      value: {
        files: [],
        getData: (type: string) => (type === 'text/html' ? element.outerHTML : '/Literature')
      }
    })
    act(() => {
      editor().dispatchEvent(paste)
    })
  }
  const selectContents = (): void => {
    editor().focus()
    const range = document.createRange()
    range.selectNodeContents(editor())
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
  }

  it('preserves the selection while the Skill catalog loads, then restores the Skill on retry', async () => {
    const loadSkills = vi.fn(async () => {
      useSettingsStore.setState({ skillsLoaded: true, skills: seedSkills })
    })
    useSettingsStore.setState({ skillsLoaded: false, skills: [], loadSkills })
    const onDocChange = vi.fn()
    renderEditor({ doc: { nodes: [{ type: 'text', text: 'keep this' }] }, onDocChange })
    selectContents()
    await act(async () => {
      pasteSkill()
    })
    expect(editor().textContent).toBe('keep this')
    expect(onDocChange).not.toHaveBeenCalled()
    expect(loadSkills).toHaveBeenCalledOnce()
    expect(document.body.textContent).toContain('Skills are loading. Paste again shortly.')
    pasteSkill()
    expect(domToDoc(editor())).toEqual({ nodes: fragment })
    expect(onDocChange).toHaveBeenCalledOnce()
  })

  it('keeps the draft on catalog failure and hides its notice in a different Session', async () => {
    const loadSkills = vi.fn().mockRejectedValue(new Error('offline'))
    useSettingsStore.setState({ skillsLoaded: false, skills: [], loadSkills })
    const doc: ComposerDoc = { nodes: [{ type: 'text', text: 'keep this' }] }
    renderEditor({ doc, mentionPreviewContext: { sessionId: 'first', projectId: 'default' } })
    selectContents()
    await act(async () => {
      pasteSkill()
    })
    expect(editor().textContent).toBe('keep this')
    expect(document.body.textContent).toContain('Could not load Skills. Try pasting again.')
    renderEditor({ doc, mentionPreviewContext: { sessionId: 'second', projectId: 'default' } })
    expect(document.body.textContent).not.toContain('Could not load Skills. Try pasting again.')
  })

  it.each(['different', 'same'] as const)(
    'keeps the existing Skill and reports only a different pasted Skill (%s)',
    (kind) => {
      useSettingsStore.setState({ skillsLoaded: true })
      const existing =
        kind === 'different'
          ? { type: 'skill' as const, id: 'mpnn', name: 'ProteinMPNN' }
          : fragment[0]
      renderEditor({ doc: { nodes: [existing, { type: 'text', text: ' draft ' }] } })
      editor().focus()
      setCaret(editor(), editor().childNodes.length)
      pasteSkill()
      expect(domToDoc(editor()).nodes).toEqual([
        existing,
        { type: 'text', text: ' draft /Literature' }
      ])
      if (kind === 'different')
        expect(document.body.textContent).toContain(
          'ProteinMPNN is still selected. Literature was pasted as text.'
        )
      else expect(document.body.textContent).not.toContain('was pasted as text')
    }
  )

  it('replaces a selected Skill without counting it against the new paste', () => {
    useSettingsStore.setState({ skillsLoaded: true })
    const onDocChange = vi.fn()
    renderEditor({
      doc: { nodes: [{ type: 'skill', id: 'mpnn', name: 'ProteinMPNN' }] },
      onDocChange
    })
    selectContents()
    pasteSkill()
    expect(domToDoc(editor())).toEqual({ nodes: fragment })
    expect(document.body.textContent).not.toContain('was pasted as text')
    expect(onDocChange).toHaveBeenCalledWith(
      { nodes: fragment },
      expect.objectContaining({ nodeIndex: 0 })
    )
  })

  it('preserves surrounding text and inserts at the selected range', () => {
    useSettingsStore.setState({ skillsLoaded: true })
    renderEditor({ doc: { nodes: [{ type: 'text', text: 'before replace after' }] } })
    editor().focus()
    const range = document.createRange()
    range.setStart(editor().firstChild!, 7)
    range.setEnd(editor().firstChild!, 14)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
    pasteSkill()
    expect(domToDoc(editor()).nodes).toEqual([
      { type: 'text', text: 'before ' },
      ...fragment,
      { type: 'text', text: ' after' }
    ])
  })
})
