import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
  type SetStateAction
} from 'react'
import type {
  SynthesisBlock,
  SynthesisCandidate,
  SynthesisNote
} from '../../../../../shared/literature-synthesis'
import { editableBlocks } from './synthesis-state'

export type CandidateState = {
  itemIds: string[]
  candidates: SynthesisCandidate[]
  titles: Record<string, string>
}
type RemovedBlock = {
  noteId: string
  block: SynthesisBlock
  index: number
  previousId?: string
  nextId?: string
}
type Editor = {
  note: SynthesisNote
  saved: SynthesisNote
  transientEmptyBlocks: Set<string>
  removedBlock?: RemovedBlock
}
type Session = {
  editor?: Editor
  candidates?: { state: CandidateState; appendTarget: string; dirty: boolean }
}
export function overallAnalysisBlock(blocks: SynthesisBlock[]): SynthesisBlock | undefined {
  let followsExcerpt = false
  for (const block of blocks) {
    if (block.type === 'text') {
      if (!followsExcerpt) return block
    } else followsExcerpt = block.type === 'excerpt'
  }
  return undefined
}

type SynthesisSession = {
  note: SynthesisNote | undefined
  mode: 'list' | 'editor' | 'candidates'
  dirty: boolean
  noteRef: RefObject<SynthesisNote | undefined>
  dirtyRef: RefObject<boolean>
  setNote(value: SetStateAction<SynthesisNote | undefined>): void
  open(note: SynthesisNote): void
  recover(note: SynthesisNote, saved: SynthesisNote): void
  mapSourceStatus(update: (value: SynthesisNote | undefined) => SynthesisNote | undefined): void
  removedBlock: RemovedBlock | undefined
  setRemovedBlock(block: RemovedBlock | undefined): void
  isTransientEmptyBlock(block: SynthesisBlock): boolean
  draftBlockCount(blocks: SynthesisBlock[]): number
  editableDraftBlocks(blocks: SynthesisBlock[]): ReturnType<typeof editableBlocks>
  markTransient(id: string): void
  candidateState: CandidateState | undefined
  appendTarget: string
  hasUnsavedChanges: boolean
  chooseCandidates(state: CandidateState, appendTarget: string): void
  setCandidateState(state: CandidateState): void
  setCandidateDirty(dirty: boolean): void
  cancelCandidates(): void
  showList(): void
}

export function useSynthesisSession(): SynthesisSession {
  const [session, setSession] = useState<Session>({})
  const { editor, candidates } = session
  const note = editor?.note
  const saved = editor?.saved
  const mode = candidates ? 'candidates' : editor ? 'editor' : 'list'
  const isTransientEmptyBlock = (block: SynthesisBlock): boolean =>
    Boolean(editor?.transientEmptyBlocks.has(block.id)) &&
    (block.type === 'text' || block.type === 'heading') &&
    !block.text.trim()
  const draftBlockCount = (blocks: SynthesisBlock[]): number =>
    blocks.filter((block) => !isTransientEmptyBlock(block)).length
  const editableDraftBlocks = (blocks: SynthesisBlock[]): ReturnType<typeof editableBlocks> =>
    editableBlocks(blocks.filter((block) => !isTransientEmptyBlock(block)))
  const fingerprint = (value: SynthesisNote): string =>
    JSON.stringify({ title: value.title, blocks: editableDraftBlocks(value.blocks) })
  const dirty = Boolean(note && saved && fingerprint(note) !== fingerprint(saved))
  const noteRef = useRef(note)
  const dirtyRef = useRef(dirty)
  useLayoutEffect(() => {
    noteRef.current = note
    dirtyRef.current = dirty
  }, [note, dirty])
  const setNote = useCallback((value: SetStateAction<SynthesisNote | undefined>): void => {
    setSession((current) => {
      if (!current.editor) return current
      const next = typeof value === 'function' ? value(current.editor.note) : value
      return next ? { ...current, editor: { ...current.editor, note: next } } : current
    })
  }, [])
  const setRemovedBlock = (removedBlock: RemovedBlock | undefined): void =>
    setSession((current) =>
      current.editor ? { ...current, editor: { ...current.editor, removedBlock } } : current
    )
  const open = (saved: SynthesisNote): void => {
    const note =
      overallAnalysisBlock(saved.blocks) || saved.blocks.length >= 200
        ? saved
        : {
            ...saved,
            blocks: [{ type: 'text' as const, id: crypto.randomUUID(), text: '' }, ...saved.blocks]
          }
    setSession({
      editor: {
        note,
        saved,
        transientEmptyBlocks: new Set(note === saved ? [] : [note.blocks[0]!.id])
      }
    })
  }
  const recover = (note: SynthesisNote, saved: SynthesisNote): void => {
    noteRef.current = note
    setSession((current) =>
      current.editor ? { ...current, editor: { ...current.editor, note, saved } } : current
    )
  }
  const mapSourceStatus = (
    update: (value: SynthesisNote | undefined) => SynthesisNote | undefined
  ): void =>
    setSession((current) => {
      if (!current.editor) return current
      return {
        ...current,
        editor: {
          ...current.editor,
          note: update(current.editor.note) ?? current.editor.note,
          saved: update(current.editor.saved) ?? current.editor.saved
        }
      }
    })
  const setCandidateDirty = useCallback((dirty: boolean): void => {
    setSession((current) =>
      current.candidates && current.candidates.dirty !== dirty
        ? { ...current, candidates: { ...current.candidates, dirty } }
        : current
    )
  }, [])
  return {
    note,
    mode,
    dirty,
    noteRef,
    dirtyRef,
    setNote,
    open,
    recover,
    mapSourceStatus,
    removedBlock: editor?.removedBlock,
    setRemovedBlock,
    isTransientEmptyBlock,
    draftBlockCount,
    editableDraftBlocks,
    markTransient: (id: string): void =>
      setSession((current) =>
        current.editor
          ? {
              ...current,
              editor: {
                ...current.editor,
                transientEmptyBlocks: new Set([...current.editor.transientEmptyBlocks, id])
              }
            }
          : current
      ),
    candidateState: candidates?.state,
    appendTarget: candidates?.appendTarget ?? '',
    hasUnsavedChanges: dirty || Boolean(candidates?.dirty),
    chooseCandidates: (state: CandidateState, appendTarget: string): void =>
      setSession((current) => ({
        ...current,
        editor: current.editor ? { ...current.editor, removedBlock: undefined } : undefined,
        candidates: { state, appendTarget, dirty: false }
      })),
    setCandidateState: (state: CandidateState): void =>
      setSession((current) =>
        current.candidates ? { ...current, candidates: { ...current.candidates, state } } : current
      ),
    setCandidateDirty,
    cancelCandidates: (): void => setSession((current) => ({ ...current, candidates: undefined })),
    showList: (): void => setSession({})
  }
}
