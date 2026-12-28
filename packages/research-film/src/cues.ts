export const cuePattern =
  /^(end|\d+)(\.end|:([^\s+-]+(?:-[^\s+\d-][^\s+-]*)*))?([+-]\d+(?:\.\d+)?)?$/u
export const cueWord = (text: string): string =>
  text.toLowerCase().replace(/[^\p{L}\p{N}_.%,]/gu, '')

const numberNames = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten'
]
const bareWord = /^\p{L}[\p{L}\p{M}\p{N}_'-]*$/u
const seconds = /^(\d+(?:\.\d+)?)s$|^(\d+\.\d+)$/u

/** Canonicalize authored timing. An unmatched bare word yields no anchor. */
export function normalizeVideoCue(cue: string, captions: readonly string[]): string | undefined {
  const value = cue.trim()
  const time = seconds.exec(value)
  if (time && value.length <= 100 && Number.isFinite(Number(time[1] ?? time[2])))
    return '0+' + (time[1] ?? time[2])
  const match = value.length <= 100 ? cuePattern.exec(value) : null
  if (!match) {
    if (value.length > 100 || !bareWord.test(value)) throw new Error('Invalid cue format.')
    const index = captions.findIndex((caption) =>
      caption
        .trim()
        .split(/\s+/u)
        .some((word) => cueWord(word).startsWith(cueWord(value)))
    )
    return index < 0 ? undefined : index + ':' + value
  }
  const [, line, tail = '', word, offset = ''] = match
  if (line === 'end') {
    if (tail) throw new Error('Invalid cue format.')
    return line + offset
  }
  const index = Number(line)
  if (index >= captions.length) return String(captions.length - 1) + offset
  if (word === undefined) return value
  const tokens = captions[index].trim().split(/\s+/u).map(cueWord)
  const keyword = cueWord(word)
  if (!keyword) throw new Error('Invalid cue format.')
  if (tokens.some((token) => token.startsWith(keyword))) return value
  const number = numberNames.indexOf(keyword)
  const alias = number < 0 ? numberNames[Number(keyword)] : String(number)
  if (alias && tokens.some((token) => token.replace(/\.$/u, '') === alias))
    return index + ':' + alias + offset
  return line + offset
}
