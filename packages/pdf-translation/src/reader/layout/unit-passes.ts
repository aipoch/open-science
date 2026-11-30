import type { UnitPass } from './pipeline.js'
import { joinNativeStackedMeasurementHeader } from './passes/tables.js'
import {
  joinNativeCenteredGroupActionTitle,
  joinNativeCenteredNamedNumberTitle,
  joinNativeCenteredPrepositionTitle,
  joinNativeCenteredSoftwareTitleTail,
  joinNativeCenteredSourceTitle,
  joinNativeCenteredTitleTail,
  joinNativeCopularCoverTitle,
  joinNativeCoverClausePastAuthorFolio,
  joinNativeDatedCoverTitle,
  joinNativeDatedParameterTitle,
  joinNativeDatedTitleTail,
  joinNativeFormulaTitleTail,
  joinNativeGreekSymbolTitle,
  joinNativeJournalTitleTail,
  joinNativeMassRangeAbstract,
  joinNativeNumberedBylineTitle,
  joinNativeNumberedTitleFootnote,
  joinNativeOfTitleRepeatedInAbstract,
  joinNativePossessiveTitleTail,
  joinNativePreprintCatalogTitle,
  joinNativeQuotedCommentTitle,
  joinNativeShortPreprintTitle,
  joinNativeSoftwareTitleTail,
  joinNativeStarredTitleFootnote,
  joinNativeStarredTitleTail,
  joinNativeStyledTitleTail,
  joinNativeThreeLineTitle,
  joinNativeTitleAbovePairedBylines,
  joinNativeTitleRepeatedInAbstract,
  joinNativeWordAcrossPreprintImprint
} from './passes/titles.js'
import {
  joinNativeCenteredPostalAddress,
  joinNativeColumnNamePastFootnote,
  joinNativeColumnProseAcrossFootnote,
  joinNativeFootnoteConclusion,
  joinNativeFrontColumnAcrossFootnote,
  joinNativeFrontHyphenPastContact,
  retainNativeCitationFooters,
  splitNativeAcknowledgmentFootnote,
  splitNativeFootnoteUrl,
  splitNativePairedAuthorNotes
} from './passes/footnotes.js'
import {
  joinNativeAuthorCitationBodyRows,
  joinNativeCitationAcrossKeywordFooter,
  joinNativeCitationBelowOpeningFigure,
  joinNativeComparisonCitation,
  joinNativeExampleFigureReference,
  joinNativeFigureReferenceAcrossFolio,
  joinNativeRepeatedAccentedCitation,
  joinNativeWrappedBracketedCitationWord,
  joinNativeWrappedCitationDate,
  joinNativeWrappedCitationTail,
  joinNativeWrappedCitationWord,
  retainNativeBracketedReferenceSeam,
  retainNativeCenteredNumberedReferences,
  retainNativeFacingReferenceColumn,
  retainNativeHeadedDoiRows,
  retainNativeInlineNumberedReferences,
  retainNativePublicationTails,
  retainNativeQuotedReferenceColumn,
  retainNativeSplitBracketedReferences,
  retainNativeTerminalBookTitleTail,
  retainNativeTerminalCitationRows
} from './passes/references.js'
import {
  joinCenteredTableCaptionPhrase,
  joinNativeBodyBelowFigureCaption,
  joinNativeCaptionClosedDescription,
  joinNativeCaptionIntensity,
  joinNativeCaptionPanelRange,
  joinNativeCenteredNumericTableCaption,
  joinNativeCenteredTableCaptionParagraphs,
  joinNativeContrastBelowColumnCaption,
  joinNativeHyphenatedMicrometres,
  joinNativePanelComparisonAcrossPages,
  joinNativeParameterCaption,
  joinNativeProseAfterOpeningCaption,
  joinNativeSmallCapsTableCaption,
  joinNativeTableCaptionParallelQuantity,
  joinNativeWordBelowOpeningColumnCaption,
  restoreNativeDeferredPanelCaption
} from './passes/captions.js'
import {
  joinHyphenatedWordAcrossOpeningFigure,
  joinNativeAssumptionAcrossColumns,
  joinNativeCauseAcrossRunningFolio,
  joinNativeColumnProseAcrossFolio,
  joinNativeComparisonAcrossFacingHeader,
  joinNativeCompoundBelowNextPageTable,
  joinNativeConclusionAcrossColumnFigure,
  joinNativeConclusionBelowFigure,
  joinNativeConclusionPages,
  joinNativeDatedPageContinuation,
  joinNativeDeterminerAcrossColumns,
  joinNativeDisplayIntroductionPages,
  joinNativeDisplayLeadAcrossFolio,
  joinNativeFrontColumnDevelopment,
  joinNativeFrontColumnQuestion,
  joinNativeFrontColumnTail,
  joinNativeHyphenBelowColumnFigure,
  joinNativeHyphenatedColumnParagraphs,
  joinNativeJustifiedProseAcrossPages,
  joinNativeMeasurementAcrossOpeningFigure,
  joinNativeNounBelowNextPageTable,
  joinNativePageWordAcrossFolio,
  joinNativeParityAcrossFolio,
  joinNativePlotBandWrap,
  joinNativeProceedingsPageWord,
  joinNativeProseBelowFacingFolio,
  joinNativeProseBelowFigure,
  joinNativeShortCompoundAcrossColumns,
  joinNativeWordAcrossFacingHeader,
  joinNativeWordBelowFloatingTable,
  joinNativeWordBetweenFolios,
  retainNativeMediaVariantLabel
} from './passes/pages.js'
import {
  joinNativeCitedIntroductionBeforeDisplay,
  joinNativeDisplayNounTail,
  joinNativeDisplayPreposition,
  joinNativeEquationComparison,
  joinNativeEquationWordWrap,
  joinNativeFirstDisplayIntroduction,
  joinNativeFormulaExampleIntroduction,
  joinNativeInductionTail,
  joinNativeLemmaMinorTail,
  joinNativePostDisplaySubject,
  joinNativePostFormulaWordWrap,
  joinNativePostSummationWrap,
  joinNativeProofPredicateWrap,
  joinNativeProseBeforeIndexedTheorem,
  joinNativeRepeatedNegatedStatement,
  joinNativeSetCardinalityWrap,
  joinNativeTheoremConclusion,
  joinNativeTheoremScopeTail,
  joinNativeWordBeforeDisplay,
  joinNativeWrappedQuantifier,
  retainNativeDisplayedParity,
  retainNativeOptimizationDisplays
} from './passes/display-wraps.js'
import {
  joinNativeAngularComparison,
  joinNativeClosingMeasurement,
  joinNativeNumberedSpeedRange,
  joinNativeNumericalAperture,
  joinNativeWrappedDecibelProse,
  joinNativeWrappedMeasurement,
  retainNativeAstrometricTableData,
  retainNativeContourMinimum,
  retainNativeOpenIntervalTail,
  retainNativeScriptedAxisTail,
  retainNativeSharedDecimal,
  splitNativeThresholdLabels
} from './passes/measurements.js'
import {
  joinNativeBodyAcrossOpeningFloats,
  joinNativeClauseBelowOpeningFigure,
  joinNativeDisplayLeadBelowOpeningFigure,
  joinNativeSentenceBelowOpeningFigure
} from './opening-figure.js'
import {
  joinNativeFlushHeadingWords,
  joinNativeOutlineAcrossOpeningFigure,
  joinNativeSectionAcrossOpeningFigure,
  joinNativeSectionPreview,
  joinNativeWrappedColumnHeadings
} from './passes/headings.js'
import {
  joinNativeAcknowledgementInstitution,
  joinNativeAcknowledgementWord,
  joinNativeAcknowledgmentBelowFigure,
  joinNativeFundingAcknowledgement,
  joinNativeFundingAgencyColumns,
  joinNativeFundingAwardColumns,
  joinNativeSoftwareAcknowledgement
} from './passes/acknowledgements.js'
import {
  joinNativeBulletTails,
  joinNativeFusedBulletTail,
  joinNativeLetteredCaseHeadings,
  joinNativeLetteredListWrap,
  joinNativeNumberedHangingWord,
  joinNativeNumberedListWordTail,
  joinNativeParenthesizedListWordTails,
  joinNativeShortNumberedListTails
} from './passes/lists.js'
import {
  joinNativeBodyBoundaryWords,
  joinNativeHyphenatedBodyWords,
  joinNativeInlineResultWordWrap,
  joinNativeKeywordWordTail,
  joinNativeParagraphTails,
  joinNativeRepeatedYearAtWrap,
  joinNativeShortHyphenatedBodyTail,
  joinNativeSplitPronunciation,
  joinNativeWrappedAttribution,
  joinNativeWrappedDualClause,
  joinNativeWrappedKeywordCategory,
  joinNativeWrappedProseLeadWord,
  retainNativePronunciationSamples
} from './passes/prose.js'
import {
  joinNativeIndexedKeywordTail,
  joinNativeIndexedValues,
  joinNativeRootExponentProse,
  joinNativeWrappedInlineExpression,
  joinNativeWrappedParityCondition,
  joinNativeWrappedRelationOperands,
  joinNativeWrappedVariablePredicate,
  retainNativeEncodedComparisonTails,
  retainNativeExtremumArgumentTails,
  retainNativeRecursiveDifferenceProse,
  retainNativeRepeatedAggregation,
  retainNativeSplitPageBound,
  retainNativeStackedBinomialAtoms
} from './passes/math-tails.js'
import {
  joinNativeBoundLead,
  joinNativeFractionPrefix,
  joinNativeFractionVariableDefinition,
  joinNativeInlineDefinitionRows,
  joinNativeInlineEvaluationRow,
  joinNativeInlineFractionConditions,
  joinNativeInlineSetDefinition,
  joinNativeNestedVariableDefinition,
  joinNativeNumberedDisplayDefinition,
  joinNativeOpposedDefinitionPrefix,
  joinNativePostFractionDefinition,
  joinNativeWrappedEdgeDefinition,
  joinNativeWrappedSetTail,
  retainNativeFractionIndices,
  retainNativeSetBuilderDisplay
} from './passes/definitions.js'
import { joinCenteredFigureCaptions } from '../captions/centered-figure-captions.js'
import {
  joinCaptionMeasurementRanges,
  joinInlineCaptionMeasurements
} from '../captions/measurement-continuations.js'

// Ordered unit-pass stages of groupPdfTranslationPages. Array order is behavior: every pass
// observes the joins, splits and flags of all passes before it, across stages too.

export const TITLE_PASSES: readonly UnitPass[] = [
  {
    name: 'joinNativeStackedMeasurementHeader',
    run: (units, context) => joinNativeStackedMeasurementHeader(units, context.rawPages)
  },
  {
    name: 'joinNativeSoftwareTitleTail',
    run: (units, context) => joinNativeSoftwareTitleTail(units, context.rawPages, context.bodyFont)
  },
  {
    name: 'joinNativeCenteredSoftwareTitleTail',
    run: (units, context) => joinNativeCenteredSoftwareTitleTail(units, context.rawPages)
  },
  {
    name: 'joinNativeCenteredTitleTail',
    run: (units, context) => joinNativeCenteredTitleTail(units, context.rawPages)
  },
  {
    name: 'joinNativeDatedTitleTail',
    run: (units, context) => joinNativeDatedTitleTail(units, context.rawPages)
  },
  {
    name: 'joinNativeTitleAbovePairedBylines',
    run: (units, context) => joinNativeTitleAbovePairedBylines(units, context.rawPages)
  },
  {
    name: 'joinNativeDatedCoverTitle',
    run: (units, context) => joinNativeDatedCoverTitle(units, context.rawPages)
  },
  {
    name: 'joinNativeDatedParameterTitle',
    run: (units, context) => joinNativeDatedParameterTitle(units, context.rawPages)
  },
  {
    name: 'joinNativeNumberedBylineTitle',
    run: (units, context) => joinNativeNumberedBylineTitle(units, context.rawPages)
  },
  {
    name: 'joinNativeOfTitleRepeatedInAbstract',
    run: (units, context) => joinNativeOfTitleRepeatedInAbstract(units, context.rawPages)
  },
  {
    name: 'joinNativeShortPreprintTitle',
    run: (units, context) => joinNativeShortPreprintTitle(units, context.rawPages)
  },
  {
    name: 'joinNativeJournalTitleTail',
    run: (units, context) => joinNativeJournalTitleTail(units, context.rawPages)
  },
  {
    name: 'joinNativeQuotedCommentTitle',
    run: (units, context) => joinNativeQuotedCommentTitle(units, context.rawPages)
  },
  {
    name: 'joinNativeFormulaTitleTail',
    run: (units, context) => joinNativeFormulaTitleTail(units, context.rawPages)
  },
  {
    name: 'joinNativeGreekSymbolTitle',
    run: (units, context) => joinNativeGreekSymbolTitle(units, context.rawPages)
  }
]

export const BODY_FLOW_PASSES: readonly UnitPass[] = [
  {
    name: 'joinNativeCopularCoverTitle',
    run: (units, context) => joinNativeCopularCoverTitle(units, context.rawPages)
  },
  {
    name: 'joinNativeTitleRepeatedInAbstract',
    run: (units, context) => joinNativeTitleRepeatedInAbstract(units, context.rawPages)
  },
  {
    name: 'joinNativeThreeLineTitle',
    run: (units, context) => joinNativeThreeLineTitle(units, context.rawPages)
  },
  {
    name: 'joinNativeStyledTitleTail',
    run: (units, context) => joinNativeStyledTitleTail(units, context.rawPages)
  },
  {
    name: 'joinNativeStarredTitleTail',
    run: (units, context) => joinNativeStarredTitleTail(units, context.rawPages)
  },
  {
    name: 'joinNativeCenteredPrepositionTitle',
    run: (units, context) => joinNativeCenteredPrepositionTitle(units, context.rawPages)
  },
  {
    name: 'joinNativeCenteredSourceTitle',
    run: (units, context) => joinNativeCenteredSourceTitle(units, context.rawPages)
  },
  {
    name: 'joinNativeCenteredNamedNumberTitle',
    run: (units, context) => joinNativeCenteredNamedNumberTitle(units, context.rawPages)
  },
  {
    name: 'joinNativeCenteredGroupActionTitle',
    run: (units, context) => joinNativeCenteredGroupActionTitle(units, context.rawPages)
  },
  {
    name: 'joinNativePossessiveTitleTail',
    run: (units, context) => joinNativePossessiveTitleTail(units, context.rawPages)
  },
  {
    name: 'joinNativePreprintCatalogTitle',
    run: (units, context) => joinNativePreprintCatalogTitle(units, context.rawPages)
  },
  {
    name: 'joinNativeMassRangeAbstract',
    run: (units, context) => joinNativeMassRangeAbstract(units, context.rawPages)
  },
  {
    name: 'retainNativeCitationFooters',
    run: (units, context) => retainNativeCitationFooters(units, context.rawPages)
  },
  {
    name: 'retainNativeHeadedDoiRows',
    run: (units, context) => retainNativeHeadedDoiRows(units, context.rawPages)
  },
  {
    name: 'retainNativePublicationTails',
    run: (units, context) => retainNativePublicationTails(units, context.rawPages)
  },
  {
    name: 'retainNativeCenteredNumberedReferences',
    run: (units, context) =>
      retainNativeCenteredNumberedReferences(units, context.rawPages, context.pageCount)
  },
  {
    name: 'retainNativeQuotedReferenceColumn',
    run: (units, context) => retainNativeQuotedReferenceColumn(units, context.rawPages)
  },
  {
    name: 'retainNativeFacingReferenceColumn',
    run: (units, context) => retainNativeFacingReferenceColumn(units, context.rawPages)
  },
  {
    name: 'retainNativeInlineNumberedReferences',
    run: (units, context) => retainNativeInlineNumberedReferences(units, context.rawPages)
  },
  {
    name: 'retainNativeTerminalCitationRows',
    run: (units, context) => retainNativeTerminalCitationRows(units, context.rawPages)
  },
  {
    name: 'restoreNativeDeferredPanelCaption',
    run: (units, context) => restoreNativeDeferredPanelCaption(units, context.rawPages)
  },
  {
    name: 'joinNativeConclusionPages',
    run: (units, context) =>
      joinNativeConclusionPages(units, context.rawPages, context.bodyFont, context.lexicon)
  },
  {
    name: 'joinNativeConclusionBelowFigure',
    run: (units, context) => joinNativeConclusionBelowFigure(units, context.rawPages)
  },
  {
    name: 'joinNativeConclusionAcrossColumnFigure',
    run: (units, context) =>
      joinNativeConclusionAcrossColumnFigure(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeDisplayIntroductionPages',
    run: (units, context) =>
      joinNativeDisplayIntroductionPages(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeFirstDisplayIntroduction',
    run: (units, context) => joinNativeFirstDisplayIntroduction(units, context.rawPages)
  },
  {
    name: 'joinNativeDisplayLeadAcrossFolio',
    run: (units, context) => joinNativeDisplayLeadAcrossFolio(units, context.rawPages)
  },
  {
    name: 'joinNativePageWordAcrossFolio',
    run: (units, context) => joinNativePageWordAcrossFolio(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeWordAcrossPreprintImprint',
    run: (units, context) => joinNativeWordAcrossPreprintImprint(units, context.rawPages)
  },
  {
    name: 'joinNativeDatedPageContinuation',
    run: (units, context) => joinNativeDatedPageContinuation(units, context.rawPages)
  },
  {
    name: 'joinNativeJustifiedProseAcrossPages',
    run: (units, context) =>
      joinNativeJustifiedProseAcrossPages(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeProseBelowFacingFolio',
    run: (units, context) => joinNativeProseBelowFacingFolio(units, context.rawPages)
  },
  {
    name: 'joinNativeColumnProseAcrossFolio',
    run: (units, context) => joinNativeColumnProseAcrossFolio(units, context.rawPages)
  },
  {
    name: 'joinNativeCauseAcrossRunningFolio',
    run: (units, context) => joinNativeCauseAcrossRunningFolio(units, context.rawPages)
  },
  {
    name: 'joinNativeCoverClausePastAuthorFolio',
    run: (units, context) => joinNativeCoverClausePastAuthorFolio(units, context.rawPages)
  },
  {
    name: 'joinNativeParityAcrossFolio',
    run: (units, context) => joinNativeParityAcrossFolio(units, context.rawPages)
  },
  {
    name: 'joinNativeCitationAcrossKeywordFooter',
    run: (units, context) => joinNativeCitationAcrossKeywordFooter(units, context.rawPages)
  },
  {
    name: 'retainNativeAstrometricTableData',
    run: (units, context) => retainNativeAstrometricTableData(units, context.rawPages)
  },
  {
    name: 'retainNativeMediaVariantLabel',
    run: (units, context) => retainNativeMediaVariantLabel(units, context.rawPages)
  },
  {
    name: 'joinNativeProseAfterOpeningCaption',
    run: (units, context) =>
      joinNativeProseAfterOpeningCaption(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeClauseBelowOpeningFigure',
    run: (units, context) => joinNativeClauseBelowOpeningFigure(units, context.rawPages)
  },
  {
    name: 'joinNativeBodyAcrossOpeningFloats',
    run: (units, context) =>
      joinNativeBodyAcrossOpeningFloats(units, context.pages, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeCitationBelowOpeningFigure',
    run: (units, context) => joinNativeCitationBelowOpeningFigure(units, context.rawPages)
  },
  {
    name: 'joinNativeFigureReferenceAcrossFolio',
    run: (units, context) => joinNativeFigureReferenceAcrossFolio(units, context.rawPages)
  },
  {
    name: 'joinNativeSectionAcrossOpeningFigure',
    run: (units, context) => joinNativeSectionAcrossOpeningFigure(units, context.rawPages)
  },
  {
    name: 'joinNativeOutlineAcrossOpeningFigure',
    run: (units, context) => joinNativeOutlineAcrossOpeningFigure(units, context.rawPages)
  },
  {
    name: 'joinNativeMeasurementAcrossOpeningFigure',
    run: (units, context) => joinNativeMeasurementAcrossOpeningFigure(units, context.rawPages)
  },
  {
    name: 'joinNativeDisplayLeadBelowOpeningFigure',
    run: (units, context) => joinNativeDisplayLeadBelowOpeningFigure(units, context.rawPages)
  },
  {
    name: 'joinHyphenatedWordAcrossOpeningFigure',
    run: (units, context) =>
      joinHyphenatedWordAcrossOpeningFigure(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeWordBelowOpeningColumnCaption',
    run: (units, context) =>
      joinNativeWordBelowOpeningColumnCaption(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativePanelComparisonAcrossPages',
    run: (units, context) => joinNativePanelComparisonAcrossPages(units, context.rawPages)
  },
  {
    name: 'joinNativeWordBetweenFolios',
    run: (units, context) => joinNativeWordBetweenFolios(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeProceedingsPageWord',
    run: (units, context) => joinNativeProceedingsPageWord(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeWordAcrossFacingHeader',
    run: (units, context) =>
      joinNativeWordAcrossFacingHeader(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeComparisonAcrossFacingHeader',
    run: (units, context) => joinNativeComparisonAcrossFacingHeader(units, context.rawPages)
  },
  {
    name: 'joinNativeFundingAwardColumns',
    run: (units, context) => joinNativeFundingAwardColumns(units, context.rawPages)
  },
  {
    name: 'joinNativeFundingAgencyColumns',
    run: (units, context) => joinNativeFundingAgencyColumns(units, context.rawPages)
  },
  {
    name: 'joinNativeAssumptionAcrossColumns',
    run: (units, context) => joinNativeAssumptionAcrossColumns(units, context.rawPages)
  },
  {
    name: 'joinNativePlotBandWrap',
    run: (units, context) => joinNativePlotBandWrap(units, context.rawPages)
  },
  {
    name: 'joinNativeFundingAcknowledgement',
    run: (units, context) => joinNativeFundingAcknowledgement(units, context.rawPages)
  },
  {
    name: 'joinNativeAcknowledgementInstitution',
    run: (units, context) => joinNativeAcknowledgementInstitution(units, context.rawPages)
  },
  {
    name: 'joinNativeSoftwareAcknowledgement',
    run: (units, context) =>
      joinNativeSoftwareAcknowledgement(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeAcknowledgementWord',
    run: (units, context) => joinNativeAcknowledgementWord(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeLetteredCaseHeadings',
    run: (units, context) => joinNativeLetteredCaseHeadings(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeBulletTails',
    run: (units, context) => joinNativeBulletTails(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeHyphenatedBodyWords',
    run: (units, context) =>
      joinNativeHyphenatedBodyWords(
        units,
        context.pages,
        context.rawPages,
        context.lexicon,
        context.bodyFont
      )
  },
  {
    name: 'joinNativeShortHyphenatedBodyTail',
    run: (units, context) =>
      joinNativeShortHyphenatedBodyTail(
        units,
        context.pages,
        context.rawPages,
        context.lexicon,
        context.bodyFont
      )
  },
  {
    name: 'joinNativeWordBeforeDisplay',
    run: (units, context) => joinNativeWordBeforeDisplay(units, context.rawPages)
  },
  {
    name: 'joinNativeDisplayPreposition',
    run: (units, context) => joinNativeDisplayPreposition(units, context.rawPages)
  },
  {
    name: 'joinNativeDisplayNounTail',
    run: (units, context) =>
      joinNativeDisplayNounTail(units, context.rawPages, context.lexicon, context.bodyFont)
  },
  {
    name: 'joinNativeCitedIntroductionBeforeDisplay',
    run: (units, context) => joinNativeCitedIntroductionBeforeDisplay(units, context.rawPages)
  },
  {
    name: 'joinNativeWrappedAttribution',
    run: (units, context) => joinNativeWrappedAttribution(units, context.rawPages)
  },
  {
    name: 'joinNativeProseBeforeIndexedTheorem',
    run: (units, context) => joinNativeProseBeforeIndexedTheorem(units, context.rawPages)
  },
  {
    name: 'joinNativeExampleFigureReference',
    run: (units, context) => joinNativeExampleFigureReference(units, context.rawPages)
  },
  {
    name: 'joinNativeWrappedProseLeadWord',
    run: (units, context) =>
      joinNativeWrappedProseLeadWord(
        units,
        context.pages,
        context.rawPages,
        context.lexicon,
        context.bodyFont
      )
  },
  {
    name: 'joinNativeInductionTail',
    run: (units, context) => joinNativeInductionTail(units, context.rawPages)
  },
  {
    name: 'joinNativeTheoremScopeTail',
    run: (units, context) => joinNativeTheoremScopeTail(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeLemmaMinorTail',
    run: (units, context) => joinNativeLemmaMinorTail(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeWrappedQuantifier',
    run: (units, context) => joinNativeWrappedQuantifier(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeFusedBulletTail',
    run: (units, context) =>
      joinNativeFusedBulletTail(
        units,
        context.pages,
        context.rawPages,
        context.lexicon,
        context.bodyFont
      )
  },
  {
    name: 'joinNativeLetteredListWrap',
    run: (units, context) => joinNativeLetteredListWrap(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeShortNumberedListTails',
    run: (units, context) => joinNativeShortNumberedListTails(units, context.rawPages)
  },
  {
    name: 'joinNativeNumberedListWordTail',
    run: (units, context) =>
      joinNativeNumberedListWordTail(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeParenthesizedListWordTails',
    run: (units, context) =>
      joinNativeParenthesizedListWordTails(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeNumberedHangingWord',
    run: (units, context) => joinNativeNumberedHangingWord(units, context.rawPages, context.lexicon)
  },
  {
    name: 'retainNativeExtremumArgumentTails',
    run: (units, context) => retainNativeExtremumArgumentTails(units, context.rawPages)
  },
  {
    name: 'retainNativeDisplayedParity',
    run: (units, context) => retainNativeDisplayedParity(units, context.rawPages)
  },
  {
    name: 'retainNativeOpenIntervalTail',
    run: (units, context) => retainNativeOpenIntervalTail(units, context.rawPages)
  },
  {
    name: 'retainNativeEncodedComparisonTails',
    run: (units, context) => retainNativeEncodedComparisonTails(units, context.rawPages)
  },
  {
    name: 'retainNativeRecursiveDifferenceProse',
    run: (units, context) => retainNativeRecursiveDifferenceProse(units, context.rawPages)
  }
]

export const FRONT_MATTER_PASSES: readonly UnitPass[] = [
  {
    name: 'joinNativeParagraphTails',
    run: (units, context) =>
      joinNativeParagraphTails(
        units,
        context.pages,
        context.rawPages,
        context.lexicon,
        context.bodyFont
      )
  },
  {
    name: 'joinNativeIndexedValues',
    run: (units, context) => joinNativeIndexedValues(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeWrappedEdgeDefinition',
    run: (units, context) => joinNativeWrappedEdgeDefinition(units, context.rawPages)
  },
  {
    name: 'retainNativeSplitPageBound',
    run: (units, context) => retainNativeSplitPageBound(units, context.rawPages)
  },
  {
    name: 'joinNativeFrontColumnTail',
    run: (units, context) =>
      joinNativeFrontColumnTail(units, context.pages[0], context.rawPages[0], context.lexicon)
  },
  {
    name: 'joinNativeFrontColumnQuestion',
    run: (units, context) =>
      joinNativeFrontColumnQuestion(units, context.pages[0], context.rawPages[0])
  },
  {
    name: 'joinNativeFrontColumnDevelopment',
    run: (units, context) => joinNativeFrontColumnDevelopment(units, context.rawPages)
  },
  {
    name: 'joinNativeFrontColumnAcrossFootnote',
    run: (units, context) => joinNativeFrontColumnAcrossFootnote(units, context.rawPages)
  },
  {
    name: 'joinNativeFrontHyphenPastContact',
    run: (units, context) =>
      joinNativeFrontHyphenPastContact(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeWrappedInlineExpression',
    run: (units, context) =>
      joinNativeWrappedInlineExpression(units, context.pages, context.rawPages, context.lexicon)
  }
]

export const BODY_JOIN_PASSES: readonly UnitPass[] = [
  {
    name: 'joinNativeRootExponentProse',
    run: (units, context) => joinNativeRootExponentProse(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeWrappedDualClause',
    run: (units, context) => joinNativeWrappedDualClause(units, context.rawPages)
  },
  {
    name: 'joinNativeSplitPronunciation',
    run: (units, context) => joinNativeSplitPronunciation(units, context.rawPages)
  },
  {
    name: 'joinNativeColumnProseAcrossFootnote',
    run: (units, context) => joinNativeColumnProseAcrossFootnote(units, context.rawPages)
  },
  {
    name: 'joinNativeAngularComparison',
    run: (units, context) => joinNativeAngularComparison(units, context.pages, context.rawPages)
  },
  {
    name: 'retainNativePronunciationSamples',
    run: (units, context) => retainNativePronunciationSamples(units, context.rawPages)
  },
  {
    name: 'splitNativeThresholdLabels',
    run: (units, context) => splitNativeThresholdLabels(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeFootnoteConclusion',
    run: (units, context) => joinNativeFootnoteConclusion(units, context.rawPages)
  },
  {
    name: 'joinNativeStarredTitleFootnote',
    run: (units, context) => joinNativeStarredTitleFootnote(units, context.rawPages)
  },
  {
    name: 'joinNativeNumberedTitleFootnote',
    run: (units, context) => joinNativeNumberedTitleFootnote(units, context.rawPages)
  },
  {
    name: 'retainNativeScriptedAxisTail',
    run: (units, context) => retainNativeScriptedAxisTail(units, context.rawPages)
  },
  {
    name: 'retainNativeContourMinimum',
    run: (units, context) => retainNativeContourMinimum(units, context.rawPages)
  },
  {
    name: 'joinNativeWrappedMeasurement',
    run: (units, context) => joinNativeWrappedMeasurement(units, context.rawPages)
  },
  {
    name: 'joinNativeClosingMeasurement',
    run: (units, context) => joinNativeClosingMeasurement(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeNumberedSpeedRange',
    run: (units, context) => joinNativeNumberedSpeedRange(units, context.rawPages)
  },
  {
    name: 'joinNativePostDisplaySubject',
    run: (units, context) => joinNativePostDisplaySubject(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeWrappedVariablePredicate',
    run: (units, context) =>
      joinNativeWrappedVariablePredicate(units, context.pages, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeWrappedKeywordCategory',
    run: (units, context) =>
      joinNativeWrappedKeywordCategory(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeKeywordWordTail',
    run: (units, context) => joinNativeKeywordWordTail(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeIndexedKeywordTail',
    run: (units, context) => joinNativeIndexedKeywordTail(units, context.rawPages)
  },
  {
    name: 'joinNativeWrappedParityCondition',
    run: (units, context) =>
      joinNativeWrappedParityCondition(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeWrappedRelationOperands',
    run: (units, context) => joinNativeWrappedRelationOperands(units, context.rawPages)
  },
  {
    name: 'joinNativeComparisonCitation',
    run: (units, context) => joinNativeComparisonCitation(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeRepeatedYearAtWrap',
    run: (units, context) => joinNativeRepeatedYearAtWrap(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeAuthorCitationBodyRows',
    run: (units, context) =>
      joinNativeAuthorCitationBodyRows(units, context.pages, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeRepeatedAccentedCitation',
    run: (units, context) =>
      joinNativeRepeatedAccentedCitation(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeWrappedCitationWord',
    run: (units, context) =>
      joinNativeWrappedCitationWord(units, context.pages, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeWrappedBracketedCitationWord',
    run: (units, context) =>
      joinNativeWrappedBracketedCitationWord(
        units,
        context.pages,
        context.rawPages,
        context.lexicon
      )
  },
  {
    name: 'joinNativeWrappedCitationDate',
    run: (units, context) => joinNativeWrappedCitationDate(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeWrappedCitationTail',
    run: (units, context) => joinNativeWrappedCitationTail(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeInlineDefinitionRows',
    run: (units, context) => joinNativeInlineDefinitionRows(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeNumberedDisplayDefinition',
    run: (units, context) =>
      joinNativeNumberedDisplayDefinition(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativePostFractionDefinition',
    run: (units, context) =>
      joinNativePostFractionDefinition(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeInlineEvaluationRow',
    run: (units, context) => joinNativeInlineEvaluationRow(units, context.pages, context.rawPages)
  },
  {
    name: 'retainNativeSetBuilderDisplay',
    run: (units, context) => retainNativeSetBuilderDisplay(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeInlineSetDefinition',
    run: (units, context) => joinNativeInlineSetDefinition(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeWrappedSetTail',
    run: (units, context) => joinNativeWrappedSetTail(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeInlineFractionConditions',
    run: (units, context) =>
      joinNativeInlineFractionConditions(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeBoundLead',
    run: (units, context) => joinNativeBoundLead(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeOpposedDefinitionPrefix',
    run: (units, context) =>
      joinNativeOpposedDefinitionPrefix(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeNestedVariableDefinition',
    run: (units, context) =>
      joinNativeNestedVariableDefinition(units, context.pages, context.rawPages)
  },
  {
    name: 'retainNativeSharedDecimal',
    run: (units, context) => retainNativeSharedDecimal(units, context.rawPages)
  },
  {
    name: 'joinNativeNumericalAperture',
    run: (units, context) => joinNativeNumericalAperture(units, context.rawPages)
  },
  {
    name: 'joinNativeBodyBoundaryWords',
    run: (units, context) =>
      joinNativeBodyBoundaryWords(
        units,
        context.pages,
        context.rawPages,
        context.lexicon,
        context.bodyFont
      )
  },
  {
    name: 'joinNativeWrappedDecibelProse',
    run: (units, context) => joinNativeWrappedDecibelProse(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativePostFormulaWordWrap',
    run: (units, context) => joinNativePostFormulaWordWrap(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeProofPredicateWrap',
    run: (units, context) => joinNativeProofPredicateWrap(units, context.rawPages)
  },
  {
    name: 'joinNativeInlineResultWordWrap',
    run: (units, context) =>
      joinNativeInlineResultWordWrap(units, context.rawPages, context.lexicon, context.bodyFont)
  },
  {
    name: 'joinNativePostSummationWrap',
    run: (units, context) => joinNativePostSummationWrap(units, context.rawPages)
  },
  {
    name: 'joinNativeSetCardinalityWrap',
    run: (units, context) => joinNativeSetCardinalityWrap(units, context.rawPages)
  },
  {
    name: 'retainNativeStackedBinomialAtoms',
    run: (units, context) => retainNativeStackedBinomialAtoms(units, context.rawPages)
  },
  {
    name: 'retainNativeRepeatedAggregation',
    run: (units, context) => retainNativeRepeatedAggregation(units, context.rawPages)
  },
  {
    name: 'joinNativeFormulaExampleIntroduction',
    run: (units, context) => joinNativeFormulaExampleIntroduction(units, context.rawPages)
  },
  {
    name: 'joinNativeTheoremConclusion',
    run: (units, context) => joinNativeTheoremConclusion(units, context.rawPages)
  },
  {
    name: 'joinNativeRepeatedNegatedStatement',
    run: (units, context) => joinNativeRepeatedNegatedStatement(units, context.rawPages)
  },
  {
    name: 'joinNativeEquationWordWrap',
    run: (units, context) =>
      joinNativeEquationWordWrap(units, context.rawPages, context.lexicon, context.bodyFont)
  },
  {
    name: 'joinNativeEquationComparison',
    run: (units, context) => joinNativeEquationComparison(units, context.rawPages)
  },
  {
    name: 'joinNativeSectionPreview',
    run: (units, context) => joinNativeSectionPreview(units, context.rawPages)
  },
  {
    name: 'joinNativeFlushHeadingWords',
    run: (units, context) => joinNativeFlushHeadingWords(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeWrappedColumnHeadings',
    run: (units, context) => joinNativeWrappedColumnHeadings(units, context.rawPages)
  },
  {
    name: 'joinNativeWordBelowFloatingTable',
    run: (units, context) =>
      joinNativeWordBelowFloatingTable(units, context.pages, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeCompoundBelowNextPageTable',
    run: (units, context) =>
      joinNativeCompoundBelowNextPageTable(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeNounBelowNextPageTable',
    run: (units, context) => joinNativeNounBelowNextPageTable(units, context.rawPages)
  },
  {
    name: 'joinNativeBodyBelowFigureCaption',
    run: (units, context) =>
      joinNativeBodyBelowFigureCaption(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeHyphenBelowColumnFigure',
    run: (units, context) =>
      joinNativeHyphenBelowColumnFigure(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeAcknowledgmentBelowFigure',
    run: (units, context) =>
      joinNativeAcknowledgmentBelowFigure(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeShortCompoundAcrossColumns',
    run: (units, context) =>
      joinNativeShortCompoundAcrossColumns(units, context.pages, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeColumnNamePastFootnote',
    run: (units, context) =>
      joinNativeColumnNamePastFootnote(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeHyphenatedColumnParagraphs',
    run: (units, context) =>
      joinNativeHyphenatedColumnParagraphs(units, context.pages, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeDeterminerAcrossColumns',
    run: (units, context) =>
      joinNativeDeterminerAcrossColumns(units, context.rawPages, context.bodyFont)
  },
  {
    name: 'joinNativeProseBelowFigure',
    run: (units, context) => joinNativeProseBelowFigure(units, context.rawPages, context.lexicon)
  },
  {
    name: 'joinNativeSentenceBelowOpeningFigure',
    run: (units, context) => joinNativeSentenceBelowOpeningFigure(units, context.rawPages)
  },
  {
    name: 'joinNativeContrastBelowColumnCaption',
    run: (units, context) => joinNativeContrastBelowColumnCaption(units, context.rawPages)
  },
  {
    name: 'joinNativeTableCaptionParallelQuantity',
    run: (units, context) => joinNativeTableCaptionParallelQuantity(units, context.rawPages)
  },
  {
    name: 'joinNativeCenteredNumericTableCaption',
    run: (units, context) => joinNativeCenteredNumericTableCaption(units, context.rawPages)
  },
  {
    name: 'joinNativeCenteredTableCaptionParagraphs',
    run: (units, context) =>
      joinNativeCenteredTableCaptionParagraphs(
        units,
        context.pages,
        context.rawPages,
        context.lexicon
      )
  },
  {
    name: 'joinCenteredTableCaptionPhrase',
    run: (units, context) => joinCenteredTableCaptionPhrase(units, context.rawPages)
  },
  {
    name: 'joinNativeSmallCapsTableCaption',
    run: (units, context) => joinNativeSmallCapsTableCaption(units, context.rawPages)
  },
  {
    name: 'joinCenteredFigureCaptions',
    run: (units, context) => joinCenteredFigureCaptions(units, context.rawPages)
  },
  {
    name: 'joinNativeCaptionPanelRange',
    run: (units, context) => joinNativeCaptionPanelRange(units, context.rawPages)
  },
  {
    name: 'joinInlineCaptionMeasurements',
    run: (units, context) => joinInlineCaptionMeasurements(units, context.rawPages)
  },
  {
    name: 'joinNativeHyphenatedMicrometres',
    run: (units, context) => joinNativeHyphenatedMicrometres(units, context.rawPages)
  },
  {
    name: 'joinCaptionMeasurementRanges',
    run: (units, context) => joinCaptionMeasurementRanges(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeCaptionClosedDescription',
    run: (units, context) =>
      joinNativeCaptionClosedDescription(units, context.pages, context.rawPages)
  }
]

export const REFERENCE_ORDER_PASSES: readonly UnitPass[] = [
  {
    name: 'retainNativeSplitBracketedReferences',
    run: (units, context) =>
      retainNativeSplitBracketedReferences(units, context.rawPages, context.pageCount)
  },
  {
    name: 'retainNativeBracketedReferenceSeam',
    run: (units, context) =>
      retainNativeBracketedReferenceSeam(units, context.rawPages, context.pageCount)
  },
  {
    name: 'retainNativeTerminalBookTitleTail',
    run: (units, context) =>
      retainNativeTerminalBookTitleTail(units, context.rawPages, context.pageCount)
  },
  {
    name: 'splitNativePairedAuthorNotes',
    run: (units, context) => splitNativePairedAuthorNotes(units, context.pages, context.rawPages)
  },
  {
    name: 'splitNativeFootnoteUrl',
    run: (units, context) => splitNativeFootnoteUrl(units, context.pages, context.rawPages)
  },
  {
    name: 'splitNativeAcknowledgmentFootnote',
    run: (units, context) =>
      splitNativeAcknowledgmentFootnote(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeCenteredPostalAddress',
    run: (units, context) => joinNativeCenteredPostalAddress(units, context.rawPages)
  },
  {
    name: 'retainNativeOptimizationDisplays',
    run: (units, context) => retainNativeOptimizationDisplays(units, context.rawPages)
  },
  {
    name: 'joinNativeFractionPrefix',
    run: (units, context) => joinNativeFractionPrefix(units, context.pages, context.rawPages)
  },
  {
    name: 'retainNativeFractionIndices',
    run: (units, context) => retainNativeFractionIndices(units, context.rawPages)
  },
  {
    name: 'joinNativeFractionVariableDefinition',
    run: (units, context) =>
      joinNativeFractionVariableDefinition(units, context.pages, context.rawPages)
  },
  {
    name: 'joinNativeParameterCaption',
    run: (units, context) => joinNativeParameterCaption(units, context.rawPages)
  },
  {
    name: 'joinNativeCaptionIntensity',
    run: (units, context) => joinNativeCaptionIntensity(units, context.rawPages)
  }
]
