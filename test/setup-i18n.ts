// Pins the interface language to English for every test.
//
// Deliberately explicit rather than letting the renderer's detection run: jsdom reports 'en-US' by
// default, which would resolve to English anyway, but a CI runner or developer machine with a Chinese
// system language would flip every render assertion in the suite. Pinning here keeps the existing
// English expectations meaningful and makes a locale-dependent test opt in by switching the language
// itself.

import { relative } from 'node:path'
import { expect } from 'vitest'
import { initI18n, prepareI18nLocale } from '../src/renderer/src/i18n'
import { LOCALES } from '../src/shared/locale'

// Renderer tests switch languages synchronously, even in Node. Other host suites
// use English or the native loader and can avoid sanitizing eight catalogs per file.
const { testPath } = expect.getState()
const file = testPath ? relative(process.cwd(), testPath).replaceAll('\\', '/') : ''
const englishOnly =
  typeof document === 'undefined' &&
  ['src/main/', 'src/shared/', 'scripts/'].some((root) => file.startsWith(root))

if (!englishOnly) await Promise.all(LOCALES.map(prepareI18nLocale))
initI18n('en')
