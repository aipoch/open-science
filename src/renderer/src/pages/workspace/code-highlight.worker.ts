import type { HighlightResult } from '@streamdown/code'
import type { BundledLanguage } from 'shiki'

import { code } from '../../components/streamdown/code-highlighter-runtime'

export type CodeHighlightRequest = { id: number; code: string; language: string }
export type CodeHighlightResponse =
  { id: number; result: HighlightResult } | { id: number; error: string }

// Shiki tokenizes synchronously. Running it here keeps Notebook scrolling off that cost; the
// renderer only receives plain token objects to render.
self.onmessage = ({ data }: MessageEvent<CodeHighlightRequest>): void => {
  let settled = false
  const respond = (response: CodeHighlightResponse): void => {
    if (settled) return
    settled = true
    self.postMessage(response)
  }
  try {
    const immediate = code.highlight(
      { code: data.code, language: data.language as BundledLanguage, themes: code.getThemes() },
      (result) => respond({ id: data.id, result })
    )
    if (immediate) respond({ id: data.id, result: immediate })
  } catch (error) {
    respond({ id: data.id, error: error instanceof Error ? error.message : String(error) })
  }
}
