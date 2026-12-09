import { type Rect } from './evidence.js'
import {
  type NativeAppendixOverview,
  type NativeOutlineRestart
} from '../references/appendix-overview-boundary.js'
import { type NativeReferenceEvidence } from '../references/native-evidence.js'
import { type NativeSectionFontEvidence } from './wrapped-section-prose.js'

// Heuristic source grouping, promoted from the verified paragraph-flow spike.
// English boundary rules are candidates, not semantic or translation-quality certification.
export type PdfLayoutTextItem = {
  str: string
  width: number
  height: number
  dir: string
  transform: number[]
  hasEOL?: boolean
  fontName?: string
  fontFamily?: string
  fontAscent?: number
  fontDescent?: number
  fontVertical?: boolean
}

export type PdfLayoutPage = {
  nativeAppendixOverview?: NativeAppendixOverview
  nativeOutlineRestart?: NativeOutlineRestart
  nativeOnlineAppendixRestart?: NativeOutlineRestart
  nativeContentsReference?: NativeOutlineRestart
  nativeCommandAdvances?: Record<string, number>
  nativeTableNoteEvidence?: NativeReferenceEvidence
  nativeReferenceEvidence?: NativeReferenceEvidence
  nativeDisplayMathEvidence?: NativeReferenceEvidence
  nativeDerivativeRuleEvidence?: NativeReferenceEvidence
  nativeNumberedPacketEvidence?: NativeReferenceEvidence
  nativeCompactAlgorithmEvidence?: NativeReferenceEvidence
  nativeFolioFontEvidence?: NativeSectionFontEvidence
  nativeSectionFontEvidence?: NativeSectionFontEvidence
  page: number
  width: number
  height: number
  rotation: number
  items: PdfLayoutTextItem[]
}

export type Item = PdfLayoutTextItem &
  Rect & {
    index: number
    nativeLine: number
    key: string
    page: number
    font: number
    baseline: number
    originalBaseline: number
    dropCapNext?: number
    dropCapMarginReturn?: true
    unsupported: boolean
  }

export type Line = Rect & { font: number; baseline: number; text: string; items: Item[] }

export type Block = Rect & {
  sourceOnly?: true
  font: number
  lines: Line[]
  source: string
  items: Item[]
  risks: string[]
  readingBaseline?: number
}

export type LayoutBlock = {
  dehyphenateKeywordTail?: true
  nativeProse?: true
  sourceOnly?: true
  preserve?: 'formula' | 'code' | 'literal' | 'reference'
  tableCell?: true
  id: string
  page: number
  source: string
  items: string[]
  originalStrings: string[]
  rect: Rect & { font: number }
  lines: (Rect & { text: string; items: string[] })[]
  risks: string[]
}

export type LayoutPage = {
  page: number
  width: number
  height: number
  sourceItems: number
  blocks: LayoutBlock[]
}

export type LayoutUnit = {
  figure?: true
  id: string
  kind: 'prose-candidate' | 'heading-candidate' | 'other'
  referenceBoundary?: true
  source: string
  sourceOnly?: true
  preserve?: 'formula' | 'code' | 'literal' | 'reference'
  items: string[]
  originalStrings: string[]
  fragments: { id: string; page: number; rect: Rect & { font: number } }[]
  risks: string[]
}

export type PdfTranslationLayout = {
  bodyFont: number
  pages: LayoutPage[]
  units: LayoutUnit[]
  joins: { from: string; to: string; kind: 'page' | 'column'; left: string; right: string }[]
}
