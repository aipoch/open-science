import { useMemo } from 'react'
import { useCodeHighlighter } from './streamdown/use-code-highlighter'
import { SourceDiffReader, type SourceDiffViewerProps } from './source-editor/SourceDiffViewer'

// Connects the lazy Shiki highlighter to SourceDiffReader without pulling unified-patch
// parsing (diff/parsePatch) into tool or version-diff consumers.
export function SourceDiffViewer(props: SourceDiffViewerProps): React.JSX.Element {
  const { comparison, language } = props
  const value = useMemo(() => comparison.rows.map((row) => row.text).join('\n'), [comparison])
  const enabled = !!language && language !== 'text' && value.length <= 128 * 1024
  const plugin = useCodeHighlighter(enabled)
  return <SourceDiffReader {...props} value={value} plugin={enabled ? plugin : undefined} />
}
