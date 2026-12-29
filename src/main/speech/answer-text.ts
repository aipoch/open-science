import { prepareMandarinExpressions } from '@aipoch/speech/kokoro'
import { marked, type Token } from 'marked'
import { parseFragment, type DefaultTreeAdapterMap } from 'parse5'

// Parse actual HTML without executing it. Keep visible text, not attributes or scripts.
function htmlText(node: DefaultTreeAdapterMap['node']): string {
  if ('value' in node) return node.value
  if (!('childNodes' in node)) return ''
  if (['script', 'style', 'template', 'pre', 'table'].includes(node.nodeName)) return ''
  const text = node.childNodes.map(htmlText).join('')
  return ['br', 'p', 'div', 'li'].includes(node.nodeName) ? `${text}\n` : text
}

function inlineText(tokens: Token[], decode = true): string {
  let text = ''
  let hidden: string | undefined
  const closingTags = new Set(
    tokens
      .filter((t) => t.type === 'html' && t.raw.startsWith('</'))
      .map((t) => t.raw.toLowerCase())
  )
  for (const [index, token] of tokens.entries()) {
    // GFM can interpret operators between operands as markup: x<y>z, 2*3*4, x**2+y**2.
    if (
      !hidden &&
      ((token.type === 'html' &&
        /^<[a-z]>$/iu.test(token.raw) &&
        !closingTags.has(`</${token.raw[1].toLowerCase()}>`) &&
        !/^<(?:a|abbr|b|br|code|div|em|i|li|ol|p|pre|q|s|small|span|strong|sub|sup|u|ul)>$/u.test(
          token.raw
        )) ||
        ((token.type === 'em' || token.type === 'strong') && token.raw.startsWith('*')) ||
        (token.type === 'del' && /^~[\d.]+~$/u.test(token.raw))) &&
      /[a-zα-ω\d)]$/iu.test(text) &&
      /^[a-zα-ω\d(]/iu.test(tokens[index + 1]?.raw ?? '')
    ) {
      text += token.raw
      continue
    }
    if (token.type === 'html') {
      if (hidden) {
        if (token.raw.toLowerCase() === `</${hidden}>`) hidden = undefined
      } else {
        hidden = /^<(script|style|template)\b/iu.exec(token.raw)?.[1].toLowerCase()
        if (/^<br\b/iu.test(token.raw)) text += '\n'
      }
      continue
    }
    if (hidden) continue
    if (token.type === 'br') text += '\n'
    else if (token.type === 'image') text += token.text
    else if (token.type === 'link' && /^https?:\/\//iu.test(token.text)) continue
    else if ('tokens' in token && token.tokens) text += inlineText(token.tokens, false)
    else if ('text' in token) text += token.text
  }
  // Escape literal angle brackets before decoding entities such as &lt; and &ge;.
  return decode && text.includes('&') ? htmlText(parseFragment(text.replaceAll('<', '&lt;'))) : text
}

function blockText(tokens: Token[]): string {
  return tokens
    .map((token) => {
      switch (token.type) {
        case 'heading':
        case 'paragraph':
        case 'text':
          return token.tokens ? inlineText(token.tokens) : token.text
        case 'blockquote':
          return blockText(token.tokens ?? [])
        case 'list':
          return token.items.map((item: { tokens: Token[] }) => blockText(item.tokens)).join('\n')
        case 'table': {
          // GFM pads prose following the last delimited row into extra table cells.
          const lines = token.raw.trimEnd().split('\n').slice(2)
          const prose = lines.findIndex((line) => !line.includes('|'))
          return prose < 0 ? '' : inlineText(marked.Lexer.lexInline(lines.slice(prose).join('\n')))
        }
        case 'html':
          return htmlText(parseFragment(token.raw)).trim()
        default:
          return ''
      }
    })
    .filter(Boolean)
    .join('\n\n')
}

export const extractSpeakableAnswer = (content: string): string =>
  blockText(marked.lexer(content, { gfm: true })).trim()

// Split the original text rather than rebuilding sentences with inserted spaces. Avoid
// cuts inside a number, exponent, comparison or attached unit whenever it fits one pull.
const measurement =
  /(?:[A-Za-zα-ωΑ-Ω]{1,12}\s*(?:[<>=≤≥±]{1,2})\s*)?[+−-]?\d+(?:[.,]\d+)*(?:[eE][+-]?\d+|\s*×\s*10\^[+−-]?\d+)?(?:\s?%|\s?°[CF])?(?:[ \t]?[a-zA-Zµμ]{1,10}\b)?/gu

// Short Mandarin pulls need additional protection for dates, scientific notation and identifiers.
const chineseExpression =
  /(?:[A-Za-zα-ωΑ-Ω_]{1,24}[⁰¹²³⁴⁵⁶⁷⁸⁹₀-₉]*\s*(?:[<>=≤≥±≈≠]{1,2})\s*)?[+−-]?(?:\d+|\.\d+)(?:[.,]\d+)*(?:[eE][+−-]?\d+|\s*×\s*10\s*(?:\^[+−-]?\d+|[⁻⁺]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+)|-\d{2}-\d{2}|\s*[到比±×/-]\s*[+−-]?\d+(?:\.\d+)?)?(?:\s?%|\s?°[CF]?|\s?℃)?(?:[ \t]?[a-zA-Zµμ]{1,10}(?:\/[a-zA-Z]{1,4})?\b[²³]?)?|[a-zA-Zα-ωΑ-Ω]+(?:[-_][a-zA-Z0-9]+)*(?:[⁻⁺]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+|[₀-₉]+|\^[+−-]?\d+)?/gu

export const splitSpeakableAnswer = (text: string, maxLength = 480): string[] => {
  if (!Number.isInteger(maxLength) || maxLength < 2) throw new RangeError('Invalid segment length.')
  const segments: string[] = []
  let rest = text.trim()
  while (rest.length > maxLength) {
    let end = maxLength
    // Only scan a bounded window. Do not use a space inside a measurement as a break.
    const prefix = rest.slice(0, maxLength * 2).replace(measurement, (value, index) => {
      if (value.length > maxLength) return value
      if (index < end && index + value.length > end) end = index
      return '0'.repeat(value.length)
    })
    if (/[\uD800-\uDBFF]/u.test(rest.charAt(end - 1))) end--
    const candidate = prefix.slice(0, end)
    let cut = end
    for (const pattern of [/\n\n/gu, /[。！？!?]|\.(?!\d)/gu, /[，；;,]/gu, /\s/gu]) {
      const last = [...candidate.matchAll(pattern)].at(-1)
      if (last) {
        cut = last.index + last[0].length
        break
      }
    }
    segments.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).trimStart()
  }
  if (rest) segments.push(rest)
  return segments
}

// This is a playback budget, not a phoneme limit. Keep the first pull small and reserve
// enough slots for long answers without changing the external streaming protocol.
export function splitChineseAnswer(input: string, limit: number): string[] {
  const text = prepareMandarinExpressions(input)
  if (!Number.isInteger(limit) || limit < 2) throw new RangeError('Invalid pull limit.')
  // Mask only for finding boundaries; slice the original so spelling and units stay intact.
  const masked = text.replace(chineseExpression, (word) => '0'.repeat(word.length))
  const parts: string[] = []
  for (let start = 0; start < text.length;) {
    const window = masked.slice(start, start + 36)
    const stop = /[，。！？；,!?;\n]|\.(?!\d)/gu
    const pauses = [...window.matchAll(stop)].map((m) => m.index + 1)
    const firstPause = !parts.length && pauses.find((n) => n >= 10 && n <= 21)
    let end = Math.min(start + 36, text.length)
    if (firstPause && text.length - start - firstPause >= 6) end = start + firstPause
    else if (end < text.length) {
      const last = pauses.at(-1)
      if (last) end = start + last
      else {
        // Back up to the start of an expression, or keep a long expression in a single pull.
        if (masked[end] === '0' && masked[end - 1] === '0') {
          while (end > start && masked[end - 1] === '0') end--
          if (end === start) while (masked[end] === '0') end++
        }
        if (/[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--
      }
    }
    while (/[，。！？；,!?;\s]/u.test(masked.charAt(end))) end++
    const piece = text.slice(start, end).trim()
    if (/[\p{L}\p{N}]/u.test(piece)) parts.push(piece)
    else if (!/^[，。！？；,!?;.:：、\s]*$/u.test(piece))
      throw new Error('Unsupported speech input.')
    start = end
  }
  if (!parts.length) throw new Error('No speakable text.')
  if (parts.length <= limit) return parts
  const pulls = [parts[0]]
  for (let i = 1; i < parts.length;) {
    const n = Math.ceil((parts.length - i) / (limit - pulls.length))
    pulls.push(parts.slice(i, i + n).join('\n'))
    i += n
  }
  return pulls
}
