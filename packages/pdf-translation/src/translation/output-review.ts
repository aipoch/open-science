import {
  pdfTranslationAddsNumericLiterals,
  pdfTranslationChangesNumericSigns,
  pdfTranslationConfusesScientificLabel,
  pdfTranslationCopiesEnglishProse,
  pdfTranslationCopiesNeighborFormula,
  pdfTranslationDropsStandaloneProperName,
  pdfTranslationHasCommentary,
  pdfTranslationIntroducesMathMarkup,
  pdfTranslationIntroducesReplacementCharacters,
  pdfTranslationMissingCitationIdentities,
  pdfTranslationMissingMathIdentifiers,
  pdfTranslationReordersInlineMath
} from './recovery.js'
import { pdfTranslationMissingNumericUnits } from './numeric-units.js'
import { missingSourceNumbers } from './validation.js'

export type PdfTranslationRetryReason =
  | 'missing-numeric-literals'
  | 'unexpected-numeric-literals'
  | 'changed-numeric-sign'
  | 'changed-numeric-unit'
  | 'changed-label-meaning'
  | 'untranslated-output'
  | 'incomplete-output'
  | 'commentary-output'
  | 'context-leakage'
  | 'missing-citation-identities'
  | 'missing-proper-name'
  | 'reordered-inline-math'
  | 'math-markup'
  | 'missing-math-identifiers'

export type PdfTranslationRetryFeedback = {
  sourceIndex: number
  reason: PdfTranslationRetryReason
  missingNumericLiterals?: string[]
  requiredNumericUnits?: string[]
  missingCitationIdentities?: string[]
  missingMathIdentifiers?: string[]
  missingProtectedLiterals?: string[]
}

/** Every independent check of one model answer against its source paragraph. */
export type PdfTranslationOutputFindings = {
  missing: string[]
  missingNumericUnits: string[]
  changedNumericSign: boolean
  extraNumbers: boolean
  missingCitationIdentities: string[]
  missingMathIdentifiers: string[]
  missingProperName: boolean
  mathMarkup: boolean
  reorderedInlineMath: boolean
  untranslated: boolean
  changedLabel: boolean
  commentary: boolean
  replacementCharacters: boolean
  contextLeak: boolean
}

export function reviewPdfTranslationOutput(
  source: string,
  text: string,
  language: string,
  neighbors: readonly string[]
): PdfTranslationOutputFindings {
  return {
    missing: missingSourceNumbers(source, text),
    missingNumericUnits: pdfTranslationMissingNumericUnits(source, text),
    changedNumericSign: pdfTranslationChangesNumericSigns(source, text),
    extraNumbers: pdfTranslationAddsNumericLiterals(source, text),
    missingCitationIdentities: pdfTranslationMissingCitationIdentities(source, text),
    missingMathIdentifiers: pdfTranslationMissingMathIdentifiers(source, text),
    missingProperName: pdfTranslationDropsStandaloneProperName(source, text),
    mathMarkup: pdfTranslationIntroducesMathMarkup(source, text),
    reorderedInlineMath: pdfTranslationReordersInlineMath(source, text),
    untranslated: pdfTranslationCopiesEnglishProse(source, text, language),
    changedLabel: pdfTranslationConfusesScientificLabel(source, text),
    commentary: pdfTranslationHasCommentary(source, text),
    replacementCharacters: pdfTranslationIntroducesReplacementCharacters(source, text),
    contextLeak: pdfTranslationCopiesNeighborFormula(source, text, neighbors)
  }
}

/** The finished answer and the stop condition of the request that produced it. */
export type PdfTranslationAnswer = {
  text: string
  finished: boolean
  /** Numeric phrases were protected before the request. */
  protectedPhrases: boolean
}

const MAX_ANSWER_LENGTH = 100000

export function pdfTranslationOutputRejected(
  answer: PdfTranslationAnswer,
  findings: PdfTranslationOutputFindings
): boolean {
  const f = findings
  return (
    !answer.finished ||
    !answer.text ||
    answer.text.length > MAX_ANSWER_LENGTH ||
    f.missing.length > 0 ||
    f.extraNumbers ||
    f.changedNumericSign ||
    f.missingNumericUnits.length > 0 ||
    f.missingCitationIdentities.length > 0 ||
    f.missingMathIdentifiers.length > 0 ||
    f.missingProperName ||
    f.reorderedInlineMath ||
    f.mathMarkup ||
    f.untranslated ||
    f.changedLabel ||
    f.commentary ||
    f.replacementCharacters ||
    f.contextLeak
  )
}

type Feedback = Omit<PdfTranslationRetryFeedback, 'sourceIndex'>
type FeedbackRule = {
  readonly applies: (
    answer: PdfTranslationAnswer,
    findings: PdfTranslationOutputFindings
  ) => boolean
  readonly feedback: (findings: PdfTranslationOutputFindings) => Feedback
}

// Retry guidance for a rejected answer. The first applicable rule wins; order is priority.
const RETRY_FEEDBACK_RULES: readonly FeedbackRule[] = [
  { applies: (_, f) => f.contextLeak, feedback: () => ({ reason: 'context-leakage' }) },
  { applies: (_, f) => f.commentary, feedback: () => ({ reason: 'commentary-output' }) },
  {
    applies: (a, f) =>
      a.finished &&
      (!!a.text || a.protectedPhrases) &&
      a.text.length <= MAX_ANSWER_LENGTH &&
      f.missing.length > 0,
    feedback: (f) => ({ reason: 'missing-numeric-literals', missingNumericLiterals: f.missing })
  },
  {
    applies: (_, f) => f.missingNumericUnits.length > 0,
    feedback: (f) => ({
      reason: 'changed-numeric-unit',
      requiredNumericUnits: f.missingNumericUnits
    })
  },
  { applies: (_, f) => f.changedNumericSign, feedback: () => ({ reason: 'changed-numeric-sign' }) },
  {
    applies: (_, f) => f.extraNumbers,
    feedback: () => ({ reason: 'unexpected-numeric-literals' })
  },
  {
    applies: (_, f) => f.missingCitationIdentities.length > 0,
    feedback: (f) => ({
      reason: 'missing-citation-identities',
      missingCitationIdentities: f.missingCitationIdentities
    })
  },
  {
    applies: (_, f) => f.missingMathIdentifiers.length > 0,
    feedback: (f) => ({
      reason: 'missing-math-identifiers',
      missingMathIdentifiers: f.missingMathIdentifiers
    })
  },
  { applies: (_, f) => f.missingProperName, feedback: () => ({ reason: 'missing-proper-name' }) },
  {
    applies: (_, f) => f.reorderedInlineMath,
    feedback: () => ({ reason: 'reordered-inline-math' })
  },
  { applies: (_, f) => f.mathMarkup, feedback: () => ({ reason: 'math-markup' }) },
  { applies: (_, f) => f.changedLabel, feedback: () => ({ reason: 'changed-label-meaning' }) },
  { applies: (_, f) => f.untranslated, feedback: () => ({ reason: 'untranslated-output' }) }
]

export function pdfTranslationRetryFeedback(
  answer: PdfTranslationAnswer,
  findings: PdfTranslationOutputFindings
): Feedback {
  const rule = RETRY_FEEDBACK_RULES.find((r) => r.applies(answer, findings))
  return rule ? rule.feedback(findings) : { reason: 'incomplete-output' }
}

// User-facing failure message for a rejected answer. The first applicable rule wins.
const FAILURE_MESSAGE_RULES: readonly {
  readonly applies: (
    answer: PdfTranslationAnswer,
    findings: PdfTranslationOutputFindings
  ) => boolean
  readonly message: string
}[] = [
  {
    applies: (a) => a.protectedPhrases && !a.text,
    message: 'The model did not preserve the required numeric phrases.'
  },
  {
    applies: (_, f) => f.replacementCharacters,
    message: 'The translation introduced invalid replacement characters.'
  },
  {
    applies: (_, f) => f.missing.length > 0,
    message: 'The translation omitted required numeric values.'
  },
  {
    applies: (_, f) => f.missingNumericUnits.length > 0,
    message: 'The translation changed or omitted a numeric unit.'
  },
  { applies: (_, f) => f.changedNumericSign, message: 'The translation changed a numeric sign.' },
  {
    applies: (_, f) => f.extraNumbers,
    message: 'The translation added numeric values from another passage.'
  },
  {
    applies: (_, f) => f.missingCitationIdentities.length > 0,
    message: 'The translation omitted a citation identity or table footnote marker.'
  },
  {
    applies: (_, f) => f.missingMathIdentifiers.length > 0,
    message: 'The translation changed a mathematical identifier.'
  },
  {
    applies: (_, f) => f.missingProperName,
    message: 'The translation changed a standalone proper name.'
  },
  {
    applies: (_, f) => f.reorderedInlineMath,
    message: 'The translation reordered inline mathematical symbols.'
  },
  {
    applies: (_, f) => f.changedLabel,
    message: 'The model changed the meaning of a scientific label.'
  },
  {
    applies: (_, f) => f.untranslated,
    message: 'The model returned the original prose instead of a translation.'
  }
]

export function pdfTranslationFailureMessage(
  answer: PdfTranslationAnswer,
  findings: PdfTranslationOutputFindings
): string {
  return (
    FAILURE_MESSAGE_RULES.find((r) => r.applies(answer, findings))?.message ??
    'The model did not finish the translation.'
  )
}
