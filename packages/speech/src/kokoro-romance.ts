import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { KokoroVoice } from './contracts.js'
import { normalizeKokoroText } from './kokoro-frontend.js'
import { stageRuntimeAsset, readRuntimeAsset, isMultilingualCdnEnabled } from './runtime.js'
import { compressedRomanceData, romanceScript, romanceData } from './narration-bundles.js'
import { gunzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'

type Language = 'es' | 'fr'
// The staging directory is a development override only, never a packaged dependency.
export const romanceDirectory = (voice: KokoroVoice, installed?: string): string | undefined => {
  if (voice !== 'ef_dora' && voice !== 'ff_siwis') return undefined
  if (isMultilingualCdnEnabled()) return installed
  return process.env.OPEN_SCIENCE_HOST_PACKAGED === '0'
    ? process.env.OPEN_SCIENCE_KOKORO_ES_FR_DIR?.trim() || undefined
    : undefined
}

type Engine = {
  set_voice(id: Language): number
  synthesize_ipa(text: string): { code: number; ipa: string }
}

// eSpeak separates phones with underscores. Map only within a single phone, not
// across its neighbors (e.g. t_ʃ), to match the Kokoro v1 vocabulary.
const tied: Record<string, string> = {
  aɪ: 'I',
  aʊ: 'W',
  dz: 'ʣ',
  dʒ: 'ʤ',
  eɪ: 'A',
  oʊ: 'O',
  əʊ: 'Q',
  ss: 'S',
  ts: 'ʦ',
  tʃ: 'ʧ',
  ɔɪ: 'Y'
}

export function normalizeRomanceSpeech(text: string, language: Language): string {
  const units: Record<string, [string, string]> = {
    'mg/L': ['miligramos por litro', 'milligrammes par litre'],
    'mg/mL': ['miligramos por mililitro', 'milligrammes par millilitre'],
    'm/s': ['metros por segundo', 'mètres par seconde'],
    'km/h': ['kilómetros por hora', 'kilomètres par heure'],
    mg: ['miligramos', 'milligrammes'],
    kg: ['kilogramos', 'kilogrammes'],
    mL: ['mililitros', 'millilitres'],
    cm: ['centímetros', 'centimètres'],
    mm: ['milímetros', 'millimètres']
  }
  const expanded = text
    .replace(
      /(?<=\d)\s*(mg\/mL|mg\/L|m\/s|km\/h|mg|kg|mL|cm|mm)\b/gu,
      (_, unit: string) => ' ' + units[unit][language === 'es' ? 0 : 1]
    )
    .replace(/(^|[\s=<>≤≥±+−-])[.,](?=\d)/gu, (_, prefix: string) => prefix + '0,')
  return normalizeKokoroText(expanded, language, true)
    .replace(/[¿¡]/gu, '')
    .replaceAll('’', "'")
    .replaceAll('«', '“')
    .replaceAll('»', '”')
    .replace(/\s+/gu, ' ')
    .replace(/ +([.,!?;:])/gu, '$1')
    .trim()
}

export function pronounceRomance(engine: Engine, text: string): string {
  if (!text || text.length > 20000 || /[^\p{Script=Latin}\d\s.,:;!?()“”"'…—-]/u.test(text))
    throw new Error('Unsupported text for this local voice.')
  // Convert phrases, not words: the context determines French liaison and stress.
  // Restore punctuation ourselves since the IPA API omits it.
  const result = text.replace(/[^.,:;!?()“”"…—]+/gu, (phrase) => {
    if (!phrase.trim()) return phrase
    const { code, ipa } = engine.synthesize_ipa(phrase.trim())
    if (code !== 0 || !ipa.trim()) throw new Error('Unable to phonemize local speech.')
    const phones = ipa
      .replace(/\([a-z-]+\)/gu, '')
      .replaceAll('-', '')
      .replace(/[a-zɪʊəɔʒʃ]+/gu, (phone) => (Object.hasOwn(tied, phone) ? tied[phone] : phone))
      .replaceAll('_', '')
      .replace(/\s+/gu, ' ')
      .trim()
    if (!/\p{L}/u.test(phones)) throw new Error('Invalid speech phonemes.')
    return (phrase.startsWith(' ') ? ' ' : '') + phones
  })
  if (!/\p{L}/u.test(result)) throw new Error('No speakable text.')
  return result
}

export async function createRomanceFrontend(
  source: string,
  directory: string,
  language: Language
): Promise<(text: string) => string> {
  const entry = join(directory, 'espeak-ng.mjs')
  await stageRuntimeAsset(source, entry, romanceScript)
  const dataPath = join(directory, romanceData.file)
  if (isMultilingualCdnEnabled()) {
    const compressed = await readRuntimeAsset(source, compressedRomanceData)
    const bytes = gunzipSync(compressed, { maxOutputLength: romanceData.size })
    if (
      bytes.length !== romanceData.size ||
      createHash('sha256').update(bytes).digest('hex') !== romanceData.sha256
    )
      throw new Error('Invalid pronunciation data.')
    await writeFile(dataPath, bytes, { flag: 'wx' })
  } else await stageRuntimeAsset(source, dataPath, romanceData)
  const { default: load } = (await import(pathToFileURL(entry).href)) as {
    default: (options: { printErr: () => void }) => Promise<{ eSpeakNGWorker: new () => Engine }>
  }
  const runtime = await load({ printErr: () => undefined })
  const engine = new runtime.eSpeakNGWorker()
  if (engine.set_voice(language) !== 0) throw new Error('Unsupported speech language.')
  return (text) => pronounceRomance(engine, normalizeRomanceSpeech(text, language))
}
