import { prepareMandarinExpressions, ungroupThousands } from './scientific-text.js'
// Offline Mandarin pronunciation for Kokoro v1.1-zh. Tone rules adapted from Misaki 0.9.4 (Apache-2.0).
const digits = '零一二三四五六七八九'
const spell = (n: string): string => [...n].map((c) => digits[+c]).join('')
function integer(n: string): string {
  if (n.startsWith('0') || n.length > 12) return spell(n)
  if (n.length > 4) {
    const k = n.length > 8 ? 8 : 4,
      rest = n.slice(-k).replace(/^0+/, '')
    return (
      integer(n.slice(0, -k)) +
      (k === 8 ? '亿' : '万') +
      (rest
        ? (rest.length < k ? '零' : '') +
          (rest.length === 2 && rest[0] === '1' ? '一' : '') +
          integer(rest)
        : '')
    )
  }
  let s = '',
    zero = false
  for (let i = 0; i < n.length; i++) {
    const a = n[i],
      k = n.length - 1 - i
    if (a === '0') {
      zero = true
      continue
    }
    if (zero) s += '零'
    zero = false
    if (!(i === 0 && a === '1' && k === 1)) s += digits[+a]
    s += ['', '十', '百', '千'][k]
  }
  return s
}
function number(sign: string, n: string, dec: string, unit: string): string {
  const s =
    (sign === '+' ? '正' : sign ? '负' : '') +
    (unit === '%' ? '百分之' : '') +
    integer(n) +
    (dec ? '点' + spell(dec) : '')
  return (
    s +
    ((
      {
        '°C': '摄氏度',
        '°': '度',
        'm/s': '米每秒',
        'km/h': '千米每小时',
        '°F': '华氏度',
        h: '小时',
        min: '分钟',
        ms: '毫秒',
        mg: '毫克',
        cm: '厘米',
        mm: '毫米',
        mL: '毫升',
        μL: '微升',
        μm: '微米',
        'mg/mL': '毫克每毫升',
        'mg/kg': '毫克每千克',
        'μg/mL': '微克每毫升',
        'μg/L': '微克每升',
        'μmol/L': '微摩尔每升',
        'mmol/L': '毫摩尔每升',
        μg: '微克',
        mmHg: '毫米汞柱',
        'mg/L': '毫克每升',
        km: '千米',
        kg: '千克',
        nm: '纳米',
        Hz: '赫兹',
        kHz: '千赫兹'
      } as Record<string, string>
    )[unit] ?? '')
  )
}
const cmp: Record<string, string> = {
  '<': '小于',
  '>': '大于',
  '<=': '小于等于',
  '>=': '大于等于',
  '=': '等于',
  '≤': '小于等于',
  '≥': '大于等于',
  '±': '正负',
  '≠': '不等于',
  '≈': '约等于'
}
const greek: Record<string, string> = {
  α: '阿尔法',
  β: '贝塔',
  γ: '伽马',
  δ: '德尔塔',
  ε: '艾普西隆',
  ζ: '泽塔',
  η: '伊塔',
  θ: '西塔',
  ι: '约塔',
  κ: '卡帕',
  λ: '拉姆达',
  μ: '缪',
  ν: '纽',
  ξ: '克西',
  ο: '奥密克戎',
  π: '派',
  ρ: '柔',
  σ: '西格玛',
  τ: '陶',
  υ: '宇普西隆',
  φ: '斐',
  χ: '卡伊',
  ψ: '普西',
  ω: '欧米伽'
}

export function normalizeChineseSpeech(input: string): string {
  if (input.length > 50000) throw Error('Input too long')
  const canonical = prepareMandarinExpressions(input)
    .replace(
      /(\d)\s*(mm|cm|km|m)([²³])(?=$|[^A-Za-z0-9])/gu,
      (_, d, u, e) =>
        d +
        (e === '²' ? '平方' : '立方') +
        ({ mm: '毫米', cm: '厘米', m: '米', km: '千米' } as Record<string, string>)[u]
    )
    .replaceAll('，', ', ')
    // Preserve the operator before NFKC folds superscripts/subscripts to digits.
    .replace(/([A-Za-zα-ωΑ-Ω0-9])([⁻⁺]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+)/gu, '$1^$2')
    .replace(/([A-Za-zα-ωΑ-Ω])([₀-₉]+)/gu, '$1下标$2')
    .normalize('NFKC')
    .replace(/(?<![0-9-])(\d{4})-(\d{2})-(\d{2})(?![0-9-])/g, (raw, y, m, d) => {
      const date = new Date(raw + 'T00:00:00Z')
      if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== raw)
        throw Error('Invalid date')
      return spell(y) + '年' + integer(String(+m)) + '月' + integer(String(+d)) + '日'
    })
  const s = ungroupThousands(canonical)
    .replace(/(?<![\d.])\.(?=\d)/g, '0.')
    .replace(/(?<=\d)\s*[-−]\s*(?=\d)/g, '减')
    .replace(/(?<=\d)\s*(?:[eE]|×\s*10\s*\^)\s*([+−-]?\d+)/g, '乘以十的$1次方')
    .replace(/(?<![\d.])10\s*\^\s*([+−-]?\d+)/g, '十的$1次方')
    .replace(
      /([A-Za-zα-ωΑ-Ω0-9])\^([+−-]?\d+)/gu,
      (_, base, exponent) =>
        base + (exponent === '2' ? '的平方' : exponent === '3' ? '的立方' : `的${exponent}次方`)
    )
    .replace(/(?<=[\d方])\s*\+\s*(?=[\dA-Za-zα-ωΑ-Ω])/gu, '加')
    .replace(/×/g, '乘以')
    // Blood pressure and compound units have distinct readings. Never reverse
    // the components of a date or part of a decimal as if it were a fraction.
    .replace(/(?<![\d./])(\d+)\s*\/\s*(\d+)(?![\d/]|\.\d)/gu, '$2分之$1')
    .replace(/<=|>=|[<>=≤≥±≠≈]/g, (c) => ' ' + cmp[c] + ' ')
    .replace(/\b([A-Z]+)-seq\b/g, '$1 sequencing')
    .replace(/([A-Za-z])[-_](?=[A-Za-z])/g, '$1 ')
    .replace(/(?<!\d)\d{4}(?=\s*年)/g, spell)
    .replace(
      /([+−-]?)(\d+)(?:\.(\d+))?(?:[ \t]*(%|°[CF]?|(?:km\/h|m\/s|mg\/mL|mg\/kg|mg\/L|μg\/mL|μg\/L|μmol\/L|mmol\/L|mmHg|μg|min|ms|kg|mg|cm|mm|mL|μL|μm|km|nm|kHz|Hz|h)(?![a-zA-Z])))?/g,
      (_, sg, n, d, u) => number(sg, n, d, u)
    )
    // Units such as μg/mL have already consumed their micro prefix.
    .replace(/[α-ωΑ-Ω]/gu, (c) => greek[c.toLowerCase()] ?? c)
    .replace(/\b[a-z]+(?:[A-Z][a-z]*)+\b/g, (w) =>
      w
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .split(' ')
        .map((x) =>
          /^(?:Zh|En|Ja|Es|Fr)$/.test(x)
            ? x.toUpperCase().split('').join(' ')
            : /^[A-Z]+$/.test(x)
              ? x
              : x.toLowerCase()
        )
        .join(' ')
    )
    .replace(/[‘’“”"'`]/gu, ' ')
    .replace(/[•▪▫]/gu, '，')
    .replace(/[·…]/gu, ',')
    .replace(/[()「」『』《》【】[\]{}]/gu, ',')
    .replace(/[,、](?:\s*[,、])*/gu, '，')
    .replace(/，(?=[。！？；]|$)/gu, '')
    .replace(/:/g, '：')
    .replace(/!/g, '！')
    .replace(/\?/g, '？')
    .replace(/\s+/gu, ' ')
    .replace(/(?<=[一-鿿]) +(?=[一-鿿])/gu, '')
    .replace(/ ([，。！？；：])/gu, '$1')
    .replace(/([，。！？；：]) /gu, '$1')
    .trim()
  return s
}
type Lexicon = {
  reading: Record<string, string>
  soft: string[]
  keep: string[]
  er: string[]
  keepEr: string[]
}
// The caller has already checked the pinned bundle. Decode each dictionary once per worker.
export function createChineseFrontend(load: (file: string) => string): (text: string) => string[] {
  const dict = new Map<string, [number, string]>()
  const lines = load('segment.bin.gz').split('\n')
  const total = Math.log(Number(lines.shift()))
  let max = 0
  for (const line of lines) {
    const [word, freq, pos] = line.split(' ')
    dict.set(word, [Math.log(+freq) - total, pos])
    max = Math.max(max, word.length)
  }
  const { reading, soft, keep, er, keepEr } = JSON.parse(load('pronunciation.bin.gz')) as Lexicon
  let english: Record<string, string> | undefined
  function segment(s: string): string[] {
    const len = s.length,
      score = new Float64Array(len + 1),
      next = new Int32Array(len)
    for (let i = len - 1; i >= 0; i--) {
      score[i] = -Infinity
      for (let j = i + 1; j <= Math.min(len, i + max); j++) {
        const row = dict.get(s.slice(i, j))
        if (!row && j !== i + 1) continue
        const val = (row?.[0] ?? -total) + score[j]
        if (val >= score[i]) {
          score[i] = val
          next[i] = j
        }
      }
    }
    const words: string[] = []
    for (let i = 0; i < len; i = next[i]) words.push(s.slice(i, next[i]))
    return words
  }
  function syllables(w: string): string[] {
    if (reading[w]) return reading[w].match(/[^1-5]+[1-5]/gu) ?? []
    const r: string[] = []
    for (let i = 0; i < w.length;) {
      let j = Math.min(i + max, w.length)
      while (j > i && !reading[w.slice(i, j)]) j--
      if (j === i) throw Error('Unknown Chinese character')
      r.push(...syllables(w.slice(i, j)))
      i = j
    }
    return r
  }
  function zh(s: string): string {
    const words = segment(s),
      groups: string[] = []
    for (let i = 0; i < words.length; i++) {
      let w = words[i]
      if ((w === '一' || w === '不') && words[i + 1]) {
        if (w === '一' && groups.at(-1) === words[i + 1]) w = groups.pop() + w
        w += words[++i]
      }
      if (groups.length && (w === '儿' || groups.at(-1) === w)) w = groups.pop() + w
      groups.push(w)
    }
    const merged: string[] = []
    for (const w of groups) {
      const prev = merged.at(-1)
      if (
        prev &&
        !(prev.length === 2 && prev[0] === prev[1]) &&
        prev.length + w.length <= 3 &&
        syllables(prev).at(-1)!.endsWith('3') &&
        syllables(w)[0].endsWith('3')
      )
        merged[merged.length - 1] += w
      else merged.push(w)
    }
    return merged
      .map((w) => {
        const p = syllables(w)
        if (p.length !== w.length) throw Error('Invalid syllable count')
        const pos = dict.get(w)?.[1] ?? ''
        const set = (i: number, n: number): void => {
          p[i] = p[i].slice(0, -1) + n
        }
        for (let i = 0; i < w.length; i++) {
          if (w[i] === '一' && w[i - 1] === '第') set(i, 1)
          if (
            w[i] === '一' &&
            p[i + 1] &&
            w[i - 1] !== '第' &&
            !/^[零一二三四五六七八九十百千万]+$/.test(w)
          )
            set(
              i,
              w.length === 3 && w[i - 1] === w[i + 1] && dict.get(w[i - 1])?.[1]?.startsWith('v')
                ? 5
                : /[45]$/.test(p[i + 1])
                  ? 2
                  : 4
            )
          if (w[i] === '不' && p[i + 1] && p[i + 1].endsWith('4')) set(i, 2)
          if (
            w[i] === '个' &&
            i > 0 &&
            /[零一二三四五六七八九十几有两半多各整每做是]/.test(w[i - 1])
          )
            set(i, 5)
          if (!keep.includes(w) && w[i] === w[i - 1] && /^[nva]/.test(pos)) set(i, 5)
        }
        if (
          !keep.includes(w) &&
          (/[上下进出回过起开][来去]$/.test(w) ||
            /[吧呢啊呐呀嘛哦哟的地得]$/.test(w) ||
            soft.includes(w) ||
            soft.includes(w.slice(-2)) ||
            (/们$|子$/.test(w) && w.length > 1 && ['n', 'r'].includes(pos)) ||
            /^(?:.*[零一二三四五六七八九十几有两半多各整每做是])?个$/.test(w))
        )
          set(w.length - 1, 5)
        if (p.length === 3) {
          const split = dict.has(w.slice(0, 2)) ? 2 : 1
          if (p.every((x) => x.endsWith('3'))) {
            if (split === 2) set(0, 2)
            set(1, 2)
          } else if (p[0].endsWith('3') && p[1].endsWith('3')) set(0, 2)
          else if (split === 1 && p[1].endsWith('3') && p[2].endsWith('3')) set(1, 2)
        } else
          for (let i = 0; i < p.length - 1; i++)
            if (p[i].endsWith('3') && p[i + 1].endsWith('3') && !(p.length === 4 && i === 1))
              set(i, 2)
        if (
          w.length > 1 &&
          w.endsWith('儿') &&
          (!keepEr.includes(w) || er.includes(w)) &&
          /ㄦ[25]$/.test(p.at(-1)!)
        ) {
          p.pop()
          p[p.length - 1] = p.at(-1)!.replace(/([1-5])$/, 'R$1')
        }
        return p.join('')
      })
      .join('/')
  }
  function latin(w: string): string {
    const words = (english ??= JSON.parse(load('en.bin.gz')) as Record<string, string>)
    const entry = (k: string): string | undefined =>
      Object.hasOwn(words, k) ? words[k] : undefined
    const exact = entry(w)
    if (exact) return exact
    const lower = entry(w.toLowerCase())
    if (!/^[A-Z]+$/.test(w) && lower) return lower
    if (w.length > 12) throw Error('Unknown English term')
    return [...w.toUpperCase()]
      .map((l, i) => {
        const x = entry(l)
        if (!x) throw Error('Unknown letter')
        return i === w.length - 1 ? x : x.replaceAll('ˈ', 'ˌ')
      })
      .join('')
  }
  const punct: Record<string, string> = {
    '。': '.',
    '，': ',',
    '！': '!',
    '？': '?',
    '：': ':',
    '；': ';'
  }
  function pronounce(spoken: string): string {
    const out: string[] = []
    for (const w of spoken.match(/[一-鿿]+|[A-Za-z]+|[^\s]/gu) ?? []) {
      if (/^[一-鿿]/.test(w)) out.push(zh(w))
      else if (/^[a-zA-Z]/.test(w)) out.push(latin(w).replaceAll('ɾ', 'T').replaceAll('ʔ', 't'))
      else if (punct[w] || '.,:;?!'.includes(w)) {
        const p = punct[w] ?? w
        if (out.length && /[1-5]$/.test(out.at(-1)!)) out[out.length - 1] += p
        else out.push(p)
      } else throw Error('Unsupported symbol')
    }

    return out.join(' ')
  }

  // A word boundary controls pronunciation, not an inference call. Keep short sentences intact.
  return (text: string): string[] => {
    const normalized = normalizeChineseSpeech(text)
    const parts: string[] = []
    let pending = ''
    const flush = (): void => {
      if (pending) {
        parts.push(pending)
        pending = ''
      }
    }
    for (const match of normalized.matchAll(
      /[^，。！？；,;!?]+[，。！？；,;!?]*|[，。！？；,;!?]+/gu
    )) {
      const clause = match[0].trim()
      if (!clause) continue
      const phones = pronounce(clause)
      if (!/\p{L}/u.test(phones)) {
        if (pending) pending += phones
        continue
      }
      if (pending && pending.length + 1 + phones.length > 120) flush()
      if (phones.length <= 120) {
        pending += (pending ? ' ' : '') + phones
        continue
      }
      // Long unpunctuated text is cut at a phoneme word separator, never within a syllable.
      for (const token of phones.split(/([ /])/u)) {
        if (token.length > 510) throw Error('Chinese speech word too long.')
        if (pending.length + token.length > 120 && !/^[ /]$/.test(token)) {
          pending = pending.replace(/[ /]+$/u, '')
          flush()
        }
        pending += token
      }
    }
    flush()
    if (!parts.length || parts.length > 128) throw Error('Invalid Chinese speech length.')
    return parts
  }
}
