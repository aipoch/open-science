// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { strToU8, zipSync } from 'fflate'
import { useRef, useState, type ComponentProps } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { PreviewFileItem } from '@/stores/preview-workbench-contract'
import type {
  ManagedFileVersionDescriptor,
  ManagedFileVersionInspectResult
} from '../../../../shared/managed-file-versions'
import {
  ThreadManuscriptSurface,
  type ThreadManuscriptSaveState,
  type ThreadManuscriptSurfaceHandle
} from './ThreadManuscriptSurface'
import type { ManuscriptProposal } from './previews/manuscript/manuscript-proposal'

vi.mock('./previews/manuscript/docx-import', () => ({
  docxToMarkdown: vi.fn().mockResolvedValue('# Word\n')
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

const version = {
  id: 'artifact-v1',
  source: 'artifact' as const,
  fileId: 'artifact-file-1',
  versionNumber: 1,
  displayName: 'Draft.md',
  originKind: 'agent_generated' as const,
  basedOnVersionId: null,
  contentType: 'text/markdown',
  sizeBytes: 9,
  checksum: 'checksum-v1',
  createdAt: '2026-11-27T00:00:00.000Z'
}

const inspect: ManagedFileVersionInspectResult = {
  source: 'artifact',
  projectId: 'project-1',
  fileId: 'artifact-file-1',
  sessionId: 'session-1',
  displayName: 'Draft.md',
  headVersionId: version.id,
  selectedVersionId: version.id,
  versions: [version],
  canEdit: true,
  canDiff: false,
  text: '# Source\n',
  textFormat: { hasUtf8Bom: false, newline: 'lf', hasTrailingNewline: true }
}

const item: PreviewFileItem = {
  id: 'artifact-file-1',
  projectId: 'project-1',
  sessionId: 'session-1',
  type: 'file',
  source: 'artifact',
  fromThreadArtifact: true,
  artifactId: 'artifact-file-1',
  managedFileId: 'artifact-file-1',
  title: 'Draft.md',
  name: 'Draft.md',
  path: 'artifact-version:project-1/session-1/artifact-file-1/artifact-v1',
  format: 'markdown'
}

const createdVersion: ManagedFileVersionDescriptor = {
  ...version,
  id: 'artifact-v2',
  versionNumber: 2,
  basedOnVersionId: version.id,
  originKind: 'user_edit'
}

const docxItem: PreviewFileItem = {
  ...item,
  id: 'artifact-docx-1',
  artifactId: 'artifact-docx-1',
  managedFileId: 'artifact-docx-1',
  title: 'Draft.docx',
  name: 'Draft.docx',
  path: 'artifact-version:project-1/session-1/artifact-docx-1/artifact-v1',
  format: 'word'
}

const docxInspect: ManagedFileVersionInspectResult = {
  ...inspect,
  displayName: 'Draft.docx',
  canEdit: false,
  unavailableReason: 'NOT_EDITABLE_EXTENSION',
  text: undefined
}

const docxBytes = zipSync({
  '[Content_Types].xml': strToU8('<Types/>'),
  'word/document.xml': strToU8(
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:body><w:p><w:r><w:t>Word source</w:t></w:r></w:p></w:body></w:document>'
  )
})

// The preview header owns the save controls in the application; this harness supplies the same
// imperative boundary without turning the editor itself back into a save toolbar.
const SurfaceHarness = (
  props: ComponentProps<typeof ThreadManuscriptSurface>
): React.JSX.Element => {
  const ref = useRef<ThreadManuscriptSurfaceHandle>(null)
  const [state, setState] = useState<ThreadManuscriptSaveState>()
  return (
    <>
      <button type="button" onClick={() => void ref.current?.save()}>
        Save changes
      </button>
      <button type="button" onClick={() => void ref.current?.saveAsDocx()}>
        Save
      </button>
      {state?.saveError ? <span role="alert">{state.saveError}</span> : null}
      {state?.hasConflict ? (
        <button type="button" onClick={() => ref.current?.viewLatest()}>
          View latest version
        </button>
      ) : null}
      <ThreadManuscriptSurface {...props} ref={ref} onSaveStateChange={setState} />
    </>
  )
}

const setup = (overrides?: {
  save?: typeof window.api.managedFileVersions.saveTextEdit
  onSaved?: (version: ManagedFileVersionDescriptor) => void
  onConflict?: (version: ManagedFileVersionDescriptor) => void
  proposal?: ManuscriptProposal
  onDismissProposal?: (proposalId: string) => void
  item?: PreviewFileItem
  inspect?: ManagedFileVersionInspectResult
}): ReturnType<typeof render> & { onDirtyChange: ReturnType<typeof vi.fn> } => {
  const onDirtyChange = vi.fn()
  window.api.managedFileVersions.saveTextEdit =
    overrides?.save ??
    vi.fn().mockResolvedValue({
      ok: true,
      value: {
        kind: 'created',
        version: createdVersion,
        headVersionId: createdVersion.id,
        replayed: false
      }
    })
  const view = render(
    <SurfaceHarness
      item={overrides?.item ?? item}
      projectId="project-1"
      managedInspect={overrides?.inspect ?? inspect}
      onDirtyChange={onDirtyChange}
      onSaved={overrides?.onSaved}
      onConflict={overrides?.onConflict}
      proposal={overrides?.proposal}
      onDismissProposal={overrides?.onDismissProposal}
    />
  )
  return { ...view, onDirtyChange }
}

const edit = async (text: string): Promise<void> => {
  const editor = await screen.findByRole('textbox', { name: 'Draft.md' })
  editor.firstElementChild!.textContent = text
  fireEvent.input(editor, { inputType: 'insertText', data: text })
}

beforeEach(async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      managedFileVersions: { saveTextEdit: vi.fn() }
    }
  })
  await import('./previews/manuscript/ManuscriptEditor')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ThreadManuscriptSurface managed Markdown saving', () => {
  it('uses the inspected head as the CAS baseline and reports the created version', async () => {
    const onSaved = vi.fn()
    const { onDirtyChange } = setup({ onSaved })
    await edit('Edited')

    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(window.api.managedFileVersions.saveTextEdit).toHaveBeenCalledOnce())
    expect(window.api.managedFileVersions.saveTextEdit).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'artifact',
        projectId: 'project-1',
        fileId: 'artifact-file-1',
        basedOnVersionId: 'artifact-v1',
        expectedHeadVersionId: 'artifact-v1',
        content: '# Edited\n',
        operationId: expect.any(String)
      })
    )
    expect(onSaved).toHaveBeenCalledWith(createdVersion)
    expect(onDirtyChange.mock.calls).toEqual([[true], [false]])
  })

  it('refuses to save formatting that Markdown cannot represent', async () => {
    setup()
    const editor = await screen.findByRole('textbox', { name: 'Draft.md' })
    editor.firstElementChild!.innerHTML = '<u>Unsupported</u>'
    fireEvent.input(editor, { inputType: 'insertText', data: 'Unsupported' })

    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    expect(window.api.managedFileVersions.saveTextEdit).not.toHaveBeenCalled()
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Markdown cannot save underline, color, alignment or paragraph indentation. Remove it and try again.'
    )
  })

  it('reuses the same operation request after an uncertain save failure', async () => {
    const save = vi
      .fn<typeof window.api.managedFileVersions.saveTextEdit>()
      .mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce({
        ok: true,
        value: {
          kind: 'created',
          version: createdVersion,
          headVersionId: createdVersion.id,
          replayed: true
        }
      })
    setup({ save })
    await edit('Retry me')

    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await screen.findByRole('alert')
    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save.mock.calls[1][0]).toEqual(save.mock.calls[0][0])
  })

  it('shows a matching proposal without changing editor dirty state or saving', async () => {
    const onDirtyChange = vi.fn()
    const onDismissProposal = vi.fn()
    const proposal: ManuscriptProposal = {
      id: 'proposal-1',
      target: {
        projectId: 'project-1',
        sessionId: 'session-1',
        source: 'artifact',
        fileId: 'artifact-file-1',
        path: item.path,
        name: item.name
      },
      origin: { kind: 'agent', messageId: 'message-1' },
      base: { content: '# Source\n', versionId: version.id },
      proposedContent: '# Proposed\\n',
      createdAt: Date.now()
    }
    window.api.managedFileVersions.saveTextEdit = vi.fn()
    render(
      <ThreadManuscriptSurface
        item={item}
        projectId="project-1"
        managedInspect={inspect}
        onDirtyChange={onDirtyChange}
        proposal={proposal}
        onDismissProposal={onDismissProposal}
      />
    )

    expect(await screen.findByRole('region', { name: 'Review' })).toBeTruthy()
    expect(screen.getAllByText('Draft.md').length).toBeGreaterThanOrEqual(1)
    expect(
      document.querySelector('.thread-manuscript-surface')?.getAttribute('data-thread-proposal')
    ).toBe('')
    expect(document.querySelector('.thread-manuscript-surface-editor')).toBeTruthy()
    expect(onDirtyChange).not.toHaveBeenCalled()
    expect(window.api.managedFileVersions.saveTextEdit).not.toHaveBeenCalled()

    await fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(onDismissProposal).toHaveBeenCalledWith('proposal-1')
  })

  it('keeps the draft on a head conflict and exposes the latest version callback', async () => {
    const onConflict = vi.fn()
    const head = { ...createdVersion, id: 'artifact-v3', versionNumber: 3 }
    const save = vi.fn().mockResolvedValue({
      ok: true,
      value: { kind: 'conflict', expectedHeadVersionId: version.id, actualHead: head }
    })
    setup({ save, onConflict })
    await edit('Keep this draft')

    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await screen.findByText('This file has a newer version.')
    expect(screen.getByRole('textbox', { name: 'Draft.md' }).textContent).toContain(
      'Keep this draft'
    )

    await fireEvent.click(screen.getByRole('button', { name: 'View latest version' }))
    expect(onConflict).toHaveBeenCalledWith(head)
  })

  it('exports an edited DOCX as a new file without using the managed text save path', async () => {
    const saveBlobFile = vi.fn().mockResolvedValue({ saved: true })
    window.api.saveBlobFile = saveBlobFile
    window.api.previewResources = {
      acquire: vi.fn().mockResolvedValue({
        id: 'docx-resource',
        url: 'preview://docx',
        size: docxBytes.byteLength
      }),
      release: vi.fn().mockResolvedValue(undefined)
    } as unknown as typeof window.api.previewResources
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        arrayBuffer: async () => docxBytes.buffer
      })
    )
    setup({ item: docxItem, inspect: docxInspect })

    const editor = await screen.findByRole('textbox', { name: 'Draft.docx' })
    editor.firstElementChild!.textContent = 'Edited Word copy'
    fireEvent.input(editor, { inputType: 'insertText', data: 'Edited Word copy' })
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(saveBlobFile).toHaveBeenCalledOnce())
    expect(saveBlobFile.mock.calls[0]![0]).toMatchObject({
      suggestedName: 'Draft-edited.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    })
    expect(saveBlobFile.mock.calls[0]![0].data).toBeInstanceOf(ArrayBuffer)
    expect(window.api.managedFileVersions.saveTextEdit).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })
})
