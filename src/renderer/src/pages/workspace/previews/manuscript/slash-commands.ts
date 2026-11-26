import { blockAt, editorRange } from './selection-overlays'
import type { ManuscriptBlockStyle } from './block-format'

export type SlashCommand = ManuscriptBlockStyle | 'table'
export const slashGroups = [
  ['p', 'h1', 'h2', 'h3', 'ol', 'ul', 'pre', 'blockquote'],
  ['task', 'table', 'h4', 'h5', 'h6']
] as const satisfies readonly (readonly SlashCommand[])[]

// Keep slash queries as ordinary, undoable text. Only consume a standalone
// paragraph with the caret at its end, never a slash embedded in prose or code.
export function slashRange(host: HTMLElement): Range | null {
  const caret = editorRange(host)
  if (!caret?.collapsed || !(caret.startContainer instanceof Text)) return null
  const text = caret.startContainer
  if (caret.startOffset !== text.length || !/^\/[^/\r\n]{0,64}$/u.test(text.data)) return null
  const block = blockAt(host, caret)
  if (!block.matches('p,div') || block.closest('li,blockquote,pre,code,table')) return null
  if (
    block === host ? text !== host.firstChild || text.nextSibling : block.textContent !== text.data
  )
    return null
  const query = caret.cloneRange()
  query.setStart(text, 0)
  return query
}

export function positionSlashMenu(
  range: Range,
  sheet: HTMLElement,
  port: HTMLElement
): {
  top: number
  left: number
  maxHeight: number
  flip: boolean
  hintLeft: number
  hintTop: number
} {
  const bounds = sheet.getBoundingClientRect()
  const viewport = port.getBoundingClientRect()
  const anchor = range.getBoundingClientRect?.() ?? bounds
  const gap = 4
  const below = viewport.bottom - anchor.bottom - gap * 2
  const above = anchor.top - viewport.top - gap * 2
  const flip = below < 180 && above > below
  return {
    top: (flip ? anchor.top - gap : anchor.bottom + gap) - bounds.top,
    left: Math.max(0, Math.min(anchor.left - bounds.left, bounds.width - 232)),
    maxHeight: Math.max(0, flip ? above : below),
    flip,
    hintLeft: anchor.right - bounds.left,
    hintTop: anchor.top - bounds.top
  }
}
