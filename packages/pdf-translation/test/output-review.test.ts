import { expect, it } from 'vitest'
import {
  pdfTranslationFailureMessage,
  pdfTranslationOutputRejected,
  pdfTranslationRetryFeedback,
  type PdfTranslationOutputFindings
} from '../src/translation/output-review.js'

const clean: PdfTranslationOutputFindings = {
  missing: [],
  missingNumericUnits: [],
  changedNumericSign: false,
  extraNumbers: false,
  missingCitationIdentities: [],
  missingMathIdentifiers: [],
  missingProperName: false,
  mathMarkup: false,
  reorderedInlineMath: false,
  untranslated: false,
  changedLabel: false,
  commentary: false,
  replacementCharacters: false,
  contextLeak: false
}
const answer = { text: '译文', finished: true, protectedPhrases: false }

it('accepts a finished answer without findings', () => {
  expect(pdfTranslationOutputRejected(answer, clean)).toBe(false)
})

it('rejects unfinished, empty and oversized answers', () => {
  expect(pdfTranslationOutputRejected({ ...answer, finished: false }, clean)).toBe(true)
  expect(pdfTranslationOutputRejected({ ...answer, text: '' }, clean)).toBe(true)
  expect(pdfTranslationOutputRejected({ ...answer, text: 'x'.repeat(100001) }, clean)).toBe(true)
  expect(pdfTranslationFailureMessage({ ...answer, finished: false }, clean)).toBe(
    'The model did not finish the translation.'
  )
  expect(pdfTranslationRetryFeedback({ ...answer, finished: false }, clean)).toEqual({
    reason: 'incomplete-output'
  })
})

it('prefers context leakage and commentary over every numeric finding', () => {
  const findings = { ...clean, missing: ['3'], commentary: true, contextLeak: true }
  expect(pdfTranslationRetryFeedback(answer, findings)).toEqual({ reason: 'context-leakage' })
  expect(pdfTranslationRetryFeedback(answer, { ...findings, contextLeak: false })).toEqual({
    reason: 'commentary-output'
  })
  // The message keeps its own priority: numeric omissions outrank commentary.
  expect(pdfTranslationFailureMessage(answer, findings)).toBe(
    'The translation omitted required numeric values.'
  )
})

it('reports missing numerals only for a finished answer within bounds', () => {
  const findings = { ...clean, missing: ['3'], missingNumericUnits: ['mg'] }
  expect(pdfTranslationRetryFeedback(answer, findings)).toEqual({
    reason: 'missing-numeric-literals',
    missingNumericLiterals: ['3']
  })
  expect(pdfTranslationRetryFeedback({ ...answer, finished: false }, findings)).toEqual({
    reason: 'changed-numeric-unit',
    requiredNumericUnits: ['mg']
  })
  // Protected phrases keep the numeric retry even when the restored answer is empty.
  expect(
    pdfTranslationRetryFeedback({ text: '', finished: true, protectedPhrases: true }, findings)
  ).toEqual({ reason: 'missing-numeric-literals', missingNumericLiterals: ['3'] })
  expect(
    pdfTranslationFailureMessage({ text: '', finished: true, protectedPhrases: true }, findings)
  ).toBe('The model did not preserve the required numeric phrases.')
})

it('falls through the remaining reasons in priority order', () => {
  const order: [Partial<PdfTranslationOutputFindings>, string][] = [
    [{ changedNumericSign: true }, 'changed-numeric-sign'],
    [{ extraNumbers: true }, 'unexpected-numeric-literals'],
    [{ missingCitationIdentities: ['[1]'] }, 'missing-citation-identities'],
    [{ missingMathIdentifiers: ['x'] }, 'missing-math-identifiers'],
    [{ missingProperName: true }, 'missing-proper-name'],
    [{ reorderedInlineMath: true }, 'reordered-inline-math'],
    [{ mathMarkup: true }, 'math-markup'],
    [{ changedLabel: true }, 'changed-label-meaning'],
    [{ untranslated: true }, 'untranslated-output'],
    [{ replacementCharacters: true }, 'incomplete-output']
  ]
  let findings = { ...clean }
  for (const [flag] of order) findings = { ...findings, ...flag }
  for (const [flag, reason] of order) {
    expect(pdfTranslationOutputRejected(answer, findings)).toBe(true)
    expect(pdfTranslationRetryFeedback(answer, findings).reason).toBe(reason)
    findings = {
      ...findings,
      ...Object.fromEntries(
        Object.entries(flag).map(([k, v]) => [k, Array.isArray(v) ? [] : false])
      )
    }
  }
})
