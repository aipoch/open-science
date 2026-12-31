import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { kokoroIdentity, localNarrationIdentity } from './kokoro.js'
import * as bundles from './narration-bundles.js'
import { isMultilingualCdnEnabled } from './runtime.js'
import { normalizeKokoroText } from './kokoro-frontend.js'
import {
  createRomanceFrontend,
  normalizeRomanceSpeech,
  pronounceRomance,
  romanceDirectory
} from './kokoro-romance.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('shared Spanish and French pronunciation', () => {
  it('selects only explicitly enabled development voices and separates cache identities', () => {
    vi.spyOn(bundles, 'narrationRollout').mockReturnValue('pending')
    vi.stubEnv('OPEN_SCIENCE_KOKORO_CDN_PREVIEW', undefined)
    vi.stubEnv('OPEN_SCIENCE_HOST_PACKAGED', '0')
    vi.stubEnv('OPEN_SCIENCE_KOKORO_ES_FR_DIR', undefined)
    const voices = ['af_heart', 'jf_alpha', 'zm_009'] as const
    const basic = voices.map((v) => kokoroIdentity(1, v))
    const old = ['ef_dora', 'ff_siwis'] as const
    const legacy = old.map((v) => localNarrationIdentity(v))
    vi.stubEnv('OPEN_SCIENCE_KOKORO_ES_FR_DIR', 'shared')
    expect(voices.map((v) => kokoroIdentity(1, v))).toEqual(basic)
    for (const [i, voice] of old.entries()) {
      expect(romanceDirectory(voice)).toBe('shared')
      expect(localNarrationIdentity(voice)).not.toBe(legacy[i])
      expect(localNarrationIdentity(voice)).toBe(kokoroIdentity(1, voice))
    }
    vi.stubEnv('OPEN_SCIENCE_HOST_PACKAGED', '1')
    expect(old.map((v) => localNarrationIdentity(v))).toEqual(legacy)
    vi.stubEnv('OPEN_SCIENCE_HOST_PACKAGED', undefined)
    expect(romanceDirectory('ef_dora')).toBeUndefined()
  })

  it('rejects altered engine bytes before evaluating any JavaScript', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kokoro-pronunciation-'))
    try {
      await writeFile(join(root, 'espeak-ng.js'), Buffer.alloc(841996))
      await expect(createRomanceFrontend(root, join(root, 'runtime'), 'fr')).rejects.toThrow(
        'checksum'
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not turn Spanish numbers in the twenties into twenty-one', () => {
    expect(
      normalizeKokoroText('21 22 23 24 25 26 27 28 29', 'es').split(/\s+/).filter(Boolean)
    ).toEqual([
      'veintiuno',
      'veintidós',
      'veintitrés',
      'veinticuatro',
      'veinticinco',
      'veintiséis',
      'veintisiete',
      'veintiocho',
      'veintinueve'
    ])
  })
  it.each([
    [
      'es',
      'p < 0,05; p > 0.10.',
      'p menor que cero coma cero cinco; p mayor que cero coma uno cero.'
    ],
    [
      'fr',
      'p ≤ 0,05; p ≥ 0.10.',
      'p inférieur ou égal à zéro virgule zéro cinq; p supérieur ou égal à zéro virgule un zéro.'
    ],
    ['es', '−12,5 % y 25 °C', 'menos doce coma cinco por ciento y veinticinco grados Celsius'],
    ['fr', '−.05 ± 0,02', 'moins zéro virgule zéro cinq plus ou moins zéro virgule zéro deux'],
    [
      'es',
      '5 mg/L y 3,14 × 10^-3',
      'cinco miligramos por litro y tres coma uno cuatro por diez elevado a menos tres'
    ],
    [
      'fr',
      '5 mg/mL et 2 × 10⁻⁶',
      'cinq milligrammes par millilitre et deux fois dix puissance moins six'
    ],
    ['fr', 'En 2026, 004.', 'En 2026, zéro zéro quatre.']
  ] as const)('preserves scientific values in %s: %s', (lang, input, goal) =>
    expect(normalizeRomanceSpeech(input, lang)).toBe(goal)
  )

  it('preserves French liaison across words and punctuation between phrases', () => {
    const engine = {
      set_voice: vi.fn(),
      synthesize_ipa: vi
        .fn()
        .mockReturnValueOnce({ code: 0, ipa: 'l_e-_z ɑ̃_f_ˈɑ̃_z a_ʁ_ˈi_v_t a p_a_ʁ_ˈi\n' })
        .mockReturnValueOnce({ code: 0, ipa: 'b_ɔ̃_ʒ_ˈu_ʁ\n' })
    }
    expect(pronounceRomance(engine, 'Les enfants arrivent à Paris. Bonjour!')).toBe(
      'lez ɑ̃fˈɑ̃z aʁˈivt a paʁˈi. bɔ̃ʒˈuʁ!'
    )
    expect(engine.synthesize_ipa.mock.calls).toEqual([
      ['Les enfants arrivent à Paris'],
      ['Bonjour']
    ])
  })
  it('maps only tied phones and removes language switch flags', () => {
    const engine = {
      set_voice: vi.fn(),
      synthesize_ipa: () => ({ code: 0, ipa: 'tʃ_ˈa t_ʃ (en)_ˈəʊ_p_ə_n_(fr)' })
    }
    expect(pronounceRomance(engine, 'test')).toBe('ʧˈa tʃ ˈQpən')
  })
  it('fails closed on incompatible scripts, raw markup and engine errors', () => {
    const engine = { set_voice: vi.fn(), synthesize_ipa: vi.fn(() => ({ code: 1, ipa: 'wrong' })) }
    for (const input of ['Otro texto 中文', '<voice name="en">', '[[x]]', 'a\0b', '...'])
      expect(() => pronounceRomance(engine, input)).toThrow()
    expect(engine.synthesize_ipa).not.toHaveBeenCalled()
    expect(() => pronounceRomance(engine, 'Hola')).toThrow('phonemize')
  })
})

it('uses only the leased bundle for a CDN preview, and ignores development overrides on packaged hosts', () => {
  vi.spyOn(bundles, 'narrationRollout').mockReturnValue('pending')
  vi.stubEnv('OPEN_SCIENCE_KOKORO_CDN_PREVIEW', '1')
  vi.stubEnv('OPEN_SCIENCE_HOST_PACKAGED', '0')
  vi.stubEnv('OPEN_SCIENCE_KOKORO_ES_FR_DIR', 'external')
  expect(romanceDirectory('ef_dora', 'lease')).toBe('lease')
  expect(romanceDirectory('ff_siwis', 'lease')).toBe('lease')
  expect(romanceDirectory('jf_alpha', 'lease')).toBeUndefined()
  expect(kokoroIdentity(1, 'ef_dora')).toContain('espeak')
  vi.stubEnv('OPEN_SCIENCE_HOST_PACKAGED', '1')
  expect(romanceDirectory('ef_dora', 'lease')).toBeUndefined()
  expect(kokoroIdentity(1, 'ef_dora')).not.toContain('espeak')
})

it.each(['pending', 'approved', 'published'] as const)(
  'only serves published resources to packaged clients: %s',
  (stage) => {
    vi.spyOn(bundles, 'narrationRollout').mockReturnValue(stage)
    vi.stubEnv('OPEN_SCIENCE_HOST_PACKAGED', '1')
    vi.stubEnv('OPEN_SCIENCE_KOKORO_CDN_PREVIEW', '1')
    vi.stubEnv('OPEN_SCIENCE_KOKORO_ES_FR_DIR', 'untrusted')
    expect(isMultilingualCdnEnabled()).toBe(stage === 'published')
    expect(romanceDirectory('ff_siwis', 'leased')).toBe(
      stage === 'published' ? 'leased' : undefined
    )
  }
)
