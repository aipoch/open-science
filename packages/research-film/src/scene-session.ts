import { z } from 'zod'
import { marked, type Token } from 'marked'
import type { ResearchVideoSessionSource } from './source.js'

function escape(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

// Emit only the formatting used by the static chat. Files, links and embedded HTML stay inert.
function render(tokens: Token[] = []): string {
  return tokens
    .map((token) => {
      switch (token.type) {
        case 'space':
          return ''
        case 'br':
          return '<br>'
        case 'hr':
          return '<hr>'
        case 'code':
          return '<pre><code>' + escape(token.text) + '</code></pre>'
        case 'codespan':
          return '<code>' + escape(token.text) + '</code>'
        case 'list': {
          const tag = token.ordered ? 'ol' : 'ul'
          return (
            '<' +
            tag +
            '>' +
            token.items
              .map((item: { tokens: Token[] }) => '<li>' + render(item.tokens) + '</li>')
              .join('') +
            '</' +
            tag +
            '>'
          )
        }
        case 'paragraph':
        case 'strong':
        case 'em':
        case 'blockquote':
        case 'heading': {
          const tag =
            token.type === 'paragraph'
              ? 'p'
              : token.type === 'heading'
                ? 'h' + token.depth
                : token.type
          return '<' + tag + '>' + render(token.tokens) + '</' + tag + '>'
        }
        case 'link':
          return render(token.tokens)
        case 'image':
          return escape(token.text)
        case 'text':
          return token.tokens ? render(token.tokens) : escape(token.text)
        default:
          return escape(token.raw)
      }
    })
    .join('')
}

export const sceneExcerptSchema = z.object({
  messageId: z.string().min(1),
  text: z.string().trim().min(1).max(650),
  questionText: z.string().trim().min(1).max(160).optional()
})

export const SCENE_EXCERPT_PROMPT =
  'For the workspace excerpt, copy a self-contained passage of up to 650 characters verbatim from a visible, accepted assistant message and include its messageId. A complete short reply is valid. Only if the passage needs context, include questionText: the shortest verbatim phrase needed from the preceding human question (up to 160 characters).'

/** Resolve only text selected for sharing; never substitute an adjacent turn or expand the quote. */
export function sceneExcerptRows(
  session: ResearchVideoSessionSource | undefined,
  excerpt: z.infer<typeof sceneExcerptSchema>
): Array<{ role: 'user' | 'assistant'; id: string; text: string }> {
  const messages =
    session?.messages.filter((m) => m.workspaceVisible !== false && m.md.trim()) ?? []
  const at = messages.findIndex(
    (m) =>
      (m.role === 'assistant' || m.role === 'agent') &&
      m.id === excerpt.messageId &&
      m.md.includes(excerpt.text)
  )
  if (at < 0)
    throw new Error(
      'Copy the workspace excerpt verbatim from the accepted assistant message and use its messageId.'
    )
  const answer = { role: 'assistant' as const, id: excerpt.messageId, text: excerpt.text }
  if (!excerpt.questionText) return [answer]
  const question = messages.slice(0, at).findLast((m) => m.role === 'user')
  if (!question || !question.md.includes(excerpt.questionText))
    throw new Error(
      'Copy questionText verbatim from the human question paired with the selected answer, or omit it.'
    )
  return [{ role: 'user', id: question.id, text: excerpt.questionText }, answer]
}

export function sceneSessionExchange(
  session?: ResearchVideoSessionSource,
  excerpt?: z.infer<typeof sceneExcerptSchema>
): string {
  if (!excerpt) return ''
  const rows = sceneExcerptRows(session, excerpt)
  return rows
    .map(
      (row) =>
        '<article data-slot="message-scroller-item" data-film-role="' +
        row.role +
        '" data-message-id="' +
        escape(row.id) +
        '" class="text-sm leading-relaxed md:text-[15px]"><div class="agent-markdown">' +
        render(marked.lexer(row.text)) +
        '</div></article>'
    )
    .join('')
}
