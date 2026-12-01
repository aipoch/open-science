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

function beginning(text: string, limit: number): string {
  if (text.length <= limit) return text
  const prefix = text.slice(0, limit)
  const boundary = Math.max(prefix.lastIndexOf('\n\n'), prefix.lastIndexOf('. ') + 1)
  return (
    (boundary > limit / 3 ? prefix.slice(0, boundary) : prefix.replace(/\s+\S*$/u, '')).trimEnd() +
    ' …'
  )
}

// Preserve the Markdown section that contains the chosen passage, including lists and
// subheadings. The selection stays inside this answer even when other turns share a heading.
function answerReading(markdown: string, quote?: string): string {
  const text = markdown.replace(/\r\n?/gu, '\n')
  const selected = quote?.replace(/\r\n?/gu, '\n')
  const at = selected ? text.indexOf(selected) : -1
  const budget = 6000
  if (!selected || at < 0) return beginning(text, budget)

  const headings: { start: number; depth: number }[] = []
  let cursor = 0
  for (const token of marked.lexer(text)) {
    const start = text.indexOf(token.raw, cursor)
    if (start < 0) continue
    if (token.type === 'heading') headings.push({ start, depth: token.depth })
    cursor = start + token.raw.length
  }
  const heading = headings.findLast((h) => h.start <= at)
  let start = heading?.start ?? 0
  // Keep the introductory paragraph when the selection is in the first section.
  if (heading === headings[0] && start < 800) start = 0
  // A quote in the introduction leads into its first research section.
  const section = heading ?? headings[0]
  const next =
    section &&
    headings.find((h) => h.start > Math.max(at, section.start) && h.depth <= section.depth)
  const end = Math.max(at + selected.length, next?.start ?? text.length)
  if (end - start <= budget) return text.slice(start, end).trim()

  // A late quotation in a long section must survive the sharing limit.
  if (at + selected.length - start > budget / 2) {
    start = Math.max(start, at - 1200)
    const paragraph = text.indexOf('\n\n', start)
    if (paragraph >= start && paragraph < at) start = paragraph + 2
  }
  const prefix = text.slice(start, at + selected.length)
  return prefix + beginning(text.slice(at + selected.length, end), budget - prefix.length)
}

/** Both bookends share the real question and accepted reply from the selected branch. */
export function sceneSessionExchange(
  session?: ResearchVideoSessionSource,
  excerpt?: { messageId: string; text: string }
): string {
  const messages =
    session?.messages.filter((m) => m.workspaceVisible !== false && m.md.trim()) ?? []
  const assistant = (m: (typeof messages)[number]): boolean =>
    m.role === 'assistant' || m.role === 'agent'
  let index = excerpt
    ? messages.findIndex(
        (m) => assistant(m) && m.id === excerpt.messageId && m.md.includes(excerpt.text)
      )
    : -1
  if (index < 0) index = messages.findLastIndex(assistant)
  const answer = messages[index]
  const question = messages
    .slice(0, answer ? index : messages.length)
    .findLast((m) => m.role === 'user')
  const text = answer
    ? answerReading(answer.md, answer.id === excerpt?.messageId ? excerpt.text : undefined)
    : ''
  const rows = []
  // Keep a concise question when the selected reply fills the window. A shorter reply
  // can draw more of its own question into view without including other conversations.
  if (question)
    rows.push({
      role: 'user',
      id: question.id,
      text: beginning(question.md, Math.max(620, 3200 - text.length))
    })
  if (answer) rows.push({ role: 'assistant', id: answer.id, text })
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
