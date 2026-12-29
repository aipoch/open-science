import { useCallback, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CircleHelp } from 'lucide-react'

import type { SkillView } from '../../../../../shared/settings'
import { Button } from '@/components/ui/button'
import { Popover, PopoverPanel, PopoverTrigger } from '@/components/ui/popover'
import { resolveLocalPath } from '../../../../../shared/local-fs'
import { cn } from '@/lib/utils'
import { useGrantedFoldersStore } from '@/stores/granted-folders-store'
import { useSettingsStore } from '@/stores/settings-store'
import { constrainMessageClipboard, readMessageClipboard } from './message-clipboard'
import { useNavigationStore } from '@/stores/navigation-store'
import {
  createProjectMarketplacePreviewItem,
  usePreviewWorkbenchStore
} from '@/stores/preview-workbench-store'

import { createPreviewFileItemFromLocal, LOCAL_PREVIEW_SESSION_ID } from '../preview-file-item'
import { createPreviewFileItemFromMention } from '../preview-file-item'

import {
  ArtifactMentionPopup,
  type PickedArtifact,
  type PickedMention
} from './ArtifactMentionPopup'
import {
  applyDocToDom,
  createPastedTextAnchor,
  createPastedTextCaretHost,
  docArtifactCount,
  docSessionCount,
  domToDoc,
  domToDocWithCaret,
  isPastedTextCaretHost,
  MAX_COMPOSER_ARTIFACT_MENTIONS,
  MAX_COMPOSER_SESSION_MENTIONS,
  PASTED_TEXT_CARET_MARKER,
  shouldAttachPastedText,
  slotAtLogicalIndex,
  syncPastedTextAnchors,
  type ComposerCaretPosition,
  type ComposerDoc,
  type ComposerNode,
  type ComposerPastedTextNode,
  type ComposerPastedTextStage
} from './composer-doc'
import { SkillMentionPopup } from './SkillMentionPopup'
import { SessionMentionPopup, type PickedSession } from './SessionMentionPopup'
import { useMentionTrigger } from './useMentionTrigger'

// Base editor styling: mirrors the sizing/leading of the legacy composer textarea. The placeholder is
// rendered as a model-driven overlay (see below) rather than a CSS :empty hint, so it shows whenever
// the doc is empty — including when the editor is blurred or retains a stray browser-inserted node.
const composerEditorClassName =
  'min-h-[36px] max-h-[200px] w-full overflow-y-auto whitespace-pre-wrap break-words bg-transparent py-1.5 text-[15px] leading-relaxed text-text-000 outline-none focus-visible:outline-none'

// Placeholder overlay aligned to the editor's text start; pointer-events-none lets clicks reach the box.
const composerPlaceholderClassName =
  'pointer-events-none absolute inset-x-0 top-0 truncate py-1.5 pr-7 text-[15px] leading-relaxed text-muted-foreground'

export type ComposerEditorHandle = {
  flush: () => ComposerDoc | undefined
}

export type DictationInsertion = {
  capture():
    | {
        caret: ComposerCaretPosition
        preview(text: string): void
        clear(): void
        commit(text: string): boolean
      }
    | undefined
}

type ComposerEditorProps = {
  dictationRef?: React.Ref<DictationInsertion>
  editorHandleRef?: React.Ref<ComposerEditorHandle>
  doc: ComposerDoc
  onDocChange: (doc: ComposerDoc, caret?: ComposerCaretPosition) => void
  onSubmit: () => void
  onPaste: (event: React.ClipboardEvent<HTMLDivElement>) => void
  onLongTextPaste?: (
    doc: ComposerDoc,
    node: ComposerPastedTextStage,
    caret?: ComposerCaretPosition
  ) => void
  onLocatePastedText?: (pastedTextId: string) => void
  onUndo?: (caret?: ComposerCaretPosition) => boolean
  onRedo?: (caret?: ComposerCaretPosition) => boolean
  disabled?: boolean
  placeholder: string
  previewText?: string
  className?: string
  ariaLabel: string
  // Undefined shows Main-enabled Skills; an empty array intentionally hides every Skill.
  allowedSkillIds?: readonly string[]
  onSelectWslSetup?: () => void
  isHistoryBrowsing?: boolean
  historyStatus?: string
  onNavigateHistory?: (direction: 'previous' | 'next') => boolean
  // Legacy paths need their owner context; version locators already carry their source Session.
  mentionPreviewContext?: { sessionId: string; projectId?: string }
  onPreviewMentionArtifact?: (part: Parameters<typeof createPreviewFileItemFromMention>[0]) => void
  focusRequest?: string | number
  restoreFocusRequest?: number
  caretRequest?: { key: number; position: ComposerCaretPosition }
}

// Structural equality over doc nodes; used to decide whether the incoming prop diverges from what
// the contenteditable already shows, so we only re-render the DOM when an external change requires it.
const nodesEqual = (a: ComposerNode[], b: ComposerNode[]): boolean => {
  if (a.length !== b.length) return false
  return a.every((node, index) => {
    const other = b[index]
    if (node.type !== other.type) return false
    if (node.type === 'text' && other.type === 'text') return node.text === other.text
    if (node.type === 'slot' && other.type === 'slot') {
      return node.placeholder === other.placeholder && node.value === other.value
    }
    if (node.type === 'skill' && other.type === 'skill') {
      return node.id === other.id && node.name === other.name
    }
    if (node.type === 'session' && other.type === 'session') {
      return node.sessionId === other.sessionId && node.title === other.title
    }
    if (node.type === 'literature' && other.type === 'literature') {
      return (
        node.itemId === other.itemId &&
        node.metadataRevision === other.metadataRevision &&
        node.attachmentVersionId === other.attachmentVersionId
      )
    }
    if (node.type === 'literature-scope' && other.type === 'literature-scope') {
      return (
        node.scope === other.scope &&
        (node.scope === 'project' ||
          (other.scope === 'collection' &&
            node.collectionId === other.collectionId &&
            node.name === other.name))
      )
    }
    if (node.type === 'pasted-text' && other.type === 'pasted-text') {
      return node.id === other.id && node.text === other.text
    }
    if (node.type === 'artifact' && other.type === 'artifact') {
      if (
        node.id !== other.id ||
        node.name !== other.name ||
        node.source !== other.source ||
        node.mimeType !== other.mimeType
      ) {
        return false
      }
      if (node.source === 'linked-folder' && other.source === 'linked-folder') {
        return node.rootId === other.rootId && node.relativePath === other.relativePath
      }
      if (node.source !== 'linked-folder' && other.source !== 'linked-folder') {
        return node.path === other.path && node.versionId === other.versionId
      }
      return false
    }
    return false
  })
}

// Insert plain text at the current caret and collapse the caret after it. Used for paste so the
// contenteditable never absorbs rich HTML from the clipboard.
const selectedRangeIn = (root: HTMLElement): { selection: Selection; range: Range } | undefined => {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return undefined
  const range = selection.getRangeAt(0)
  return root.contains(range.commonAncestorContainer) ? { selection, range } : undefined
}

const insertPlainTextAtCaret = (root: HTMLElement, text: string): boolean => {
  const selected = selectedRangeIn(root)
  if (!selected) return false
  const { selection, range } = selected
  range.deleteContents()
  const inserted = document.createTextNode(text)
  range.insertNode(inserted)
  range.setStartAfter(inserted)
  range.collapse(true)
  selection.removeAllRanges()
  selection.addRange(range)
  return true
}

const caretNodeAfterPastedText = (anchor: ChildNode, splitOwnedHost: boolean): Text => {
  const sibling = anchor.nextSibling
  if (
    sibling?.nodeType === Node.TEXT_NODE &&
    sibling.textContent !== '' &&
    (!splitOwnedHost || sibling.textContent !== PASTED_TEXT_CARET_MARKER)
  ) {
    return sibling as Text
  }
  const host = createPastedTextCaretHost()
  if (sibling?.nodeType === Node.TEXT_NODE) sibling.replaceWith(host)
  else anchor.after(host)
  return host
}

const insertPastedTextAtCaret = (root: HTMLElement, node: ComposerPastedTextNode): boolean => {
  const selected = selectedRangeIn(root)
  if (!selected) return false
  const { selection, range } = selected
  const splitOwnedHost = isPastedTextCaretHost(range.startContainer)
  range.deleteContents()
  const inserted = createPastedTextAnchor(node)
  range.insertNode(inserted)
  const caretHost = caretNodeAfterPastedText(inserted, splitOwnedHost)
  range.setStart(caretHost, 0)
  range.collapse(true)
  selection.removeAllRanges()
  selection.addRange(range)
  return true
}

const PASTED_TEXT_CLIPBOARD_TYPE = 'application/x-open-science-composer-fragment'

type ComposerClipboardNode = { type: 'text'; text: string } | { type: 'pasted-text'; text: string }

type ComposerClipboardFragment = { version: 1; nodes: ComposerClipboardNode[] }

const appendClipboardNode = (nodes: ComposerClipboardNode[], node: ComposerClipboardNode): void => {
  if (node.text === '') return
  const previous = nodes.at(-1)
  if (node.type === 'text' && previous?.type === 'text') previous.text += node.text
  else nodes.push(node)
}

const clipboardNodesFromSelection = (
  root: HTMLElement,
  doc: ComposerDoc,
  eventTarget: EventTarget | null
): ComposerClipboardNode[] | undefined => {
  const pastedTextById = new Map(
    doc.nodes
      .filter((node): node is ComposerPastedTextNode => node.type === 'pasted-text')
      .map((node) => [node.id, node])
  )
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return undefined
  const range = selection.getRangeAt(0)
  if (!root.contains(range.commonAncestorContainer)) return undefined

  let selectedNodes: Node[]
  if (range.collapsed) {
    const marker = (eventTarget as HTMLElement | null)?.closest?.(
      '[data-composer-node-type="pasted-text"]'
    )
    if (!marker || !root.contains(marker)) return undefined
    selectedNodes = [marker]
  } else {
    selectedNodes = Array.from(range.cloneContents().childNodes)
  }

  const nodes: ComposerClipboardNode[] = []
  for (const selected of selectedNodes) {
    if (selected.nodeType === Node.TEXT_NODE) {
      appendClipboardNode(nodes, {
        type: 'text',
        text: (selected.textContent ?? '').replaceAll(PASTED_TEXT_CARET_MARKER, '')
      })
      continue
    }
    if (selected.nodeType !== Node.ELEMENT_NODE) continue
    const element = selected as HTMLElement
    if (element.getAttribute('data-composer-node-type') === 'pasted-text') {
      const id = element.getAttribute('data-pasted-text-id')
      const pastedText = id ? pastedTextById.get(id) : undefined
      if (pastedText) appendClipboardNode(nodes, { type: 'pasted-text', text: pastedText.text })
      continue
    }
    appendClipboardNode(nodes, {
      type: 'text',
      text: (element.textContent ?? '').replaceAll(PASTED_TEXT_CARET_MARKER, '')
    })
  }
  return nodes.some((node) => node.type === 'pasted-text') ? nodes : undefined
}

const writeComposerClipboardSelection = (
  root: HTMLElement,
  doc: ComposerDoc,
  event: React.ClipboardEvent<HTMLDivElement>
): boolean => {
  const nodes = clipboardNodesFromSelection(root, doc, event.target)
  if (!nodes) return false
  const fragment: ComposerClipboardFragment = { version: 1, nodes }
  event.clipboardData.setData(PASTED_TEXT_CLIPBOARD_TYPE, JSON.stringify(fragment))
  event.clipboardData.setData('text/plain', nodes.map((node) => node.text).join(''))
  event.preventDefault()
  return true
}

const parseComposerClipboardFragment = (value: string): ComposerClipboardFragment | undefined => {
  if (!value) return undefined
  try {
    const parsed = JSON.parse(value) as unknown
    if (!parsed || typeof parsed !== 'object') return undefined
    const candidate = parsed as { version?: unknown; nodes?: unknown }
    if (candidate.version !== 1 || !Array.isArray(candidate.nodes)) return undefined
    const nodes: ComposerClipboardNode[] = []
    for (const node of candidate.nodes) {
      if (!node || typeof node !== 'object') return undefined
      const valueNode = node as { type?: unknown; text?: unknown }
      if (
        (valueNode.type !== 'text' && valueNode.type !== 'pasted-text') ||
        typeof valueNode.text !== 'string'
      ) {
        return undefined
      }
      appendClipboardNode(nodes, { type: valueNode.type, text: valueNode.text })
    }
    if (!nodes.some((node) => node.type === 'pasted-text')) return undefined
    return { version: 1, nodes }
  } catch {
    return undefined
  }
}

const insertComposerClipboardFragmentAtCaret = (
  root: HTMLElement,
  fragment: ComposerClipboardFragment
): ComposerPastedTextNode[] => {
  const selected = selectedRangeIn(root)
  if (!selected) return []
  const { selection, range } = selected
  const splitOwnedHost = isPastedTextCaretHost(range.startContainer)
  range.deleteContents()
  const inserted = document.createDocumentFragment()
  const pastedTextNodes: ComposerPastedTextNode[] = []
  for (const node of fragment.nodes) {
    if (node.type === 'text') inserted.appendChild(document.createTextNode(node.text))
    else {
      const pastedText: ComposerPastedTextNode = {
        type: 'pasted-text',
        id: crypto.randomUUID(),
        text: node.text
      }
      pastedTextNodes.push(pastedText)
      inserted.appendChild(createPastedTextAnchor(pastedText))
    }
  }
  const lastInserted = inserted.lastChild
  range.insertNode(inserted)
  if (!lastInserted) return []
  if (lastInserted.nodeType === Node.ELEMENT_NODE) {
    const caretHost = caretNodeAfterPastedText(lastInserted, splitOwnedHost)
    range.setStart(caretHost, 0)
  } else {
    range.setStartAfter(lastInserted)
  }
  range.collapse(true)
  selection.removeAllRanges()
  selection.addRange(range)
  return pastedTextNodes
}

// A rendered mention chip element (skill or artifact) — any atomic, non-editable token span.
const asAtomicChip = (node: Node | null): HTMLElement | null =>
  node?.nodeType === Node.ELEMENT_NODE &&
  ((node as HTMLElement).hasAttribute('data-mention-type') ||
    (node as HTMLElement).getAttribute('data-composer-node-type') === 'pasted-text')
    ? (node as HTMLElement)
    : null

// Find the mention chip immediately on one side of a collapsed caret, so Backspace/Delete can remove
// the whole chip instead of letting the browser edit into it character by character.
const chipBesideCaret = (root: HTMLElement, side: 'before' | 'after'): HTMLElement | null => {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return null
  const range = selection.getRangeAt(0)
  if (!range.collapsed || !root.contains(range.startContainer)) return null
  const node = range.startContainer
  const offset = range.startOffset

  if (node.nodeType === Node.TEXT_NODE) {
    if (side === 'before') return offset === 0 ? asAtomicChip(node.previousSibling) : null
    return offset === (node.textContent ?? '').length ? asAtomicChip(node.nextSibling) : null
  }
  if (node.nodeType === Node.ELEMENT_NODE) {
    const index = side === 'before' ? offset - 1 : offset
    return asAtomicChip(node.childNodes[index] ?? null)
  }
  return null
}

const hasCollapsedSelection = (root: HTMLElement): boolean => {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return false
  const range = selection.getRangeAt(0)
  return range.collapsed && root.contains(range.startContainer)
}

// A range from the editor start to the caret has no rendered text only at the logical start.
const caretIsAtStart = (root: HTMLElement): boolean => {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return false
  const caret = selection.getRangeAt(0)
  if (!caret.collapsed || !root.contains(caret.startContainer)) return false
  const beforeCaret = document.createRange()
  beforeCaret.selectNodeContents(root)
  beforeCaret.setEnd(caret.startContainer, caret.startOffset)
  return beforeCaret.toString() === ''
}

const moveCaretToEnd = (root: HTMLElement): void => {
  root.focus()
  const range = document.createRange()
  const last = root.lastChild
  if (last?.nodeType === Node.TEXT_NODE && last.textContent?.endsWith(PASTED_TEXT_CARET_MARKER)) {
    range.setStart(last, last.textContent.length - PASTED_TEXT_CARET_MARKER.length)
  } else {
    range.selectNodeContents(root)
    range.collapse(false)
  }
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

const moveCaretToPosition = (root: HTMLElement, position: ComposerCaretPosition): void => {
  const node = position.insideSlot
    ? slotAtLogicalIndex(root, position.nodeIndex)
    : root.childNodes[position.nodeIndex]
  root.focus()
  const range = document.createRange()
  if (!node) range.setStart(root, root.childNodes.length)
  else if (node.nodeType === Node.TEXT_NODE) {
    range.setStart(node, Math.min(position.offset, node.textContent?.length ?? 0))
  } else if (
    position.insideSlot &&
    node instanceof HTMLElement &&
    node.dataset.composerNodeType === 'slot'
  ) {
    range.selectNodeContents(node)
    range.collapse(false)
    const walker = root.ownerDocument.createTreeWalker(node, NodeFilter.SHOW_TEXT)
    let remaining = position.offset
    for (let part = walker.nextNode(); part; part = walker.nextNode()) {
      const raw = part.textContent ?? ''
      let index = 0
      while (index < raw.length && remaining > 0) {
        if (raw[index++] !== '\u200B') remaining--
      }
      if (!remaining) {
        range.setStart(part, index)
        break
      }
    }
  } else {
    range.setStart(root, position.nodeIndex)
  }
  range.collapse(true)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

const currentCaretPosition = (root: HTMLElement): ComposerCaretPosition | undefined => {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return undefined
  const range = selection.getRangeAt(0)
  if (!root.contains(range.startContainer)) return undefined
  const hasBrowserBlocks = Array.from(root.children).some(
    (child) => child.tagName === 'DIV' || child.tagName === 'P' || child.tagName === 'BR'
  )
  if (hasBrowserBlocks) {
    return domToDocWithCaret(root, range.startContainer, range.startOffset).caret
  }
  if (range.startContainer === root) {
    return { nodeIndex: Math.min(range.startOffset, root.childNodes.length), offset: 0 }
  }
  let topLevel: Node = range.startContainer
  while (topLevel.parentNode && topLevel.parentNode !== root) topLevel = topLevel.parentNode
  if (topLevel instanceof HTMLElement && topLevel.dataset.composerNodeType === 'slot') {
    return domToDocWithCaret(root, range.startContainer, range.startOffset).caret
  }
  const nodeIndex = Array.prototype.indexOf.call(root.childNodes, topLevel) as number
  if (nodeIndex < 0) return undefined
  return {
    nodeIndex,
    offset: topLevel.nodeType === Node.TEXT_NODE ? range.startOffset : 0
  }
}

const canReceiveFocus = (root: HTMLElement): boolean =>
  root.getAttribute('contenteditable') === 'true' &&
  root.closest('[hidden], [inert], [aria-hidden="true"]') === null

// A contenteditable composer driven by a pure ComposerDoc model. External doc changes flow into the
// DOM via applyDocToDom; user edits flow out via domToDoc. A `/` mention trigger mounts a skill popup.
export const ComposerEditor = ({
  editorHandleRef,
  dictationRef,
  doc,
  onDocChange,
  onSubmit,
  onPaste,
  onLongTextPaste,
  onLocatePastedText,
  onUndo,
  onRedo,
  disabled = false,
  placeholder,
  previewText,
  className,
  ariaLabel,
  allowedSkillIds,
  onSelectWslSetup,
  isHistoryBrowsing = false,
  historyStatus = '',
  onNavigateHistory,
  mentionPreviewContext,
  onPreviewMentionArtifact,
  focusRequest,
  restoreFocusRequest,
  caretRequest
}: ComposerEditorProps): React.JSX.Element => {
  const { t } = useTranslation()

  const editorRef = useRef<HTMLDivElement>(null)
  const [pasteStatus, setPasteStatus] = useState<{ scope: string; message: string }>()
  const inputHelpDescriptionId = useId()
  const historyDescriptionId = useId()
  const historyStatusId = useId()
  const mentionListboxId = useId()
  const [activeMentionOptionId, setActiveMentionOptionId] = useState<string | undefined>()
  const restoreHistoryCaretRef = useRef(false)
  const handledCaretRequestRef = useRef<number | undefined>(undefined)
  // Tracks IME composition synchronously for handlers and reactively for placeholder visibility.
  const composingRef = useRef(false)
  const [isComposing, setIsComposing] = useState(false)
  const resetComposition = useCallback((): void => {
    if (!composingRef.current) return
    composingRef.current = false
    setIsComposing(false)
  }, [])

  // At most one skill per message: once a chip exists, suppress the trigger so a further `/` does nothing.
  const hasSkill = doc.nodes.some((node) => node.type === 'skill')
  const hasVisibleContent = doc.nodes.some(
    (node) => node.type !== 'pasted-text' && (node.type !== 'text' || node.text !== '')
  )
  const hasPastedText = doc.nodes.some((node) => node.type === 'pasted-text')
  const hasPreviewText = Boolean(previewText)
  // Retain the last preview string while fading out so opacity transitions smoothly to 0.
  const [renderedPreviewText, setRenderedPreviewText] = useState(previewText ?? '')
  if (previewText && previewText !== renderedPreviewText) {
    setRenderedPreviewText(previewText)
  }
  const showInlinePlaceholder =
    !hasPreviewText && hasPastedText && !hasVisibleContent && !isComposing

  // The hook guards a null current internally; widen the element type for its generic ref option.
  const mention = useMentionTrigger({
    editorRef: editorRef as React.RefObject<HTMLElement>,
    trigger: '/',
    disabled: disabled || hasSkill
  })

  // A parallel `@` trigger for artifact mentions, self-suppressing once the per-message cap is reached.
  const artifactMention = useMentionTrigger({
    editorRef: editorRef as React.RefObject<HTMLElement>,
    trigger: '@',
    disabled: disabled || docArtifactCount(doc) >= MAX_COMPOSER_ARTIFACT_MENTIONS
  })
  const sessionMention = useMentionTrigger({
    editorRef: editorRef as React.RefObject<HTMLElement>,
    trigger: '#',
    disabled: disabled || docSessionCount(doc) >= MAX_COMPOSER_SESSION_MENTIONS
  })
  const activeProjectId = useNavigationStore((state) => state.activeProjectId)
  const pasteScope = `${mentionPreviewContext?.projectId ?? activeProjectId}:${mentionPreviewContext?.sessionId ?? ''}`
  const mentionPopupOpen = mention.active || artifactMention.active || sessionMention.active
  const undoCaretRef = useRef<ComposerCaretPosition | undefined>(undefined)

  const { cancel: cancelSkillMention } = mention
  const { cancel: cancelArtifactMention } = artifactMention
  const { cancel: cancelSessionMention } = sessionMention

  // Different Sessions can have identical draft text and therefore reuse the same DOM token.
  useLayoutEffect(() => {
    resetComposition()
    cancelSkillMention()
    cancelArtifactMention()
    cancelSessionMention()
  }, [
    mentionPreviewContext?.sessionId,
    mentionPreviewContext?.projectId,
    activeProjectId,
    resetComposition,
    cancelSkillMention,
    cancelArtifactMention,
    cancelSessionMention
  ])

  useLayoutEffect(() => {
    if (disabled) resetComposition()
  }, [disabled, resetComposition])

  // Read the live DOM back into a doc and notify the parent.
  const emitDocFromDom = useCallback((): void => {
    const root = editorRef.current
    if (root) {
      const nextDoc = domToDoc(root)
      const hasBrowserBlocks = Array.from(root.children).some(
        (child) => child.tagName === 'DIV' || child.tagName === 'P' || child.tagName === 'BR'
      )
      if (hasBrowserBlocks) {
        const caret = currentCaretPosition(root)
        applyDocToDom(root, nextDoc)
        if (caret) moveCaretToPosition(root, caret)
      }
      if (undoCaretRef.current) onDocChange(nextDoc, undoCaretRef.current)
      else onDocChange(nextDoc)
    }
    undoCaretRef.current = undefined
  }, [onDocChange])

  useImperativeHandle(
    dictationRef,
    () => ({
      capture() {
        const root = editorRef.current
        if (!root || !canReceiveFocus(root) || composingRef.current) return undefined
        const selection = selectedRangeIn(root)
        const range = selection?.range.cloneRange() ?? document.createRange()
        if (!selection) range.selectNodeContents(root)
        range.collapse(false)
        // A selection may end inside an atomic mention or pasted-text chip.
        const edge =
          range.endContainer.nodeType === Node.ELEMENT_NODE
            ? (range.endContainer as Element)
            : range.endContainer.parentElement
        const chip = edge?.closest('[contenteditable="false"]')
        if (chip && root.contains(chip)) range.setStartAfter(chip)
        range.collapse(true)
        const { doc: original, caret: insertionCaret } = domToDocWithCaret(
          root,
          range.startContainer,
          range.startOffset
        )
        let consumed = false
        let marker: HTMLSpanElement | undefined
        const valid = (): boolean =>
          !consumed &&
          root.isConnected &&
          canReceiveFocus(root) &&
          !composingRef.current &&
          root.contains(range.startContainer) &&
          nodesEqual(original.nodes, domToDoc(root).nodes)
        const clear = (): void => {
          if (marker) {
            const parent = marker.parentNode
            marker.remove()
            parent?.normalize()
            marker = undefined
          }
        }
        return {
          caret: insertionCaret,
          clear,
          preview(text) {
            if (!valid() || !text) {
              clear()
              return
            }
            if (!marker) {
              marker = document.createElement('span')
              marker.contentEditable = 'false'
              marker.setAttribute('aria-hidden', 'true')
              // Generated content can wrap inline but never becomes part of domToDoc or copy.
              marker.className =
                'pointer-events-none text-muted-foreground before:content-[attr(data-dictation-preview)]'
              range.insertNode(marker)
              range.setStartBefore(marker)
              range.collapse(true)
            }
            if (marker.dataset.dictationPreview !== text) {
              marker.dataset.dictationPreview = text
              if (root.scrollHeight > root.clientHeight) {
                const overflow =
                  marker.getBoundingClientRect().bottom - root.getBoundingClientRect().bottom
                if (overflow > 0) root.scrollTop += overflow
              }
            }
          },
          commit(text) {
            clear()
            if (!text || !valid()) return false
            consumed = true
            root.focus()
            const live = window.getSelection()
            live?.removeAllRanges()
            live?.addRange(range)
            undoCaretRef.current = insertionCaret
            if (!insertPlainTextAtCaret(root, text)) return false
            emitDocFromDom()
            return true
          }
        }
      }
    }),
    [emitDocFromDom]
  )

  // Apply the incoming doc to the DOM only when it diverges from what the editor already shows.
  // Comparing against domToDoc(root) avoids clobbering the caret on the keystroke the user just made.
  useLayoutEffect(() => {
    const root = editorRef.current
    if (!root) return
    const shouldPreserveFocus =
      focusRequest !== undefined && canReceiveFocus(root) && document.activeElement === root
    const docChanged = !nodesEqual(domToDoc(root).nodes, doc.nodes)
    if (docChanged) {
      applyDocToDom(root, doc)
      resetComposition()
    } else syncPastedTextAnchors(root, doc)
    const hasCaretRequest =
      caretRequest !== undefined && handledCaretRequestRef.current !== caretRequest.key
    if (hasCaretRequest) {
      handledCaretRequestRef.current = caretRequest.key
      restoreHistoryCaretRef.current = false
      moveCaretToPosition(root, caretRequest.position)
    } else if (restoreHistoryCaretRef.current || (docChanged && shouldPreserveFocus)) {
      restoreHistoryCaretRef.current = false
      moveCaretToEnd(root)
    }
  }, [caretRequest, doc, focusRequest, resetComposition])

  // Consume each request once, including while a blocking interaction covers the composer.
  // Removing the blocker must not replay focus and open a mobile software keyboard.
  useLayoutEffect(() => {
    const root = editorRef.current
    if (root && focusRequest !== undefined && canReceiveFocus(root)) moveCaretToEnd(root)
  }, [focusRequest])

  const focusSlot = (root: HTMLElement, slot: HTMLElement): void => {
    root.focus({ preventScroll: true })
    const selection = window.getSelection()
    if (!selection) return
    const range = document.createRange()
    if (slot.textContent) {
      range.selectNodeContents(slot)
    } else {
      range.setStart(slot, 0)
      range.collapse(true)
    }
    selection.removeAllRanges()
    selection.addRange(range)
  }

  const findFirstEmptySlot = (root: HTMLElement): HTMLElement | null => {
    for (const slot of root.querySelectorAll<HTMLElement>('[data-composer-node-type="slot"]')) {
      if (!slot.textContent) return slot
    }
    return null
  }

  useLayoutEffect(() => {
    const root = editorRef.current
    if (!root || restoreFocusRequest === undefined || !canReceiveFocus(root)) return
    const firstEmptySlot = findFirstEmptySlot(root)
    if (firstEmptySlot) focusSlot(root, firstEmptySlot)
    else moveCaretToEnd(root)
  }, [restoreFocusRequest])

  useImperativeHandle(
    editorHandleRef,
    () => ({
      flush: () => {
        const root = editorRef.current
        if (!root || disabled) return undefined
        const wasComposing = composingRef.current
        if (wasComposing) {
          composingRef.current = false
          setIsComposing(false)
        }
        const liveDoc = domToDoc(root)
        if (!wasComposing && nodesEqual(liveDoc.nodes, doc.nodes)) return undefined
        emitDocFromDom()
        return domToDoc(root)
      }
    }),
    [disabled, doc.nodes, emitDocFromDom]
  )

  const handleInput = useCallback(
    (event: React.FormEvent<HTMLDivElement>): void => {
      const nativeEvent = event.nativeEvent
      if (
        composingRef.current &&
        typeof InputEvent !== 'undefined' &&
        nativeEvent instanceof InputEvent &&
        nativeEvent.isComposing === false &&
        nativeEvent.inputType !== 'insertCompositionText' &&
        nativeEvent.inputType !== 'deleteCompositionText'
      ) {
        composingRef.current = false
        setIsComposing(false)
      }
      if (!composingRef.current) emitDocFromDom()
    },
    [emitDocFromDom]
  )

  // Clicking an `@` mention chip opens the file in the preview workbench, like the sent-message
  // pills do. The preview surface owns loading, errors and retry; do not gate it on a separate
  // read probe. Linked-folder chips still require a currently granted root.
  const handleClick = (event: React.MouseEvent<HTMLDivElement>): void => {
    const root = editorRef.current
    const slotElement = (event.target as HTMLElement).closest?.(
      '[data-composer-node-type="slot"]'
    ) as HTMLElement | null
    if (root && slotElement && root.contains(slotElement) && !slotElement.textContent) {
      focusSlot(root, slotElement)
      return
    }
    const pastedTextMarker = (event.target as HTMLElement).closest?.(
      '[data-composer-node-type="pasted-text"]'
    ) as HTMLElement | null
    if (root && pastedTextMarker && root.contains(pastedTextMarker)) {
      const pastedTextId = pastedTextMarker.getAttribute('data-pasted-text-id')
      if (!pastedTextId) return
      event.preventDefault()
      onLocatePastedText?.(pastedTextId)
      return
    }
    const skillChip = (event.target as HTMLElement).closest?.('[data-mention-type="skill"]')
    if (root && skillChip && root.contains(skillChip)) {
      const skillId = skillChip.getAttribute('data-skill-id')
      if (!skillId) return
      event.preventDefault()
      usePreviewWorkbenchStore
        .getState()
        .upsertAndActivateItem(createProjectMarketplacePreviewItem({ resource: 'skills', skillId }))
      return
    }
    const sessionChip = (event.target as HTMLElement).closest?.(
      '[data-mention-type="session"]'
    ) as HTMLElement | null
    if (root && sessionChip && root.contains(sessionChip)) {
      const sessionId = sessionChip.getAttribute('data-session-id')
      if (!sessionId) return
      event.preventDefault()
      useNavigationStore.getState().openSessionById(sessionId, 'user')
      return
    }
    const literatureChip = (event.target as HTMLElement).closest?.(
      '[data-mention-type="literature"]'
    ) as HTMLElement | null
    if (root && literatureChip && root.contains(literatureChip)) {
      const itemId = literatureChip.getAttribute('data-literature-item-id')
      if (!itemId) return
      event.preventDefault()
      useNavigationStore.getState().openLiteratureItem(itemId, 'user')
      return
    }
    const chip = (event.target as HTMLElement).closest?.(
      '[data-mention-type="artifact"]'
    ) as HTMLElement | null
    if (!root || !chip || !root.contains(chip)) return
    const source = chip.getAttribute('data-mention-source')

    if (source === 'linked-folder') {
      const rootId = chip.getAttribute('data-mention-root-id')
      const relativePath = chip.getAttribute('data-mention-relative-path')
      if (!rootId || !relativePath) return
      const grantedRoot = useGrantedFoldersStore
        .getState()
        .roots.find((candidate) => candidate.id === rootId)
      if (!grantedRoot) return
      event.preventDefault()
      usePreviewWorkbenchStore.getState().upsertAndActivateItem(
        createPreviewFileItemFromLocal({
          sessionId: LOCAL_PREVIEW_SESSION_ID,
          path: resolveLocalPath(grantedRoot.path, relativePath, window.api?.platform ?? 'darwin'),
          name: chip.getAttribute('data-mention-filename') ?? relativePath
        })
      )
      return
    }

    if (source !== 'upload' && source !== 'artifact' && source !== 'literature') {
      return
    }
    const path = chip.getAttribute('data-mention-path')
    if (!path) return
    event.preventDefault()
    const part: Parameters<typeof createPreviewFileItemFromMention>[0] = {
      type: 'artifact',
      id: chip.getAttribute('data-mention-id') ?? path,
      sourceFileId: chip.getAttribute('data-mention-source-file-id') ?? undefined,
      name: chip.getAttribute('data-mention-filename') ?? path,
      path,
      source,
      mimeType: chip.getAttribute('data-mention-mime-type') ?? undefined,
      versionId: chip.getAttribute('data-mention-version-id') ?? undefined,
      checksum: chip.getAttribute('data-mention-checksum') ?? undefined
    }
    if (onPreviewMentionArtifact && source !== 'literature') {
      onPreviewMentionArtifact(part)
      return
    }
    const item = createPreviewFileItemFromMention(
      part,
      source === 'literature' ? '__literature__' : (mentionPreviewContext?.sessionId ?? ''),
      mentionPreviewContext?.projectId ?? activeProjectId
    )
    // An unscoped legacy path cannot identify its source Session. Do not guess from the filename.
    if (!item.sessionId) return
    usePreviewWorkbenchStore.getState().upsertAndActivateItem(item)
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const pastedTextMarker = (event.target as HTMLElement).closest?.(
      '[data-composer-node-type="pasted-text"]'
    ) as HTMLElement | null
    if (
      pastedTextMarker &&
      (event.key === 'Enter' || event.key === ' ') &&
      editorRef.current?.contains(pastedTextMarker)
    ) {
      const pastedTextId = pastedTextMarker.getAttribute('data-pasted-text-id')
      if (pastedTextId) {
        event.preventDefault()
        onLocatePastedText?.(pastedTextId)
      }
      return
    }
    if (disabled) return
    if (
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      (event.key.length === 1 || event.key === 'Backspace' || event.key === 'Delete')
    ) {
      const root = editorRef.current
      undoCaretRef.current = root ? currentCaretPosition(root) : undefined
    }
    const primaryUndoModifier =
      (event.metaKey && !event.ctrlKey) || (event.ctrlKey && !event.metaKey)
    const historyAction = event.shiftKey ? onRedo : onUndo
    if (
      event.key.toLowerCase() === 'z' &&
      primaryUndoModifier &&
      !event.altKey &&
      !event.repeat &&
      !event.nativeEvent.isComposing &&
      historyAction
    ) {
      event.preventDefault()
      const root = editorRef.current
      historyAction(root ? currentCaretPosition(root) : undefined)
      return
    }
    // While either mention popup is open it owns Enter/arrow keys; leave them to its document listener.
    if (mention.active || artifactMention.active || sessionMention.active) return
    if (
      event.key === 'Tab' &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !composingRef.current &&
      !event.nativeEvent.isComposing
    ) {
      const root = editorRef.current
      if (root) {
        const slots = Array.from(
          root.querySelectorAll<HTMLElement>('[data-composer-node-type="slot"]')
        )
        if (slots.length > 0) {
          const selection = window.getSelection()
          const anchor = selection?.anchorNode ?? null
          const currentIndex = anchor ? slots.findIndex((slot) => slot.contains(anchor)) : -1
          const target = event.shiftKey
            ? currentIndex > 0
              ? slots[currentIndex - 1]
              : undefined
            : currentIndex === -1
              ? slots[0]
              : currentIndex + 1 < slots.length
                ? slots[currentIndex + 1]
                : undefined
          if (target) {
            event.preventDefault()
            focusSlot(root, target)
            return
          }
        }
      }
    }
    if (
      (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
      onNavigateHistory &&
      !composingRef.current &&
      !event.nativeEvent.isComposing &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      const root = editorRef.current
      const selectionEligible = root ? hasCollapsedSelection(root) : false
      const direction = event.key === 'ArrowUp' ? 'previous' : 'next'
      const canStartBrowsing = direction === 'previous' && root ? caretIsAtStart(root) : false
      if (
        selectionEligible &&
        (isHistoryBrowsing || canStartBrowsing) &&
        onNavigateHistory(direction)
      ) {
        restoreHistoryCaretRef.current = true
        event.preventDefault()
        return
      }
    }
    // Backspace/Delete next to a chip removes the whole chip atomically (never edits its label).
    if (event.key === 'Backspace' || event.key === 'Delete') {
      const root = editorRef.current
      const chip = root && chipBesideCaret(root, event.key === 'Backspace' ? 'before' : 'after')
      if (chip) {
        event.preventDefault()
        undoCaretRef.current = currentCaretPosition(root)
        chip.remove()
        emitDocFromDom()
        return
      }
    }
    // Enter submits; Shift+Enter inserts a newline; IME composition never submits.
    if (
      event.key === 'Enter' &&
      !event.shiftKey &&
      !composingRef.current &&
      !event.nativeEvent.isComposing &&
      event.nativeEvent.keyCode !== 229
    ) {
      event.preventDefault()
      onSubmit()
    }
  }

  const handlePaste = (event: React.ClipboardEvent<HTMLDivElement>): void => {
    setPasteStatus(undefined)
    const activeRoot = editorRef.current
    undoCaretRef.current = activeRoot ? currentCaretPosition(activeRoot) : undefined
    // Forward first so the panel can route file attachments to its intake.
    onPaste(event)
    if (disabled || event.isDefaultPrevented()) return
    const messageFragment = readMessageClipboard(
      event.clipboardData?.getData('text/html') ?? '',
      event.clipboardData?.getData('text/plain') ?? '',
      mentionPreviewContext?.projectId ?? activeProjectId
    )
    const selected = activeRoot ? selectedRangeIn(activeRoot) : undefined
    if (messageFragment && activeRoot && selected) {
      event.preventDefault()
      const catalog = useSettingsStore.getState()
      if (messageFragment.nodes.some((node) => node.type === 'skill') && !catalog.skillsLoaded) {
        setPasteStatus({
          scope: pasteScope,
          message: t('Skills are loading. Paste again shortly.')
        })
        void catalog.loadSkills().catch(() => {
          setPasteStatus({
            scope: pasteScope,
            message: t('Could not load Skills. Try pasting again.')
          })
        })
        return
      }
      const { selection, range } = selected
      range.deleteContents()
      const skills = useSettingsStore
        .getState()
        .skills.filter(
          (skill) =>
            skill.available !== false &&
            (allowedSkillIds ? allowedSkillIds.includes(skill.id) : skill.enabled)
        )
      const availableIds = new Set(skills.map((skill) => skill.id))
      const remaining = domToDoc(activeRoot)
      const fragment = constrainMessageClipboard(messageFragment, remaining, availableIds)
      const retainedSkill = remaining.nodes.find((node) => node.type === 'skill')
      if (
        messageFragment.nodes.some((node) => node.type === 'skill' && !availableIds.has(node.id))
      ) {
        setPasteStatus({ scope: pasteScope, message: t('This Skill is no longer available.') })
      } else if (retainedSkill) {
        const otherSkill = messageFragment.nodes.find(
          (node) => node.type === 'skill' && node.id !== retainedSkill.id
        )
        if (otherSkill?.type === 'skill') {
          setPasteStatus({
            scope: pasteScope,
            message: t(
              '{{selected}} is still selected. {{pasted}} was pasted as text. To switch Skills, undo the paste, remove the selected Skill, and paste again.',
              {
                selected: retainedSkill.name,
                pasted: otherSkill.name
              }
            )
          })
        }
      }
      const staging = document.createElement('div')
      applyDocToDom(staging, fragment)
      const inserted = document.createDocumentFragment()
      inserted.append(...staging.childNodes)
      const last = inserted.lastChild
      range.insertNode(inserted)
      if (last) range.setStartAfter(last)
      range.collapse(true)
      selection.removeAllRanges()
      selection.addRange(range)
      resetComposition()
      emitDocFromDom()
      return
    }
    const internalFragment = parseComposerClipboardFragment(
      event.clipboardData?.getData(PASTED_TEXT_CLIPBOARD_TYPE) ?? ''
    )
    if (internalFragment && onLongTextPaste) {
      event.preventDefault()
      const root = editorRef.current
      const pastedTextNodes = root
        ? insertComposerClipboardFragmentAtCaret(root, internalFragment)
        : []
      if (root && pastedTextNodes.length > 0) {
        resetComposition()
        onLongTextPaste(domToDoc(root), pastedTextNodes, undoCaretRef.current)
        undoCaretRef.current = undefined
      }
      return
    }
    // For text, insert it as plain text ourselves to keep the contenteditable free of rich HTML.
    const text = event.clipboardData?.getData('text/plain') ?? ''
    if (text) {
      event.preventDefault()
      const root = editorRef.current
      if (onLongTextPaste && shouldAttachPastedText(text)) {
        const node: ComposerPastedTextNode = {
          type: 'pasted-text',
          id: crypto.randomUUID(),
          text
        }
        if (root && insertPastedTextAtCaret(root, node)) {
          resetComposition()
          onLongTextPaste(domToDoc(root), node, undoCaretRef.current)
          undoCaretRef.current = undefined
        }
      } else {
        if (root && insertPlainTextAtCaret(root, text)) {
          resetComposition()
          emitDocFromDom()
        }
      }
    }
  }

  const handleCopy = (event: React.ClipboardEvent<HTMLDivElement>): void => {
    const root = editorRef.current
    if (!root) return
    writeComposerClipboardSelection(root, doc, event)
  }

  const handleCut = (event: React.ClipboardEvent<HTMLDivElement>): void => {
    const root = editorRef.current
    if (!root || !writeComposerClipboardSelection(root, doc, event)) return
    undoCaretRef.current = currentCaretPosition(root)
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0) return
    const range = selection.getRangeAt(0)
    if (range.collapsed) {
      const marker = (event.target as HTMLElement).closest?.(
        '[data-composer-node-type="pasted-text"]'
      )
      if (!marker || !root.contains(marker) || !marker.parentNode) return
      const parent = marker.parentNode
      const offset = Array.prototype.indexOf.call(parent.childNodes, marker) as number
      marker.remove()
      range.setStart(parent, offset)
    } else {
      range.deleteContents()
    }
    range.collapse(true)
    selection.removeAllRanges()
    selection.addRange(range)
    emitDocFromDom()
  }

  // Replace the active `/query` token with a skill chip, then close the popup.
  const handleSelectSkill = (skill: SkillView): void => {
    const root = editorRef.current
    undoCaretRef.current = root ? currentCaretPosition(root) : undefined
    if (!mention.replaceTokenWith({ type: 'skill', id: skill.id, name: skill.displayName })) {
      undoCaretRef.current = undefined
    }
  }

  const handleSelectWslSetup = (): void => {
    mention.cancel()
    onSelectWslSetup?.()
  }

  // Replace the active `@query` token with an artifact chip, then close the popup.
  const handleSelectArtifact = (ref: PickedMention): void => {
    const root = editorRef.current
    undoCaretRef.current = root ? currentCaretPosition(root) : undefined
    if ('type' in ref && (ref.type === 'literature' || ref.type === 'literature-scope')) {
      if (!artifactMention.replaceTokenWith(ref)) undoCaretRef.current = undefined
      return
    }
    const artifact = ref as PickedArtifact
    if (
      !artifactMention.replaceTokenWith({
        type: 'artifact',
        id: artifact.id,
        sourceFileId: artifact.sourceFileId,
        name: artifact.name,
        path: artifact.path,
        source: artifact.source,
        mimeType: artifact.mimeType,
        versionId: artifact.versionId
      })
    )
      undoCaretRef.current = undefined
  }

  const handleSelectSession = (session: PickedSession): void => {
    const root = editorRef.current
    undoCaretRef.current = root ? currentCaretPosition(root) : undefined
    if (!sessionMention.replaceTokenWith(session)) undoCaretRef.current = undefined
  }

  return (
    <div className="group/editor relative min-w-0 pr-7">
      <div
        ref={editorRef}
        role="textbox"
        aria-multiline="true"
        aria-label={ariaLabel}
        aria-describedby={`${inputHelpDescriptionId} ${historyDescriptionId} ${historyStatusId}`}
        aria-disabled={disabled || undefined}
        aria-haspopup="listbox"
        aria-controls={mentionPopupOpen ? mentionListboxId : undefined}
        aria-activedescendant={mentionPopupOpen ? activeMentionOptionId : undefined}
        aria-autocomplete={mentionPopupOpen ? 'list' : undefined}
        contentEditable={!disabled}
        suppressContentEditableWarning
        data-placeholder={placeholder}
        data-inline-placeholder={showInlinePlaceholder ? 'true' : undefined}
        className={cn(
          composerEditorClassName,
          'transition-opacity duration-150 motion-reduce:transition-none',
          showInlinePlaceholder &&
            'after:pointer-events-none after:text-muted-foreground after:content-[attr(data-placeholder)] has-[[data-dictation-preview]]:after:hidden',
          hasPreviewText ? 'opacity-0' : 'opacity-100',
          className
        )}
        onInput={handleInput}
        onBeforeInput={() => {
          const root = editorRef.current
          if (!composingRef.current) {
            undoCaretRef.current = root ? currentCaretPosition(root) : undefined
          }
        }}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        onCopy={handleCopy}
        onCut={handleCut}
        onCompositionStart={() => {
          const root = editorRef.current
          undoCaretRef.current = root ? currentCaretPosition(root) : undefined
          composingRef.current = true
          setIsComposing(true)
        }}
        onCompositionEnd={() => {
          composingRef.current = false
          setIsComposing(false)
          emitDocFromDom()
        }}
        onBlur={() => {
          if (!composingRef.current) return
          composingRef.current = false
          setIsComposing(false)
          if (!disabled) emitDocFromDom()
        }}
      />
      <div
        aria-hidden="true"
        data-testid="composer-prompt-preview"
        data-visible={hasPreviewText ? 'true' : 'false'}
        onTransitionEnd={() => {
          if (!hasPreviewText) setRenderedPreviewText('')
        }}
        className={cn(
          'pointer-events-none absolute inset-x-0 top-0 py-1.5 pr-7 text-[15px] leading-relaxed text-muted-foreground transition-opacity duration-150 motion-reduce:transition-none',
          hasPreviewText ? 'opacity-100' : 'opacity-0'
        )}
      >
        <span className="line-clamp-2 break-words">{renderedPreviewText}</span>
      </div>
      {pasteStatus?.scope === pasteScope ? (
        <div role="status" className="text-xs text-muted-foreground">
          {pasteStatus.message}
        </div>
      ) : null}
      <span id={inputHelpDescriptionId} className="sr-only">
        {placeholder}
      </span>
      <span id={historyDescriptionId} className="sr-only">
        {t('At the start of the input, use Up and Down Arrow to browse prompt history.')}
      </span>
      <span id={historyStatusId} role="status" aria-live="polite" className="sr-only">
        {historyStatus}
      </span>
      {!isComposing && !hasVisibleContent && !hasPastedText ? (
        <div
          aria-hidden="true"
          className={cn(
            composerPlaceholderClassName,
            'group-has-[[data-dictation-preview]]/editor:invisible transition-opacity duration-150 motion-reduce:transition-none',
            hasPreviewText ? 'opacity-0' : 'opacity-100'
          )}
        >
          {placeholder}
        </div>
      ) : null}
      <Popover>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t('Input help')}
            className="absolute right-0 top-0 size-6 text-muted-foreground"
          >
            <CircleHelp className="size-3.5" aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverPanel
          aria-label={t('Input help')}
          side="top"
          align="end"
          className="w-72 max-w-[calc(100vw-2rem)]"
          bodyClassName="p-3"
        >
          <div className="space-y-2">
            <p className="font-medium">{t('Input help')}</p>
            <p className="whitespace-normal">{placeholder}</p>
          </div>
        </PopoverPanel>
      </Popover>
      {mention.active ? (
        <SkillMentionPopup
          composingRef={composingRef}
          query={mention.query}
          allowedSkillIds={allowedSkillIds}
          listboxId={mentionListboxId}
          onActiveOptionIdChange={setActiveMentionOptionId}
          onSelect={handleSelectSkill}
          onSelectWslSetup={onSelectWslSetup ? handleSelectWslSetup : undefined}
          onClose={mention.cancel}
        />
      ) : null}
      {artifactMention.active ? (
        <ArtifactMentionPopup
          composingRef={composingRef}
          query={artifactMention.query}
          selectionKey={artifactMention.selectionKey}
          onSelect={handleSelectArtifact}
          onAttachmentSelected={() => {
            artifactMention.replaceTokenWith({ type: 'text', text: '' })
          }}
          onClose={artifactMention.cancel}
          listboxId={mentionListboxId}
          onActiveOptionIdChange={setActiveMentionOptionId}
        />
      ) : null}
      {sessionMention.active ? (
        <SessionMentionPopup
          currentSessionId={mentionPreviewContext?.sessionId ?? null}
          composingRef={composingRef}
          query={sessionMention.query}
          onSelect={handleSelectSession}
          onClose={sessionMention.cancel}
          listboxId={mentionListboxId}
          onActiveOptionIdChange={setActiveMentionOptionId}
        />
      ) : null}
    </div>
  )
}
