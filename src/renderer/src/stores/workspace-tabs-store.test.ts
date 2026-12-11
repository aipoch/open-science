import { describe, expect, it } from 'vitest'
import {
  emptyWorkspaceTabs,
  placeWorkspaceTab,
  removeWorkspaceTab,
  sessionTab,
  draftTab,
  pdfDraftScope,
  panePreviewId,
  openWorkspaceTab,
  replaceWorkspaceTab,
  useWorkspaceTabs,
  previewTab
} from './workspace-tabs-store'

describe('workspace tab placement', () => {
  it('moves a tab exactly once, repairs the source selection and reopens at its existing location', () => {
    const a = sessionTab('a'),
      b = sessionTab('b'),
      file = previewTab('a')
    let layout = placeWorkspaceTab(emptyWorkspaceTabs, a)
    layout = placeWorkspaceTab(layout, b)
    layout = placeWorkspaceTab(layout, file)
    layout = placeWorkspaceTab(layout, b, 'preview')
    expect(layout.conversation).toEqual({ tabs: [a], active: a })
    expect(layout.preview).toEqual({ tabs: [file, b], active: b })
    expect(placeWorkspaceTab(layout, b)).toBe(layout)
    expect(removeWorkspaceTab(layout, b).preview.active).toBe(file)
  })
  it('keeps the order and selection through draft admission and durable session binding', () => {
    const project = 'binding-project'
    const draft = draftTab(project)
    const file = previewTab('file')
    openWorkspaceTab(project, draft, 'preview')
    openWorkspaceTab(project, file)
    replaceWorkspaceTab(project, draft, sessionTab('pending'))
    replaceWorkspaceTab(project, sessionTab('pending'), sessionTab('durable'))
    expect(useWorkspaceTabs.getState().projects[project].preview).toEqual({
      tabs: [sessionTab('durable'), file],
      active: file
    })
  })
  it('isolates PDF selections for simultaneous new drafts and preserves the original draft key', () => {
    expect(pdfDraftScope('p', 'new:p')).toBe('p')
    expect(pdfDraftScope('p', 'new:p:b')).toBe('new:p:b')
  })
  it('collapses an emptied source and expands a targeted collapsed conversation', () => {
    const a = sessionTab('a')
    const layout = placeWorkspaceTab(placeWorkspaceTab(emptyWorkspaceTabs, a), a, 'preview')
    expect(layout.conversationCollapsed).toBe(true)
    expect(placeWorkspaceTab(layout, previewTab('x'), 'conversation').conversationCollapsed).toBe(
      false
    )
  })

  it('keeps an emptied preview reopenable without treating its moved file as the preview owner', () => {
    const project = 'emptied-preview-project'
    const file = previewTab('report')
    openWorkspaceTab(project, file)
    openWorkspaceTab(project, file, 'conversation')
    const layout = useWorkspaceTabs.getState().projects[project]
    expect(layout.preview.tabs).toEqual([])
    expect(layout.previewEmptiedByMove).toBe(true)
    expect(panePreviewId('', 'preview', 'report')).toBe('report')
    expect(panePreviewId(project, 'preview', 'report')).toBeUndefined()
    expect(placeWorkspaceTab(layout, file, 'preview').previewEmptiedByMove).toBeFalsy()
  })
})
