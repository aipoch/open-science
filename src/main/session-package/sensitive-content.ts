import { redactSensitiveText } from '@aipoch/diagnostics'
import type { SensitiveContentEvidence } from '../../shared/session-package'
import { createHash } from 'node:crypto'
import { PackageJsonSyntax } from './json-syntax'

// Export decisions are distinct from log redaction: empty values and the exact redaction
// marker are not credentials, and a URL parser failure alone is not evidence of a secret.
const decodeEscapes = (value: string): string =>
  value.replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))

export const isPrivatePackageValue = (value: string): boolean => {
  const text = decodeEscapes(value)
    .trimStart()
    .replace(/^(?:Bearer|Basic|Digest|Negotiate)\s+/i, '')
    .trimEnd()
  return text !== '' && text !== '[redacted]'
}

// Generic names also occur in pagination, source code and usage metadata.
// Explicit key and secret fields do not require any particular alphabet or entropy.
type CredentialKind = 'generic' | 'explicit' | 'header'
const protocolHeader =
  /^(?:authorization|proxy-authorization|x-api-key|x-auth-token|x-amz-security-token|cookie|set-cookie)$/i
const genericKey =
  /^(?:auth|authentication|bearer|credentials?|passwords?|passphrases?|passwd|pat|secrets?|tokens?)$/i
const credentialKeyPatterns = [
  /^(?:apiSecret|api_secret|api-secret|API_SECRET)$/,
  /^(?:oauth|oidc)[_-]?signatures?$/i,
  /^cookies$/i,
  /^(?:(?:api|access|private|secret)[_-]?keys?|(?:aws[_-]?)?secret[_-]?access[_-]?key|(?:client|jwt|signing)[_-]?secrets?)$/i,
  /^(?:proxy[_-]?authorization|set[_-]?cookie|x[_-]?(?:api[_-]?key|auth[_-]?token|amz[_-]?security[_-]?token))$/i,
  /^(?:gh|github|hf|session)[_-]?tokens?$/i
]

// Business names can end in "token", "session token" or "secret". Only a
// credential-specific suffix supplies enough evidence to flag an opaque value.
const credentialToken =
  /(?:^|[_-])(?:access|api|auth|authentication|authorization|bearer|id|oauth|personal[_-]?access|private|refresh|secret|security)[_-]?tokens?$/i
const qualifiedCredentialSuffixes = [
  /_(?:passwords?|passwd|passphrases?)$/,
  /_(?:(?:api|access|private|secret)_?keys?|access_?key_?id|secret_?access_?key)$/,
  /_(?:api|client|jwt|signing)_?secrets?$/,
  /_(?:oauth|oidc)_?signatures?$/,
  /_rpc_?tokens?$/,
  /(?:^|_)headers?_(?:authorization|proxy_authorization|cookies?|set_cookie)$/,
  /(?:^|_)(?:aws|auth|authentication|oauth|oidc)_session_?tokens?$/
]

const normalizeFieldName = (key: string): string =>
  key
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replaceAll('-', '_')
    .toLowerCase()

const credentialKind = (key: string): CredentialKind | undefined => {
  key = key.trim().replace(/\s+/g, '_')
  if (!/^[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)*$/i.test(key)) return
  // A value wrapper inherits the underlying field's meaning. Strip one complete
  // word, preserving spelling for the exact credential rules below.
  key = key.replace(/(?:[._-](?:[Vv]alues?|VALUES?)|Values?)$/, '').replaceAll('.', '_')
  if (protocolHeader.test(key)) return 'header'
  if (genericKey.test(key)) return 'generic'
  if (credentialKeyPatterns.some((rule) => rule.test(key))) return 'explicit'
  const words = normalizeFieldName(key)
  // Both predicates and token quantities can follow a business namespace.
  if (/(?:^|_)(?:has|is|no|needs|requires|supports)_/.test(words)) return
  if (
    words.endsWith('_tokens') &&
    /(?:^|_)(?:min|max|count|total|remaining|limit|budget)_/.test(words)
  )
    return
  // These protocol headers carry credentials, including when qualified by a
  // namespace. A header name, label or template ends in a different word.
  if (
    /(?:^|_)(?:authorization|cookies?|api_key|x_auth_token|x_amz_security_token)_header$/.test(
      words
    )
  )
    return 'explicit'
  if (
    credentialToken.test(key) ||
    credentialToken.test(words) ||
    qualifiedCredentialSuffixes.some((rule) => rule.test(words))
  )
    return 'explicit'
  return undefined
}

// Use the same bounded sample for text literals and streamed values. Entropy
// is a heuristic for opaque strings, not a measure of password strength.
const sampleSize = 256
const resemblesCredential = (value: string): boolean => {
  const sample = value.slice(0, sampleSize)
  if (
    sample.length < 12 ||
    /\s|\|\||&&|\?\?|[()]/.test(sample) ||
    /^[a-z_$][\w$]*(?:\.[a-z_$][\w$]*)+$/i.test(sample) ||
    /^(?:\[redacted\]|example|placeholder|changeme)$/i.test(sample)
  )
    return false
  const lower = /[a-z]/.test(sample)
  const upper = /[A-Z]/.test(sample)
  if ((!lower && !upper) || (!/\d/.test(sample) && !(lower && upper))) return false
  const counts = new Map<string, number>()
  for (let i = 0; i < sample.length; i++) {
    const char = sample[i]
    counts.set(char, (counts.get(char) ?? 0) + 1)
  }
  let entropy = 0
  for (const count of counts.values()) {
    const p = count / sample.length
    entropy -= p * Math.log2(p)
  }
  return entropy >= 3.2
}

const isPrivateTextField = (key: string, value: string): boolean => {
  const kind = credentialKind(key)
  if (!kind) return false
  return kind === 'generic' ? resemblesCredential(value.trim()) : isPrivatePackageValue(value)
}

// Only typed object members bypass the plain-text value heuristic.
export const isPrivatePackageField = (key: string, value: string | number): boolean => {
  if (!credentialKind(key)) return false
  if (typeof value === 'number') return !/^tokens$/i.test(key.trim())
  // Preserve serialized pagination and environment references.
  if (
    /^token$/i.test(key.trim()) &&
    /^(?:process\.env\.[\w$]+|[\w$]+\.next_page_token(?:\s*\|\|\s*null)?)$/.test(value.trim())
  )
    return false
  return isPrivatePackageValue(value)
}

const overlapSize = 8192
const jsonStringMembers = /("(?:\\.|[^"\\])*")(?:\s*:\s*("(?:\\.|[^"\\])*"))?/g
// The syntax validator owns number grammar. Require a boundary after standalone
// strings so a window starting inside a value cannot swallow the next key.
// Group 3 marks a quoted value that outlives the current read.
const structuredMembers =
  /(?<!\\)("(?:\\.|[^"\\])*")(?:\s*:\s*("(?:\\.|[^"\\])*(?:"|(\\?$))|-?\d[\d.eE+-]*)|(?=\s*[,}\]]|$))/g
const structuredCredentialHint =
  /(?:api|auth|bearer|cookie|credential|password|passphrase|passwd|pat|secret|token|access|private|oauth|oidc|key|signature)/i
const escapedAsciiHint = /\\u00(?:[2-7][0-9a-f])/i
const credentialValueHint =
  /(?:\b(?:gh[pousr]_\w+|github_pat_\w+|AKIA[0-9A-Z]+|eyJ[0-9A-Za-z_-]+|sk-[0-9A-Za-z_-]+)|\bBearer\b)/i
const credentialScanHint = /(?:\b[a-z][a-z0-9+.-]*:(?:\\?\/){2}|[?&#][^=&\s]+=[^&\s]+)/i
const structuredCredentialWords = [
  'api',
  'auth',
  'bearer',
  'cookie',
  'credential',
  'password',
  'passphrase',
  'passwd',
  'pat',
  'secret',
  'token',
  'access',
  'private',
  'oauth',
  'oidc',
  'key',
  'signature'
]

const mayContainStructuredCredential = (text: string): boolean =>
  structuredCredentialHint.test(text) || escapedAsciiHint.test(text)

const mayContainCredential = (text: string): boolean => {
  if (text.length > 16 * 1024) {
    const lower = text.toLowerCase()
    if (structuredCredentialWords.some((word) => lower.includes(word))) return true
    if (lower.includes('://') || lower.includes('?') || lower.includes('#') || lower.includes('&'))
      return true
    if (lower.includes('\\u00') && escapedAsciiHint.test(text)) return true
    return credentialValueHint.test(text)
  }
  return (
    mayContainStructuredCredential(text) ||
    credentialValueHint.test(text) ||
    credentialScanHint.test(text)
  )
}

export type PackageSensitiveContentSource = {
  storageKey: string
  root: string
  relativePath: string
  checksum?: string
}

export type PackageTextMatch = {
  offset: number
  length: number
  valueOffset?: number
  valueLength?: number
  rule: 'field' | 'assignment' | 'url' | 'token'
  label?: string
}

type Boundary = Exclude<
  SensitiveContentEvidence['leftBoundary'] | SensitiveContentEvidence['rightBoundary'],
  'start' | 'end'
>
const boundary = (value: string): Boundary => {
  if (/\p{L}/u.test(value)) return 'letter'
  if (/\p{N}/u.test(value)) return 'number'
  if (/\p{M}/u.test(value)) return 'mark'
  if (/\s/u.test(value)) return 'whitespace'
  if (/\p{P}|\p{S}/u.test(value)) return 'punctuation'
  return 'other'
}

export const buildSensitiveContentEvidence = (
  text: string,
  match: PackageTextMatch,
  location: string,
  sourceStorageKey?: string,
  offsetBase = 0
): SensitiveContentEvidence => {
  const start = Math.max(0, match.offset - 160)
  const end = Math.min(text.length, match.offset + match.length + 160)
  const valueOffset = match.valueOffset ?? match.offset
  const valueLength = match.valueLength ?? match.length
  const rawValue = text.slice(valueOffset, valueOffset + valueLength)
  // An encoded credential can occur under any key. Mask the exact source span
  // before applying the independent log redactor to the surrounding context.
  const context = redactSensitiveText(
    text.slice(start, valueOffset) + '[redacted]' + text.slice(valueOffset + valueLength, end)
  ).slice(0, 800)
  return {
    location,
    offset: offsetBase + match.offset,
    rule: match.rule,
    matchLength: Math.min(match.length, 10_000),
    ...(match.label ? { label: match.label.slice(0, 200) } : {}),
    leftBoundary: text[match.offset - 1] === undefined ? 'start' : boundary(text[match.offset - 1]),
    rightBoundary:
      text[match.offset + match.length] === undefined
        ? 'end'
        : boundary(text[match.offset + match.length]),
    context,
    ...(rawValue.length <= 10_000 ? { valueLength: rawValue.length } : {}),
    valueHash: createHash('sha256').update(rawValue).digest('hex'),
    ...(sourceStorageKey ? { sourceStorageKey } : {})
  }
}

// Read a literal in the credential position, including a fallback in an
// expression. Never classify the expression itself as an opaque string.
const assignmentValue = (
  kind: CredentialKind,
  rest: string,
  complete: boolean
): { offset: number; length: number } | undefined => {
  const bare = /^[a-z0-9_+/-]+={0,2}(?=[\s,;)}\]&"'\\]|$)/i.exec(rest)?.[0]
  if (
    bare &&
    (complete || bare.length < rest.length || bare.length >= sampleSize) &&
    !/^\s*(?:\|\||&&|\?\?|[.(])/.test(rest.slice(bare.length)) &&
    (kind === 'explicit'
      ? !/^(?:true|false|null|undefined|none|example|placeholder|changeme)$/i.test(bare)
      : /\d/.test(bare) && resemblesCredential(bare))
  )
    return { offset: 0, length: bare.length }

  // Bound the expression preview, carrying a continuation over long runs of
  // whitespace without counting that whitespace against the lookahead.
  const head = rest.slice(0, 512).trimEnd()
  const tail = rest.slice(head.length).trimStart()
  const gap = rest.length - head.length - tail.length
  const preview = head + (gap ? ' ' : '') + tail.slice(0, 512)
  const end = preview.search(/;|(?<!\{)}|\\+"/)
  const expression = end < 0 ? preview : preview.slice(0, end)
  for (const literal of expression.matchAll(/(["'`])((?:\\.|(?!\1)[^\\\r\n])*)\1/g)) {
    const prefix = expression.slice(0, literal.index).trimEnd()
    if (/^\s*:/.test(expression.slice(literal.index + literal[0].length))) break
    if (/[\w$]\s*=$/.test(prefix) && !/^\w+\s*=$/.test(prefix)) break
    if (prefix && literal[1] !== '`' && !/(?:\|\||&&|\?\?|[+=,([?:]|\b(?:or|else))$/.test(prefix))
      continue
    const authPayload = /^["'](?:Bearer|Basic|Digest|Negotiate)\s+["']\s*\+$/i.test(prefix)
    // A string inside a call or index may name an environment variable.
    const direct = !prefix || /(?:\|\||\?\?|\bor|\belse)$/.test(prefix)
    if (
      authPayload || (kind === 'explicit' && direct)
        ? isPrivatePackageValue(literal[2])
        : resemblesCredential(decodeEscapes(literal[2]))
    )
      return {
        offset: literal.index + 1 + (gap && literal.index > head.length ? gap - 1 : 0),
        length: literal[2].length
      }
    if (!prefix && !/^(?:Bearer|Basic|Digest|Negotiate)\s+$/i.test(literal[2])) break
  }
  // A long quoted credential can outlive the entire streaming overlap.
  if (
    /^["'`]/.test(rest) &&
    rest.length > sampleSize &&
    !/["'`\\]/.test(rest.slice(1, sampleSize + 1)) &&
    (kind === 'explicit'
      ? isPrivatePackageValue(rest.slice(1, sampleSize + 1))
      : resemblesCredential(rest.slice(1)))
  ) {
    const close = rest.indexOf(rest[0], 1)
    return { offset: 1, length: (close < 0 ? rest.length : close) - 1 }
  }
  return undefined
}

function findJsonMatch(
  text: string,
  jsonMetadata: boolean,
  inspectEncodedValues: boolean
): PackageTextMatch | undefined {
  // Inspect decoded JSON strings in both object fields and array elements.
  for (const match of text.matchAll(jsonMetadata ? structuredMembers : jsonStringMembers)) {
    const literal = match[2] ?? match[1]
    if (!match[2] && !literal.includes('\\')) continue
    try {
      const key: string | undefined = match[2] && JSON.parse(match[1])
      const partial = match[3] !== undefined
      if (partial && literal.length <= overlapSize) continue
      const value: string | number = partial ? literal.slice(1) : JSON.parse(literal)
      const field =
        key &&
        (jsonMetadata ? isPrivatePackageField(key, value) : isPrivateTextField(key, String(value)))
      const quoted = typeof value === 'string'
      const base = match.index + match[0].lastIndexOf(literal) + (quoted ? 1 : 0)
      const raw = quoted ? literal.slice(1, partial ? undefined : -1) : literal
      if (field)
        return {
          offset: match.index,
          length: match[0].length,
          valueOffset: base,
          valueLength: raw.length,
          rule: 'field',
          label: match[1]
        }
      if (inspectEncodedValues && quoted && raw !== value) {
        const inner = scanPackageText(value, true, false)
        if (inner) return sourceMatch(raw, inner, base)
      }
    } catch {
      /* Incomplete or invalid JSON is still inspected as text below. */
    }
  }
  return undefined
}

const findPackageTextMatch = (
  text: string,
  complete: boolean,
  jsonMetadata: boolean,
  beforeText = '',
  inspectEncodedValues = true
): PackageTextMatch | undefined => {
  const nonCredentialField = (index: number): boolean => {
    if (!jsonMetadata) return false
    // Header rules can start at a hyphenated key's suffix; recover the member name
    // before deciding whether its value is a JSON boolean (also across overlaps).
    while (index > 0 && /[a-z0-9_.-]/i.test(text[index - 1])) index--
    const preceding = index === 0 ? beforeText.slice(-1) : text[index - 1]
    // An overlap may begin at or inside a key. Carry its preceding character so
    // rescanning cannot turn a validated boolean field into an unquoted assignment.
    // The closing quote/colon below and whole-input validation still prove its type.
    if (preceding !== '"' && !(index === 0 && /^[a-z0-9_.-]$/i.test(preceding))) return false
    const field = /^[a-z0-9_.-]+"[ \t\r\n]*:[ \t\r\n]*/i.exec(text.slice(index))
    if (!field) return false
    const rest = text.slice(index + field[0].length)
    if (/^(?:true|false|null|\[[ \t\r\n]*\]|\{[ \t\r\n]*\})[ \t\r\n]*(?=[,}])/.test(rest))
      return true
    // This is provisional until the whole JSON/NDJSON input validates. Preserve
    // the original match separately so truncated/invalid input still fails closed.
    const prefix = rest.replace(/[ \t\r\n]+/g, '')
    return (
      !complete &&
      (['true', 'false', 'null', '[]', '{}'].some((literal) => literal.startsWith(prefix)) ||
        /^[[{][ \t\r\n]*$/.test(rest))
    )
  }
  const finished = (end: number): boolean =>
    complete || (end < text.length && text.slice(end).trim() !== '')
  const decodedCredential = (raw: string, decoded: string, closed: boolean): boolean =>
    inspectEncodedValues && raw !== decoded && Boolean(scanPackageText(decoded, closed, false))
  const privateValue = (value: string, end: number): boolean => {
    if (!isPrivatePackageValue(value)) return false
    if (finished(end)) return true
    // Only a prefix of an accepted placeholder needs more input. Preserve definite matches
    // before their assignment prefix leaves the bounded streaming overlap.
    const trimmed = decodeEscapes(value)
      .replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
      .trimStart()
    if (
      ['Bearer', 'Basic', 'Digest', 'Negotiate'].some((scheme) =>
        scheme.toLowerCase().startsWith(trimmed.toLowerCase())
      )
    )
      return false
    const bare = trimmed
      .replace(/^(?:Bearer|Basic|Digest|Negotiate)\s+/i, '')
      .replace(/\\(?:u[0-9a-f]{0,3})?$/i, '')
      .replace(/%[0-9a-f]?$/i, '')
    return !'[redacted]'.startsWith(bare) && !'%5bredacted%5d'.startsWith(bare.toLowerCase())
  }
  for (const match of text.matchAll(/\b[a-z][a-z0-9+.-]*:(?:\\?\/){2}[^\s"'<>]+/gi)) {
    try {
      const rawUrl = match[0]
      const normalizedUrl = rawUrl.replaceAll('\\/', '/')
      const url = new URL(normalizedUrl)
      // This exact documentation example is not a credential. Do not exempt other
      // hosts or values, and still inspect query/fragment credentials below.
      const decodePart = (value: string): string => {
        try {
          return decodeURIComponent(value)
        } catch {
          return value
        }
      }
      const exampleAuthority =
        /^https?:$/.test(url.protocol) &&
        url.hostname === 'host' &&
        url.port === '' &&
        decodePart(url.username) === 'user' &&
        decodePart(url.password) === 'password' &&
        /^\/\.\.\.`?$/.test(decodePart(url.pathname))
      // Delay only an unfinished prefix of the exact example, so split reads do
      // not flag its username before the placeholder host/path arrives.
      const decodedUrl = decodePart(normalizedUrl.replace(/%[0-9a-f]?$/i, ''))
      if (
        !finished(match.index + rawUrl.length) &&
        ['http://user:password@host/...', 'https://user:password@host/...'].some((example) =>
          example.startsWith(decodedUrl)
        )
      )
        continue
      const privatePart = (value: string): boolean => {
        try {
          return privateValue(decodeURIComponent(value), match.index + rawUrl.length)
        } catch {
          return privateValue(value, match.index + rawUrl.length)
        }
      }
      const authorityPrefix = /^[a-z][a-z0-9+.-]*:(?:\\?\/){2}/i.exec(rawUrl)
      if (!authorityPrefix) continue
      const authorityStart = authorityPrefix[0].length
      const authorityEnd = rawUrl.slice(authorityStart).search(/[/?#]/)
      const authority = rawUrl.slice(
        authorityStart,
        authorityEnd < 0 ? rawUrl.length : authorityStart + authorityEnd
      )
      const at = authority.lastIndexOf('@')
      if (at >= 0 && !exampleAuthority) {
        const credentials = authority.slice(0, at)
        const separator = credentials.indexOf(':')
        const usernameLength = separator < 0 ? credentials.length : separator
        const username = credentials.slice(0, usernameLength)
        if (privatePart(username))
          return {
            offset: match.index,
            length: rawUrl.length,
            valueOffset: match.index + authorityStart,
            valueLength: usernameLength,
            rule: 'url',
            label: 'URL'
          }
        if (separator >= 0 && privatePart(credentials.slice(separator + 1)))
          return {
            offset: match.index,
            length: rawUrl.length,
            valueOffset: match.index + authorityStart + separator + 1,
            valueLength: credentials.length - separator - 1,
            rule: 'url',
            label: 'URL'
          }
      }
      const queryRegions: Array<{ start: number; value: string }> = []
      const queryStart = rawUrl.indexOf('?')
      if (queryStart >= 0) {
        const queryEnd = rawUrl.indexOf('#', queryStart)
        queryRegions.push({
          start: queryStart + 1,
          value: rawUrl.slice(queryStart + 1, queryEnd < 0 ? rawUrl.length : queryEnd)
        })
      }
      const fragmentStart = rawUrl.indexOf('#')
      if (fragmentStart >= 0) {
        const fragmentQuery = rawUrl.indexOf('?', fragmentStart)
        queryRegions.push(
          fragmentQuery >= 0
            ? { start: fragmentQuery + 1, value: rawUrl.slice(fragmentQuery + 1) }
            : { start: fragmentStart + 1, value: rawUrl.slice(fragmentStart + 1) }
        )
      }
      for (const region of queryRegions) {
        let cursor = 0
        for (const part of region.value.split('&')) {
          const separator = part.indexOf('=')
          const rawKey = separator < 0 ? part : part.slice(0, separator)
          const rawValue = separator < 0 ? '' : part.slice(separator + 1)
          const decodeQuery = (value: string): string => {
            try {
              return decodeURIComponent(value.replace(/\+/g, ' '))
            } catch {
              return value
            }
          }
          const key = decodeQuery(rawKey)
          const value = decodeQuery(rawValue)
          const credentialParameter =
            credentialKind(key) ||
            /^(?:key|username|sig|signature|(?:oauth|oidc)[_-]?signature|x-(?:amz|goog)-signature)$/i.test(
              key
            )
          if (
            ((credentialParameter || /^Bearer\s+\S+$/i.test(value)) && privatePart(value)) ||
            decodedCredential(
              rawValue,
              value,
              finished(match.index + region.start + cursor + part.length)
            )
          )
            return {
              offset: match.index,
              length: rawUrl.length,
              valueOffset:
                match.index + region.start + cursor + (separator < 0 ? part.length : separator + 1),
              valueLength: rawValue.length,
              rule: 'url',
              label: 'URL'
            }
          cursor += part.length + 1
        }
      }
    } catch {
      /* A malformed/template URL alone is not a credential. */
    }
  }
  const member = findJsonMatch(text, jsonMetadata, inspectEncodedValues)
  if (member) return member
  for (const match of text.matchAll(
    /(?<![a-z0-9_.-])(?:authorization|proxy-authorization|x-api-key|api-key|x-auth-token|x-amz-security-token|cookie|set-cookie)\b\s*(?:["']\s*)?:\s*(?:(\\*)["'])?([^"'\r\n}]*)/gi
  )) {
    if (nonCredentialField(match.index)) continue
    // Strip only the escape slashes belonging to a matching JSON quote.
    const [header, escapes, raw] = match
    const end = match.index + header.length
    let length = raw.length
    if (escapes && text[end] === '"' && raw.endsWith(escapes)) length -= escapes.length
    else if (!complete && end === text.length) {
      while (length && raw[length - 1] === '\\') length--
    }
    if (privateValue(raw.slice(0, length), end))
      return {
        offset: match.index,
        length: header.length,
        valueOffset: end - raw.length,
        valueLength: length,
        rule: 'assignment',
        label: header
          .slice(0, header.length - raw.length)
          .trim()
          .split(/\s+/)[0]
      }
  }
  // Match prefixes independently so a harmless outer field cannot hide an inner assignment.
  for (const match of text.matchAll(
    /(?:\\+[rn]|\b)([a-z][a-z0-9_.-]*(?:[ \t]+[a-z][a-z0-9_.-]*)*)(?:[ \t]*\[[ \t]*(?:\\*["'][a-z0-9_.-]+\\*["']|[a-z0-9_]+)[ \t]*\])*(\s*(?:["']\s*)?[:=]\s*)/gi
  )) {
    // A literal indexed write can identify a credential inside an ordinary object.
    let key = match[1].replace(/^(?:const|let|var)[ \t]+/, '')
    let kind = credentialKind(key)
    if (!kind) {
      if (!match[0].includes('[')) continue
      for (const index of match[0].matchAll(/\[[ \t]*\\*["']([a-z0-9_.-]+)\\*["']/gi)) {
        kind = credentialKind(index[1])
        if (kind) {
          key = index[1]
          break
        }
      }
      if (!kind) continue
    }
    const start = match.index + match[0].length
    const value = assignmentValue(kind, text.slice(start), complete)
    if (value)
      return {
        offset: match.index,
        length: match[0].length + value.offset + value.length,
        valueOffset: start + value.offset,
        valueLength: value.length,
        rule: 'assignment',
        label: key
      }
  }
  for (const match of text.matchAll(
    /(?<![\p{L}\p{N}\p{M}_-])--?([a-z][a-z0-9_.-]*)(?:\s+|=)(["'](?:\\.|[^"'\\\r\n])*["']|["'][^\r\n]*$|(?:(?:Bearer|Basic|Digest|Negotiate)\s+)?[^\s"'&;]+)/giu
  )) {
    const kind = credentialKind(match[1])
    if (!kind) continue
    const value = match[2].replace(/^(["'])(.*)\1$/, '$2').replace(/^["']/, '')
    if (
      kind === 'header'
        ? privateValue(value, match.index + match[0].length)
        : (complete || match.index + match[0].length < text.length || value.length >= sampleSize) &&
          (kind === 'explicit' ? isPrivatePackageValue(value) : resemblesCredential(value)) &&
          (/^['"]/.test(match[2]) || /^[a-z0-9_+/-]+={0,2}$/i.test(value))
    ) {
      const quotedValue = /^['"]/.test(match[2])
      return {
        offset: match.index,
        length: match[0].length,
        valueOffset: match.index + match[0].indexOf(match[2]) + (quotedValue ? 1 : 0),
        valueLength: quotedValue ? Math.max(0, match[2].length - 2) : match[2].length,
        rule: 'assignment',
        label: `-${match[1]}`
      }
    }
  }
  // Look ahead so a rejected Bearer value cannot hide an independent key signature.
  for (const match of text.matchAll(
    /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|\bBearer\s+(?=((?=[a-z0-9._~+/-]|\[|\\u)[^\s"']+))|\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b|\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9_-]{8,})\b/gi
  )) {
    if (match[0].startsWith('-----BEGIN')) {
      // The body may continue in a later chunk. Never show it in evidence.
      const footer = match[0].replace('BEGIN', 'END')
      const end = text.indexOf(footer, match.index + match[0].length)
      const length = (end < 0 ? text.length : end + footer.length) - match.index
      return { offset: match.index, length, rule: 'token', label: 'PEM private key' }
    }
    const token = match[0] + (match[1] ?? '')
    const end = match.index + token.length
    if (match[1]) {
      const value = decodeEscapes(match[1])
      if (!value.startsWith('[redacted]') && !resemblesCredential(value)) continue
    }
    // Exclude matching nested JSON delimiters from an exact redaction marker.
    let openingEscapes = 0
    if (text[match.index - 1] === '"')
      while (text[match.index - 2 - openingEscapes] === '\\') openingEscapes++
    let closingEscapes = 0
    while (text[end - 1 - closingEscapes] === '\\') closingEscapes++
    if (
      openingEscapes % 2 === 1 &&
      closingEscapes > 0 &&
      !isPrivatePackageValue(token.slice(0, -closingEscapes)) &&
      ((closingEscapes === openingEscapes && text[end] === '"') ||
        (!complete && end === text.length && closingEscapes <= openingEscapes))
    )
      continue
    if (privateValue(token, end))
      return {
        offset: match.index,
        length: token.length,
        valueOffset: match.index,
        valueLength: token.length,
        rule: 'token',
        label: 'token pattern'
      }
  }
  return undefined
}

const scanPackageText = (
  text: string,
  complete: boolean,
  inspectEncodedValues: boolean
): PackageTextMatch | undefined => {
  if (!mayContainCredential(text)) return undefined
  const syntax = new PackageJsonSyntax()
  syntax.write(text)
  return findPackageTextMatch(
    text,
    complete,
    complete ? syntax.finish() : syntax.validPrefix,
    '',
    inspectEncodedValues
  )
}

export const findSensitivePackageText = (
  text: string,
  complete = true
): PackageTextMatch | undefined => scanPackageText(text, complete, true)

type TextFinding = { text: string; match: PackageTextMatch; offset: number }

const retainedWindowStart = (text: string): number => {
  // Keep short identifiers whole so a business key's suffix cannot become a credential.
  const cut = Math.max(0, text.length - overlapSize)
  const prefix = text.slice(Math.max(0, cut - 512), cut).match(/[\w%.\\-]+$/)?.[0] ?? ''
  return cut - prefix.length
}

// When a window ends in a credential name or separator followed by whitespace,
// retain just the unfinished assignment and the context needed by the code rules.
const pendingStringAssignment = (discarded: string): string => {
  const end = discarded.trimEnd()
  if (!end) return ''
  const separator = /[:=]$/.test(end) ? end.slice(-1) : ''
  const name = (separator ? end.slice(0, -1).trimEnd() : end).slice(-1025)
  const match = /(?:^|[^\w.-])([a-z][\w.-]*)(["']?)$/i.exec(name)
  if (!match || match[1].length > 512 || !credentialKind(match[1])) return ''
  return name.slice(Math.max(0, match.index - 511)) + separator + ' '
}

// Every JSON escape represents one UTF-16 code unit. Translate only offsets
// that we retain or report so evidence always refers to the original file.
const jsonStringSourceOffset = (source: string, offset: number): number => {
  for (const escape of source.matchAll(/\\(?:u[0-9a-fA-F]{4}|.)/g)) {
    if (escape.index >= offset) break
    offset += escape[0].length - 1
  }
  return offset
}

// Map the matched value back to the file, even when its key was retained
// separately across a long whitespace gap.
const sourceMatch = (
  raw: string,
  match: PackageTextMatch,
  base: number,
  prefix = 0
): PackageTextMatch => {
  const position = (i: number): number => base + jsonStringSourceOffset(raw, i - prefix)
  const value = match.valueOffset ?? match.offset
  const offset = position(match.offset < prefix ? value : match.offset)
  const valueOffset = position(value)
  return {
    ...match,
    offset,
    length: position(match.offset + match.length) - offset,
    valueOffset,
    valueLength: position(value + (match.valueLength ?? match.length)) - valueOffset
  }
}

// Keep validation, overlap and both candidate policies under one stream owner.
// Typed metadata exemptions apply only after the entire file validates.
export class PackageTextScanner {
  private readonly syntax = new PackageJsonSyntax()
  private tail = ''
  private beforeTail = ''
  private continuation = ''
  private offset = 0
  private original?: TextFinding
  private structured?: TextFinding
  private stringTail = ''
  private pendingAssignment = ''
  private encoded?: TextFinding

  private inspectString(
    source: string,
    offset: number,
    closed: boolean,
    pendingEscape: number
  ): void {
    // The raw overlap can begin inside an earlier JSON string. Inspect escaped
    // strings at their actual boundaries even if they fit in a single read.
    if (this.encoded || (closed && !this.stringTail && !source.includes('\\'))) return
    const raw = this.stringTail + source
    offset -= this.stringTail.length
    const safe = raw.slice(0, raw.length - pendingEscape)
    if (!this.pendingAssignment && !mayContainCredential(safe)) {
      this.pendingAssignment = ''
      this.stringTail = closed ? '' : raw.slice(-overlapSize)
      return
    }
    const escaped = safe.includes('\\')
    let value = safe
    if (escaped) {
      try {
        value = JSON.parse('"' + safe + '"')
      } catch {
        // A retained window can begin inside an escape sequence. Fall back to
        // the raw scan instead of allowing malformed decoding to abort export.
        this.pendingAssignment = ''
        this.stringTail = ''
        return
      }
    }
    const cut = closed ? value.length : retainedWindowStart(value)
    const prefix = this.pendingAssignment
    const window = prefix + value
    if ((escaped || prefix) && cut > 0) {
      const match = scanPackageText(window, closed, false)
      const valueStart = match && (match.valueOffset ?? match.offset) - prefix.length
      if (
        match &&
        valueStart !== undefined &&
        valueStart >= 0 &&
        match.offset < prefix.length + cut
      ) {
        this.encoded = { text: safe, offset, match: sourceMatch(safe, match, 0, prefix.length) }
      }
    }
    if (closed) this.pendingAssignment = ''
    else if (cut > 0) {
      const boundary = prefix.length + cut
      this.pendingAssignment =
        /\s/.test(window[boundary - 1]) || /\s/.test(window[boundary])
          ? pendingStringAssignment(window.slice(0, boundary))
          : ''
    }
    this.stringTail = closed ? '' : raw.slice(escaped ? jsonStringSourceOffset(safe, cut) : cut)
  }

  write(decoded: string, complete = false): void {
    this.syntax.write(decoded, (start, end, closed, pendingEscape) => {
      const source = decoded.slice(start, end)
      this.inspectString(source, this.offset + start, closed, pendingEscape)
    })
    const text = this.tail + decoded
    const base = this.offset - this.tail.length
    const start = retainedWindowStart(text)
    const inspect = (jsonMetadata: boolean): TextFinding | undefined => {
      const match = findPackageTextMatch(text, complete, jsonMetadata, this.beforeTail)
      // A partial value can still become a member access or a low-entropy
      // string. Recheck candidates inside the overlap on the next read.
      if (match) return complete || match.offset < start ? { text, match, offset: base } : undefined
      if (!this.continuation || !text.trimStart()) return
      const rest = text.trimStart()
      const prefix = this.continuation + ' '
      const pending = findPackageTextMatch(prefix + rest, complete, jsonMetadata)
      if (!pending?.valueOffset || pending.valueOffset < prefix.length) return
      const offset = pending.valueOffset - prefix.length + text.length - rest.length
      return {
        text,
        offset: base,
        match: { ...pending, offset, valueOffset: offset, length: pending.valueLength! }
      }
    }
    const inspectWindow =
      (complete || start > 0) &&
      (this.continuation ? Boolean(text.trimStart()) : mayContainCredential(text))
    if (inspectWindow) {
      if (!this.original) this.original = inspect(false)
      if (!this.structured) {
        if (this.original || this.continuation) this.structured = inspect(true)
        else if (text.includes('"')) {
          // Short or numeric JSON fields may be absent from the plain-text result.
          // The syntax callback already inspected each decoded string.
          const match = findJsonMatch(text, true, false)
          if (match && (complete || match.offset < start))
            this.structured = { text, match, offset: base }
        }
      }
    }
    this.offset += decoded.length
    if (start > 0) {
      const discarded = text.slice(0, start)
      // Preserve a short RHS across arbitrarily wide whitespace gaps. Report
      // only the real value span when the key is outside the retained text.
      if (discarded.trim()) {
        const last = (this.beforeTail + discarded).trimEnd().slice(-512)
        this.continuation =
          /\s/.test(text[start]) && mayContainStructuredCredential(last) ? last : ''
      }
      this.beforeTail = (this.beforeTail + discarded).slice(-512)
    }
    this.tail = text.slice(start)
  }

  finish(): TextFinding | undefined {
    this.write('', true)
    return (this.syntax.finish() ? this.structured : this.original) ?? this.encoded
  }
}

export class PackageSensitiveContentError extends Error {
  readonly location: string
  constructor(
    location: string,
    readonly rule: PackageTextMatch['rule'],
    readonly evidence?: SensitiveContentEvidence,
    readonly source?: PackageSensitiveContentSource
  ) {
    // Location contains no matched values. Bound and redact user-controlled filenames/keys.
    const safe = Array.from(redactSensitiveText(location).slice(0, 800), (char) =>
      char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? '?' : char
    ).join('')
    super(`Sensitive content detected at ${safe}.`)
    this.location = safe
  }
}
