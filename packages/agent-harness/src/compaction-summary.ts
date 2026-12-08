import type { AgentMessage } from './session-types'

const headings = ['Goal', 'Progress', 'Evidence', 'Next'] as const

const checkpoint = (sections: readonly string[]): string =>
  headings.map((heading, index) => `## ${heading}\n${sections[index]}`).join('\n')

export function normalizeSummary(text: string): string | undefined {
  const parts = text
    .trim()
    .split(/^ {0,3}#{1,6}[ \t]+(Goal|Progress|Evidence|Next)[ \t]*(?:#+[ \t]*)?$/im)
  if (parts.length !== 9) return undefined
  const sections = headings.map((_heading, index) => parts[2 * index + 2].trim())
  const fence = parts[0].match(/^ {0,3}(`{3,}|~{3,})(?:markdown|md)?[ \t]*$/im)?.[1]
  const lastLine = sections[3].lastIndexOf('\n') + 1
  if (fence && sections[3].slice(lastLine).trim() === fence)
    sections[3] = sections[3].slice(0, lastLine).trimEnd()
  if (
    headings.some(
      (heading, index) =>
        parts[2 * index + 1].toLowerCase() !== heading.toLowerCase() || !sections[index]
    )
  )
    return undefined
  return checkpoint(sections)
}

export function wrapSummaryText(text: string): string {
  return checkpoint([
    'Continue the current task.',
    `Unstructured model checkpoint\n${text.replace(/^/gm, '> ')}`,
    'See the checkpoint excerpt above.',
    'Follow the latest user request and verify any uncertain outcomes.'
  ])
}

const excerpt = (message: AgentMessage | undefined, limit: number): string => {
  let text = ''
  for (const block of message?.content ?? []) {
    if (block.type !== 'text') continue
    text += block.text.slice(0, limit + 1 - text.length)
    if (text.length > limit) return `${text.slice(0, limit).trimEnd()}…`
    text += '\n'
  }
  return text.trim()
}

/** Build a small checkpoint from recorded evidence without replaying tools or inventing outcomes. */
export async function extractSummary(
  source: readonly AgentMessage[],
  fits: (text: string) => Promise<boolean>
): Promise<{ text: string; fitsBudget: boolean }> {
  const previous = source.findLast((message) => message.role === 'summary')
  const requests = source.filter((message) => message.role === 'user').slice(-3)
  const results = source.filter((message) => message.role === 'tool').slice(-8)
  const invocationIds = new Set(results.map((message) => message.invocationId))
  const names = new Map<string, string>()
  for (const message of source)
    for (const call of message.calls ?? []) {
      const id = `${message.id}/${call.id}`
      if (invocationIds.has(id)) names.set(id, call.name)
    }
  const evidence = results.map((message) => {
    const id = message.invocationId!
    const outcome = message.isError ? 'returned an error' : 'returned a result'
    return `- ${JSON.stringify(names.get(id) ?? 'Tool')} ${outcome} (invocationId=${JSON.stringify(id)}).`
  })
  const fallback = (goal: string, prior: string, toolEvidence: string[]): string =>
    checkpoint([
      ['Automatic fallback checkpoint extracted from saved history.', goal]
        .filter(Boolean)
        .join('\n'),
      prior ? `Previous checkpoint excerpt\n${JSON.stringify(prior)}` : 'See saved results.',
      toolEvidence.join('\n') || 'See the session history.',
      'Follow the latest request. Reuse recorded results.'
    ])
  const earlierRequests = requests
    .map((message) => excerpt(message, 240))
    .filter(Boolean)
    .map((text) => `- Earlier user request ${JSON.stringify(text)}`)
  const full = fallback(earlierRequests.join('\n'), excerpt(previous, 1024), evidence)
  if (await fits(full)) return { text: full, fitsBudget: true }
  const short = fallback(earlierRequests.at(-1) ?? '', excerpt(previous, 192), evidence.slice(-1))
  if (await fits(short)) return { text: short, fitsBudget: true }
  const text = fallback('', '', [])
  return { text, fitsBudget: await fits(text) }
}
