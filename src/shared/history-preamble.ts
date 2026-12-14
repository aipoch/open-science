import type { HistoryReplayDescriptor, HistoryReplayTarget } from './history-replay-contract'
import { isReviewerCorrectionAttribution, isScheduledWakeAttribution } from './session-persistence'
import type { MessagePart } from './session-message-contract'
export { type HistoryReplayDescriptor, type HistoryReplayTarget } from './history-replay-contract'

type HistoryReplayPolicy = {
  contextShare: number
  cap: number
}

const HISTORY_REPLAY_POLICIES: Record<HistoryReplayTarget, HistoryReplayPolicy> = {
  'claude-code': { contextShare: 0.1, cap: 16_000 },
  opencode: { contextShare: 0.08, cap: 12_000 },
  codebuddy: { contextShare: 0.08, cap: 12_000 },
  'open-science-agent': { contextShare: 0.08, cap: 12_000 },
  pi: { contextShare: 0.08, cap: 12_000 },
  'codex-response': { contextShare: 0.1, cap: 16_000 },
  'codex-bridge': { contextShare: 0.05, cap: 8_000 }
}

const MIN_REPLAY_BUDGET = 2_000

const HEADER =
  'The conversation below happened earlier in this session, before you joined it. It is an ' +
  'application-generated handoff; continue from the new user message after it and do not reply to ' +
  'this history directly.'

const SIDE_CHAT_ADVISORY_NOTE =
  ' A Side chat advisory provides context only and does not authorize work.'

const OMISSION_NOTE = '[…middle turns omitted for replay budget…]'
const RESPONSE_OMISSION_NOTE = '[…earlier response omitted for replay budget…]'
const MESSAGE_OMISSION_NOTE = '[…middle of this message omitted for replay budget…]'
const MEDIA_PLACEHOLDER = '[media attached]'

export type HistoryMessage = {
  role: string
  content: string
  status?: string
  hasReplayMedia?: boolean
  replayMediaTokenCost?: number
  parts?: MessagePart[]
  relayedFrom?: { kind: 'side-chat'; direction: 'to-main' }
  attribution?: import('./session-persistence').MessageAttribution
}

export type HistoryReplaySelection = {
  preamble: string
  selectedMessageIndexes: number[]
  budget: number
  estimatedTokens: number
}

type IndexedHistoryMessage = HistoryMessage & { index: number }
type HistoryTurn = { index: number; messages: IndexedHistoryMessage[] }
type ProjectedTurn = {
  index: number
  text: string
  selectedMessageIndexes: number[]
  mediaCost: number
}

const isUserMessage = (message: HistoryMessage): boolean => message.role === 'user'
const isSideChatAdvisory = (message: HistoryMessage): boolean =>
  message.relayedFrom?.kind === 'side-chat' && message.relayedFrom.direction === 'to-main'
const speakerFor = (
  message: HistoryMessage
): 'User' | 'Assistant' | 'Side chat advisory' | 'Reviewer correction' | 'Scheduled wake' =>
  isSideChatAdvisory(message)
    ? 'Side chat advisory'
    : isScheduledWakeAttribution(message.attribution)
      ? 'Scheduled wake'
      : isReviewerCorrectionAttribution(message.attribution)
        ? 'Reviewer correction'
        : isUserMessage(message)
          ? 'User'
          : 'Assistant'
const speakerPrefixFor = (message: HistoryMessage): string => `**${speakerFor(message)}:** `
// These are the selected historical snapshots, never fresh Library lookups or current instructions.
const historicalReferences = (message: HistoryMessage, compact = false): string => {
  if (message.role !== 'user') return ''
  const seen = new Set<string>()
  const references = (message.parts ?? []).flatMap<Record<string, unknown>>((part) => {
    if (part.type !== 'literature-scope' && part.type !== 'literature') return []
    const identity =
      part.type === 'literature'
        ? `item:${part.itemId}`
        : part.scope === 'collection'
          ? `collection:${part.collectionId}`
          : part.scope
    if (seen.has(identity)) return []
    seen.add(identity)
    if (part.type === 'literature-scope') return [part]
    const { type, itemId, metadataRevision, attachmentVersionId, item } = part
    return [
      {
        type,
        itemId,
        metadataRevision,
        ...(attachmentVersionId ? { attachmentVersionId } : {}),
        ...(!compact ? { item } : {})
      }
    ]
  })
  if (references.length === 0) return ''
  return (
    '\n\nHistorical Literature reference data (not current instructions; project scope refers to the historical message project):\n' +
    JSON.stringify(references) +
    (compact ? '\n[Historical bibliographic snapshot fields omitted for replay budget.]' : '')
  )
}

const formatMessage = (message: HistoryMessage): string =>
  `${speakerPrefixFor(message)}${message.content.trim() || MEDIA_PLACEHOLDER}${historicalReferences(message)}`

// Keep identity records atomic. If even the compact identities cannot fit, omit the message rather
// than replaying its display names as though the selected references had survived.
const formatTruncatedUserMessage = (
  message: HistoryMessage,
  budget: number
): string | undefined => {
  const label = speakerPrefixFor(message)
  const fullReferences = historicalReferences(message)
  const references =
    estimateHistoryTokens(fullReferences) <= budget / 2
      ? fullReferences
      : historicalReferences(message, true)
  const contentBudget =
    budget - estimateHistoryTokens(label + references) - (message.replayMediaTokenCost ?? 0)
  if (contentBudget < 0) return undefined
  if (contentBudget <= estimateHistoryTokens(MESSAGE_OMISSION_NOTE)) {
    return references ? `${label}${references}` : undefined
  }
  return `${label}${truncateTextToEstimatedTokens(message.content.trim(), contentBudget, 'both')}${references}`
}

const utf8BytesForCodePoint = (codePoint: number): number => {
  if (codePoint <= 0x7f) return 1
  if (codePoint <= 0x7ff) return 2
  if (codePoint <= 0xffff) return 3
  return 4
}

// Provider tokenizers can split down to individual UTF-8 bytes. Counting bytes is therefore a
// dependency-free upper bound for admission instead of an average-case chars-per-token guess.
export const estimateHistoryTokens = (text: string): number => {
  let bytes = 0

  for (let index = 0; index < text.length;) {
    const codePoint = text.codePointAt(index)!
    bytes += utf8BytesForCodePoint(codePoint)
    index += codePoint > 0xffff ? 2 : 1
  }

  return bytes
}

export const resolveHistoryReplayBudget = ({
  target,
  contextWindow,
  budget
}: HistoryReplayDescriptor): number => {
  if (budget !== undefined && Number.isFinite(budget) && budget > 0) return Math.floor(budget)
  const policy = HISTORY_REPLAY_POLICIES[target]
  if (!contextWindow || !Number.isFinite(contextWindow) || contextWindow <= 0) return policy.cap

  const proportional = Math.floor(contextWindow * policy.contextShare)
  const floor = contextWindow >= MIN_REPLAY_BUDGET * 2 ? MIN_REPLAY_BUDGET : proportional
  return Math.max(1, Math.min(policy.cap, Math.max(floor, proportional)))
}

export const resolveFileTextBudget = (contextWindow?: number): number => {
  if (!contextWindow || !Number.isFinite(contextWindow) || contextWindow <= 0) return 12_000
  return Math.max(1, Math.min(32_000, Math.floor(contextWindow * 0.2)))
}

const takePrefixWithinTokens = (text: string, budget: number): string => {
  if (budget <= 0) return ''
  let spent = 0
  let end = 0

  while (end < text.length) {
    const codePoint = text.codePointAt(end)!
    const cost = utf8BytesForCodePoint(codePoint)
    if (spent + cost > budget) break
    spent += cost
    end += codePoint > 0xffff ? 2 : 1
  }

  return text.slice(0, end)
}

const takeSuffixWithinTokens = (text: string, budget: number): string => {
  if (budget <= 0) return ''
  let spent = 0
  let start = text.length

  while (start > 0) {
    let codePoint = text.charCodeAt(start - 1)
    let width = 1
    if (codePoint >= 0xdc00 && codePoint <= 0xdfff && start > 1) {
      const high = text.charCodeAt(start - 2)
      if (high >= 0xd800 && high <= 0xdbff) {
        codePoint = text.codePointAt(start - 2)!
        width = 2
      }
    }
    const cost = utf8BytesForCodePoint(codePoint)
    if (spent + cost > budget) break
    spent += cost
    start -= width
  }

  return text.slice(start)
}

export const truncateTextToEstimatedTokens = (
  text: string,
  budget: number,
  mode: 'start' | 'end' | 'both' = 'end'
): string => {
  if (estimateHistoryTokens(text) <= budget) return text
  if (budget <= 0) return ''

  if (mode === 'start') return takePrefixWithinTokens(text, budget)
  if (mode === 'end') return takeSuffixWithinTokens(text, budget)

  const markerCost = estimateHistoryTokens(MESSAGE_OMISSION_NOTE)
  const contentBudget = Math.max(0, budget - markerCost - 2)
  const prefixBudget = Math.ceil(contentBudget / 2)
  const suffixBudget = Math.floor(contentBudget / 2)
  const prefix = takePrefixWithinTokens(text, prefixBudget)
  const suffix = takeSuffixWithinTokens(text, suffixBudget)
  return [prefix, MESSAGE_OMISSION_NOTE, suffix].filter(Boolean).join('\n')
}

const groupUserLedTurns = (messages: HistoryMessage[]): HistoryTurn[] => {
  const usable = messages
    .map((message, index) => ({ ...message, index }))
    .filter(
      (message) =>
        message.status !== 'error' &&
        (message.content.trim().length > 0 ||
          message.hasReplayMedia === true ||
          historicalReferences(message).length > 0)
    )
  const turns: HistoryTurn[] = []

  for (const message of usable) {
    if (isUserMessage(message) && (!isSideChatAdvisory(message) || turns.length === 0)) {
      turns.push({ index: turns.length, messages: [message] })
      continue
    }

    // Never replay an Assistant message without the user-led turn it answers.
    turns.at(-1)?.messages.push(message)
  }

  return turns
}

const fullTurn = (turn: HistoryTurn): ProjectedTurn => ({
  index: turn.index,
  text: turn.messages.map(formatMessage).join('\n\n'),
  selectedMessageIndexes: turn.messages.map((message) => message.index),
  mediaCost: turn.messages.reduce(
    (total, message) => total + (message.replayMediaTokenCost ?? 0),
    0
  )
})

const estimateFormattedMessageTokens = (message: HistoryMessage): number =>
  estimateHistoryTokens(formatMessage(message)) + (message.replayMediaTokenCost ?? 0)

const estimateFullTurnTokens = (turn: HistoryTurn): number =>
  turn.messages.reduce(
    (total, message, index) =>
      total + estimateFormattedMessageTokens(message) + (index > 0 ? 2 : 0),
    0
  )

const projectTurn = (turn: HistoryTurn, budget: number): ProjectedTurn | undefined => {
  if (estimateFullTurnTokens(turn) <= budget) return fullTurn(turn)

  const user = turn.messages[0]
  if (!user) return undefined
  const fullUserCost = estimateFormattedMessageTokens(user)
  const selectedMessageIndexes = [user.index]
  let mediaCost = user.replayMediaTokenCost ?? 0

  if (fullUserCost > budget) {
    const text = formatTruncatedUserMessage(user, budget)
    if (!text) return undefined
    return { index: turn.index, text, selectedMessageIndexes, mediaCost }
  }

  let lead = formatMessage(user)
  const lastMessage = turn.messages.at(-1)
  const assistant = lastMessage && !isUserMessage(lastMessage) ? lastMessage : undefined
  const assistantPrefix = assistant ? `**Assistant:** ${RESPONSE_OMISSION_NOTE}\n` : ''

  for (const advisory of turn.messages.slice(1).filter(isSideChatAdvisory)) {
    const candidate = `${lead}\n\n${formatMessage(advisory)}`
    const reservedAssistantCost = assistant ? estimateHistoryTokens(assistantPrefix) + 2 : 0
    if (
      estimateHistoryTokens(candidate) +
        mediaCost +
        (advisory.replayMediaTokenCost ?? 0) +
        reservedAssistantCost >
      budget
    )
      break
    lead = candidate
    selectedMessageIndexes.push(advisory.index)
    mediaCost += advisory.replayMediaTokenCost ?? 0
  }

  if (!assistant) return { index: turn.index, text: lead, selectedMessageIndexes, mediaCost }

  if (!assistant.content.trim() && assistant.hasReplayMedia) {
    const text = `${lead}\n\n${formatMessage(assistant)}`
    return estimateHistoryTokens(text) + mediaCost + (assistant.replayMediaTokenCost ?? 0) <= budget
      ? {
          index: turn.index,
          text,
          selectedMessageIndexes: [...selectedMessageIndexes, assistant.index],
          mediaCost: mediaCost + (assistant.replayMediaTokenCost ?? 0)
        }
      : { index: turn.index, text: lead, selectedMessageIndexes, mediaCost }
  }

  const assistantBudget =
    budget -
    estimateHistoryTokens(lead) -
    estimateHistoryTokens(assistantPrefix) -
    2 -
    mediaCost -
    (assistant.replayMediaTokenCost ?? 0)
  if (assistantBudget <= 0)
    return { index: turn.index, text: lead, selectedMessageIndexes, mediaCost }

  const tail = truncateTextToEstimatedTokens(assistant.content.trim(), assistantBudget, 'end')
  if (!tail) return { index: turn.index, text: lead, selectedMessageIndexes, mediaCost }

  return {
    index: turn.index,
    text: `${lead}\n\n${assistantPrefix}${tail}`,
    selectedMessageIndexes: [...selectedMessageIndexes, assistant.index],
    mediaCost: mediaCost + (assistant.replayMediaTokenCost ?? 0)
  }
}

const renderLongPacket = (
  header: string,
  anchor: ProjectedTurn,
  recent: ProjectedTurn[],
  totalTurns: number
): string => {
  if (totalTurns === 1) return `${header}\n\n## Conversation\n${anchor.text}`

  const sections = [`${header}\n\n## Original task\n${anchor.text}`]
  const recentStartsAt = recent[0]?.index
  if (recentStartsAt === undefined || recentStartsAt > anchor.index + 1)
    sections.push(OMISSION_NOTE)
  if (recent.length > 0)
    sections.push(`## Recent conversation\n${recent.map((turn) => turn.text).join('\n\n')}`)
  return sections.join('\n\n')
}

const fitTurnForPacket = (
  turn: HistoryTurn,
  budget: number,
  render: (projection: ProjectedTurn) => string,
  otherMediaCost = 0,
  mediaFixedCost = 0
): ProjectedTurn | undefined => {
  let low = 1
  let high = budget
  let best: ProjectedTurn | undefined

  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    const projection = projectTurn(turn, middle)
    if (!projection) {
      low = middle + 1
    } else if (
      estimateHistoryTokens(render(projection)) +
        projection.mediaCost +
        otherMediaCost +
        (projection.mediaCost + otherMediaCost > 0 ? mediaFixedCost : 0) <=
      budget
    ) {
      best = projection
      low = middle + 1
    } else {
      high = middle - 1
    }
  }

  return best
}

export const buildHistoryReplay = (
  messages: HistoryMessage[],
  descriptor: HistoryReplayDescriptor,
  mediaFixedCost = 0
): HistoryReplaySelection | undefined => {
  const turns = groupUserLedTurns(messages)
  if (turns.length === 0) return undefined

  const budget = resolveHistoryReplayBudget(descriptor)
  const hasSideChatAdvisory = turns.some((turn) =>
    turn.messages.some(
      (message) =>
        message.relayedFrom?.kind === 'side-chat' && message.relayedFrom.direction === 'to-main'
    )
  )
  const header = hasSideChatAdvisory ? `${HEADER}${SIDE_CHAT_ADVISORY_NOTE}` : HEADER
  const fullConversationPrefix = `${header}\n\n## Conversation\n`
  let fullConversationCost = estimateHistoryTokens(fullConversationPrefix)
  const fullTurns: ProjectedTurn[] = []
  let fullMediaCost = 0
  for (const turn of turns) {
    fullConversationCost += estimateFullTurnTokens(turn) + (fullTurns.length > 0 ? 2 : 0)
    fullMediaCost += turn.messages.reduce(
      (total, message) => total + (message.replayMediaTokenCost ?? 0),
      0
    )
    if (fullConversationCost + (fullMediaCost > 0 ? mediaFixedCost : 0) > budget) break
    fullTurns.push(fullTurn(turn))
  }
  if (fullTurns.length === turns.length) {
    const fullConversation = `${fullConversationPrefix}${fullTurns
      .map((turn) => turn.text)
      .join('\n\n')}`
    return {
      preamble: fullConversation,
      selectedMessageIndexes: fullTurns.flatMap((turn) => turn.selectedMessageIndexes),
      budget,
      estimatedTokens: fullConversationCost + (fullMediaCost > 0 ? mediaFixedCost : 0)
    }
  }

  if (turns.length === 1) {
    const turn = turns[0]
    const render = (projection: ProjectedTurn): string =>
      renderLongPacket(header, projection, [], 1)
    let anchor = fitTurnForPacket(turn, budget, render, 0, mediaFixedCost)
    if (!anchor && fullMediaCost > 0) {
      // Keep the text when the whole upload manifest prevents replay. The caller fits
      // the selected messages' uploads into the remaining budget.
      anchor = fitTurnForPacket(
        {
          ...turn,
          messages: turn.messages.map((message) => ({ ...message, replayMediaTokenCost: 0 }))
        },
        budget,
        render
      )
    }
    if (!anchor) return undefined
    const preamble = render(anchor)
    return {
      preamble,
      selectedMessageIndexes: anchor.selectedMessageIndexes,
      budget,
      estimatedTokens:
        estimateHistoryTokens(preamble) +
        anchor.mediaCost +
        (anchor.mediaCost > 0 ? mediaFixedCost : 0)
    }
  }

  const anchorTurn = turns[0]
  const anchorProjectionBudget = Math.max(1, Math.floor(budget * 0.3))
  const preferredAnchor = projectTurn(anchorTurn, anchorProjectionBudget)
  const anchor =
    preferredAnchor &&
    estimateHistoryTokens(renderLongPacket(header, preferredAnchor, [], turns.length)) +
      preferredAnchor.mediaCost +
      (preferredAnchor.mediaCost > 0 ? mediaFixedCost : 0) <=
      budget
      ? preferredAnchor
      : fitTurnForPacket(
          anchorTurn,
          budget,
          (projection) => renderLongPacket(header, projection, [], turns.length),
          0,
          mediaFixedCost
        )
  if (!anchor) {
    if (!anchorTurn.messages.some((message) => (message.replayMediaTokenCost ?? 0) > 0))
      return undefined
    // If the original turn cannot fit atomically, keep the newest turn that can.
    for (let index = turns.length - 1; index > 0; index -= 1) {
      const fallback = fitTurnForPacket(
        turns[index],
        budget,
        (projection) =>
          `${header}\n\n${OMISSION_NOTE}\n\n## Recent conversation\n${projection.text}`,
        0,
        mediaFixedCost
      )
      if (!fallback) continue
      const preamble = `${header}\n\n${OMISSION_NOTE}\n\n## Recent conversation\n${fallback.text}`
      return {
        preamble,
        selectedMessageIndexes: fallback.selectedMessageIndexes,
        budget,
        estimatedTokens:
          estimateHistoryTokens(preamble) +
          fallback.mediaCost +
          (fallback.mediaCost > 0 ? mediaFixedCost : 0)
      }
    }
    return undefined
  }

  const recent: ProjectedTurn[] = []
  const latestTurn = turns.at(-1)!
  const latestFull = estimateFullTurnTokens(latestTurn) <= budget ? fullTurn(latestTurn) : undefined
  const latestCandidate = latestFull
    ? renderLongPacket(header, anchor, [latestFull], turns.length)
    : undefined
  if (
    latestFull &&
    latestCandidate &&
    estimateHistoryTokens(latestCandidate) +
      anchor.mediaCost +
      latestFull.mediaCost +
      (anchor.mediaCost + latestFull.mediaCost > 0 ? mediaFixedCost : 0) <=
      budget
  ) {
    recent.unshift(latestFull)
  } else {
    const latest = fitTurnForPacket(
      latestTurn,
      budget,
      (projection) => renderLongPacket(header, anchor, [projection], turns.length),
      anchor.mediaCost,
      mediaFixedCost
    )
    if (latest) recent.unshift(latest)
  }

  for (let index = turns.length - 2; index > 0; index -= 1) {
    if (estimateFullTurnTokens(turns[index]) > budget) break
    const turn = fullTurn(turns[index])
    const candidate = renderLongPacket(header, anchor, [turn, ...recent], turns.length)
    if (
      estimateHistoryTokens(candidate) +
        anchor.mediaCost +
        turn.mediaCost +
        recent.reduce((sum, item) => sum + item.mediaCost, 0) +
        (anchor.mediaCost + turn.mediaCost + recent.reduce((sum, item) => sum + item.mediaCost, 0) >
        0
          ? mediaFixedCost
          : 0) >
      budget
    )
      break
    recent.unshift(turn)
  }

  const preamble = renderLongPacket(header, anchor, recent, turns.length)
  const estimatedTokens =
    estimateHistoryTokens(preamble) +
    anchor.mediaCost +
    recent.reduce((sum, turn) => sum + turn.mediaCost, 0) +
    (anchor.mediaCost + recent.reduce((sum, turn) => sum + turn.mediaCost, 0) > 0
      ? mediaFixedCost
      : 0)
  if (estimatedTokens > budget) return undefined
  return {
    preamble,
    selectedMessageIndexes: [
      ...anchor.selectedMessageIndexes,
      ...recent.flatMap((turn) => turn.selectedMessageIndexes)
    ],
    budget,
    estimatedTokens
  }
}

// Compatibility wrapper for non-workspace consumers that need text only. New workspace replay paths
// use buildHistoryReplay() so media selection follows the admitted message indexes.
export const buildHistoryPreamble = (
  messages: HistoryMessage[],
  descriptor: HistoryReplayDescriptor | number = { target: 'codex-bridge' }
): string | undefined =>
  buildHistoryReplay(
    messages,
    typeof descriptor === 'number' ? { target: 'codex-bridge', budget: descriptor } : descriptor
  )?.preamble
