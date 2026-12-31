import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { preserveScientificPowers, ungroupThousands } from './scientific-text.js'
import type { LocalSpeechLanguage } from './contracts.js'

type Language = Exclude<LocalSpeechLanguage, 'en' | 'zh'>
type Pronounce = (word: string) => string
const unsupported = (): never => {
  throw new Error('Unsupported text for this local voice.')
}

// Read decimals and leading zeroes digit by digit. Never coerce scientific values to floats.
const numbers = {
  ja: 'ゼロ イチ ニ サン ヨン ゴ ロク ナナ ハチ キュウ テン マイナス プラス パーセント ド',
  es: 'cero uno dos tres cuatro cinco seis siete ocho nueve coma menos más por_ciento grados_Celsius',
  fr: 'zéro un deux trois quatre cinq six sept huit neuf virgule moins plus pour_cent degrés_Celsius'
}
const comparisons = {
  ja: ['ショウナリ', 'ダイナリ', 'イコール', 'イカ', 'イジョウ', 'プラスマイナス'],
  es: ['menor que', 'mayor que', 'igual a', 'menor o igual a', 'mayor o igual a', 'más menos'],
  fr: [
    'inférieur à',
    'supérieur à',
    'égal à',
    'inférieur ou égal à',
    'supérieur ou égal à',
    'plus ou moins'
  ]
}
export function normalizeKokoroText(
  text: string,
  language: Language,
  nativeCardinals = false
): string {
  const names = numbers[language].split(' ').map((s) => s.replace('_', ' '))
  const joiner = language === 'ja' ? '' : ' '
  const integer = (value: string): string => {
    const digits = [...value].map((d) => names[Number(d)])
    if (value.length < 2 || value.startsWith('0') || value.length > 4) return digits.join(joiner)
    if (nativeCardinals && value.length >= 3 && (language === 'fr' || language === 'es'))
      return value
    if (language === 'ja') {
      const units = ['', 'ジュウ', 'ヒャク', 'セン']
      let result = ''
      for (const [i, d] of digits.entries()) {
        const place = value.length - i - 1
        if (value[i] === '0') continue
        if (value[i] !== '1' || !place) result += d
        result += units[place]
      }
      return result
        .replaceAll('サンヒャク', 'サンビャク')
        .replaceAll('ロクヒャク', 'ロッピャク')
        .replaceAll('ハチヒャク', 'ハッピャク')
        .replaceAll('サンセン', 'サンゼン')
        .replaceAll('ハチセン', 'ハッセン')
    }
    const n = Number(value)
    if (n >= 100) return digits.join(' ')
    const teens =
      language === 'es'
        ? 'diez once doce trece catorce quince dieciséis diecisiete dieciocho diecinueve'
        : 'dix onze douze treize quatorze quinze seize dix-sept dix-huit dix-neuf'
    if (n < 20) return teens.split(' ')[n - 10]
    const tens =
      language === 'es'
        ? 'veinte treinta cuarenta cincuenta sesenta setenta ochenta noventa'
        : 'vingt trente quarante cinquante soixante soixante quatre-vingt quatre-vingt'
    const prefix = tens.split(' ')[Math.floor(n / 10) - 2]
    const remainder =
      language === 'fr' && (Math.floor(n / 10) === 7 || n >= 90) ? (n % 10) + 10 : n % 10
    if (!remainder) return prefix
    if (language === 'es' && n < 30)
      return (
        'veinti' +
        (({ 2: 'dós', 3: 'trés', 6: 'séis' } as Record<number, string>)[remainder] ??
          names[remainder])
      )
    const link = language === 'es' ? ' y ' : remainder % 10 === 1 && n < 80 ? ' et ' : ' '
    return prefix + link + integer(String(remainder))
  }
  // Grouped thousands and exponents need explicit boundaries before decimal expansion.
  const canonical = preserveScientificPowers(text)
    // Preserve full-width punctuation as a sentence boundary, not a decimal/grouping separator.
    .replaceAll('，', ', ')
    .normalize('NFKC')
    .replace(/(?<![\d.])\.(?=\d)/gu, '0.')
    .replace(/(\d)\s*×\s*10\^([+−-]?\d+)/gu, '$1e$2')
    .replace(
      /(\d)[eE]([+−-]?\d+)/gu,
      (_, digit: string, power: string) =>
        `${digit} ${{ ja: 'カケルジュウノ', es: 'por diez elevado a', fr: 'fois dix puissance' }[language]} ${power}${language === 'ja' ? 'ジョウ' : ''}`
    )
  return (
    language === 'ja' ? ungroupThousands(canonical).replace(/(?<=\d),(?=\d)/gu, ', ') : canonical
  )
    .replace(/(?<=\d)\s*[–—](?=\s*\d)/gu, ` ${{ ja: 'カラ', es: 'a', fr: 'à' }[language]} `)
    .replace(/<=|>=|[<>=≤≥±]/gu, (op) => {
      const index = ['<', '>', '=', '≤', '≥', '±'].indexOf(
        op === '<=' ? '≤' : op === '>=' ? '≥' : op
      )
      return ` ${comparisons[language][index]} `
    })
    .replace(
      /([+−-]?)(\d+)(?:([.,])(\d+))?(?:[ \t]*(%|°C))?/gu,
      (_, sign: string, whole: string, sep: string, fraction: string, unit: string) => {
        if (sep === ',' && language === 'ja') return unsupported()
        const parts = [sign ? names[sign === '+' ? 12 : 11] : '', integer(whole)]
        if (fraction) parts.push(names[10], ...[...fraction].map((d) => names[Number(d)]))
        if (unit === '%') parts.push(names[13])
        else if (unit) parts.push(names[14])
        return ` ${parts.filter(Boolean).join(joiner)} `
      }
    )
}

// Use the longest known surface, not independent character readings for polyphonic words.
function dictionaryReader(data: string, language: 'ja' | 'fr'): Pronounce {
  const words = new Map<string, string>()
  const costs = new Map<string, number>()
  for (const line of data.split('\n')) {
    if (!line) continue
    if (language === 'ja') {
      const [word, , , cost, reading] = line.split('\t')
      if (
        !reading ||
        !/\p{Script=Han}/u.test(word) ||
        Number(cost) >= (costs.get(word) ?? Infinity)
      )
        continue
      costs.set(word, Number(cost))
      words.set(word, reading.trim())
    } else {
      const [word, phones] = line.split('\t')
      if (phones && !words.has(word)) words.set(word, phones.trim().replaceAll('ɬ', 'l'))
    }
  }
  if (language === 'fr')
    return (word) => {
      const lower = word.toLowerCase()
      const elision = /^(l|d|j|m|n|s|t|c|qu)['’](.+)$/u.exec(lower)
      if (elision) {
        const prefix =
          ({ j: 'ʒ', c: 's', qu: 'k' } as Record<string, string>)[elision[1]] ?? elision[1]
        return prefix + (words.get(elision[2]) ?? unsupported())
      }
      return words.get(word) ?? words.get(lower) ?? unsupported()
    }
  return (text) => {
    const parts: string[] = []
    for (let offset = 0; offset < text.length;) {
      let size = Math.min(16, text.length - offset)
      while (size && !words.has(text.slice(offset, offset + size))) size--
      if (size) parts.push(words.get(text.slice(offset, offset + size))!)
      else if (/[ぁ-ゖァ-ヴー]/u.test(text[offset])) parts.push(text[offset])
      else unsupported()
      offset += size || 1
    }
    // Keep long Japanese prose splittable at lexical boundaries, never inside a digraph.
    const groups: string[] = []
    let group = ''
    for (const reading of parts) {
      if (group.length >= 110 && !/^[ゃゅょャュョァィゥェォーっッ]/u.test(reading)) {
        groups.push(kanaPhones(group))
        group = ''
      }
      group += reading
    }
    if (group) groups.push(kanaPhones(group))
    return groups.join(' ')
  }
}

const kana = new Map<string, string>([
  ['ン', 'ɴ'],
  ['ッ', 'ʔ'],
  ['ー', 'ː'],
  ['ヴ', 'vu'],
  ['ヲ', 'o'],
  ['ワ', 'wa'],
  ['ヤ', 'ya'],
  ['ユ', 'yu'],
  ['ヨ', 'yo']
])
for (const [row, phones] of [
  ['アイウエオ', 'a i u e o'],
  ['カキクケコ', 'ka ki ku ke ko'],
  ['ガギグゲゴ', 'ɡa ɡi ɡu ɡe ɡo'],
  ['サシスセソ', 'sa ɕi su se so'],
  ['ザジズゼゾ', 'za ʥi zu ze zo'],
  ['タチツテト', 'ta ʨi ʦu te to'],
  ['ダヂヅデド', 'da ʥi zu de do'],
  ['ナニヌネノ', 'na ɲi nu ne no'],
  ['ハヒフヘホ', 'ha çi fu he ho'],
  ['バビブベボ', 'ba bi bu be bo'],
  ['パピプペポ', 'pa pi pu pe po'],
  ['マミムメモ', 'ma mi mu me mo'],
  ['ラリルレロ', 'ra ri ru re ro'],
  ['ァィゥェォ', 'a i u e o']
])
  phones.split(' ').forEach((phone, i) => kana.set(row[i], phone))
function kanaPhones(reading: string): string {
  const symbols = reading
    .replace(/こんにちは/g, 'コンニチワ')
    .replace(/は(?=[ァ-ヴー]|$)/gu, 'ワ')
    .replace(/へ(?=[ァ-ヴー]|$)/gu, 'エ')
    .replace(/[ぁ-ゖ]/gu, (c) => String.fromCharCode(c.charCodeAt(0) + 96))
  let result = ''
  for (const c of symbols) {
    if (/[ャュョ]/u.test(c) && result.endsWith('i')) {
      result =
        result.slice(0, -1) + (/[ɕʥʨɲç]i$/u.test(result) ? '' : 'ʲ') + 'auo'['ャュョ'.indexOf(c)]
    } else result += kana.get(c) ?? unsupported()
  }
  return result.replace(/ou/g, 'oː').replace(/uu/g, 'uː')
}

// Spanish spelling is largely regular. Resolve digraphs before single letters and retain stress.
function spanishPhones(word: string): string {
  const spelling = word
    .toLowerCase()
    .replace(/x/g, 'ks')
    .replace(/ch/g, 'ʧ')
    .replace(/ll/g, 'ʝ')
    .replace(/rr|^r/g, 'R')
    .replace(/qu(?=[eiéí])/g, 'k')
    .replace(/gu(?=[eiéí])/g, 'g')
    .replace(/g(?=[eiéí])|j/g, 'x')
    .replace(/c(?=[eiéí])|z/g, 's')
    .replace(/c/g, 'k')
    .replace(/h/g, '')
    .replace(/ñ/g, 'ɲ')
    .replace(/v/g, 'b')
    .replace(/y$/g, 'i')
    .replace(/y/g, 'ʝ')
    .replace(/ü/g, 'u')
  const groups = [...spelling.matchAll(/[iu]?[aeoáéíóú][iu]?|[iu]+/gu)]
  if (!groups.length) return unsupported()
  const accent =
    groups.find((g) => /[áéíóú]/.test(g[0])) ??
    groups.at(/[aeiouns]$/u.test(spelling) && groups.length > 1 ? -2 : -1)!
  const offset = accent.index! + (accent[0].search(/[aeoáéíóú]/u) > 0 ? 1 : 0)
  return (spelling.slice(0, offset) + 'ˈ' + spelling.slice(offset))
    .replace(/[áéíóú]/g, (c) => 'aeiou'['áéíóú'.indexOf(c)])
    .replace(/r/g, 'ɾ')
    .replace(/R/g, 'r')
    .replace(/g/g, 'ɡ')
    .replace(/i(?=ˈ?[aeou])/g, 'j')
    .replace(/u(?=ˈ?[aeio])/g, 'w')
}

export async function createKokoroFrontend(
  directory: string,
  language: Language,
  english?: (word: string) => Promise<string[]>
): Promise<(text: string) => Promise<string>> {
  let pronounce = spanishPhones
  if (language !== 'es') {
    const raw = await readFile(
      join(directory, 'node_modules', 'kokoro-js', 'lexicons', language, 'lexicon.bin.gz')
    )
    const data = gunzipSync(raw, { maxOutputLength: 24 * 1024 * 1024 })
    pronounce = dictionaryReader(data.toString('utf8'), language)
  }
  return async (text) => {
    if ((language === 'es' || language === 'fr') && /[\p{Script=Han}ぁ-ゖァ-ヴ]/u.test(text))
      return unsupported()
    const normalized = normalizeKokoroText(text, language).replace(/[「」『』《》【】]/gu, ' ')

    const words =
      language === 'es' || language === 'fr'
        ? normalized.replace(/(?<=\p{Script=Latin})-(?=\p{Script=Latin})/gu, ' ')
        : normalized
    const tokens =
      words.match(
        /[\p{Script=Han}ぁ-ゖァ-ヴー]+|[\p{Script=Latin}]+(?:['’][\p{Script=Latin}]+)*|\S/gu
      ) ?? []
    const result: string[] = []
    for (const token of tokens) {
      const punctuation = '。、，！？：；'.indexOf(token)
      if (punctuation >= 0) result.push('.,,!?:;'[punctuation])
      else if (/^[.,!?:;()“”"…—]$/u.test(token)) result.push(token)
      else if (/^[¿¡'’·]|^\p{Extended_Pictographic}$|^[\uFE0F\u200D]$/u.test(token)) continue
      else if ('[]{}'.includes(token)) result.push(',')
      else if (token === '/') result.push({ ja: 'suraʔɕu', fr: 'syʁ', es: 'poɾ' }[language])
      else if (token === '-' || token === '−')
        result.push({ ja: 'mainasu', fr: 'mwˈɛ̃', es: 'mˈenos' }[language])
      else if (
        english &&
        language === 'ja' &&
        /^[A-Za-z]{2,}$/u.test(token) &&
        !/^[A-Z]{2,8}$/.test(token)
      ) {
        const phones = (await english(token))
          .join(' ')
          .replaceAll('g', 'ɡ')
          .replaceAll('r', 'ɹ')
          .replaceAll('ɬ', 'l')
          .replaceAll('̩', '')
        if (!phones) return unsupported()
        result.push(phones)
      } else if (
        /^[A-Z]{2,8}$/.test(token) ||
        /^[A-Zp]$/.test(token) ||
        (language === 'ja' && /^[a-z]$/.test(token))
      ) {
        const letters =
          'eɪ biː siː diː iː ɛf ʤiː eɪʧ aɪ ʤeɪ keɪ ɛl ɛm ɛn oʊ piː kjuː ɑɹ ɛs tiː juː viː dʌbəljuː ɛks waɪ ziː'.split(
            ' '
          )
        result.push([...token.toUpperCase()].map((c) => letters[c.charCodeAt(0) - 65]).join(' '))
      } else result.push(pronounce(token))
    }
    if (!result.some((p) => /\p{L}/u.test(p))) return unsupported()
    return result.join(' ').replace(/ +([.,!?:;])/g, '$1')
  }
}
