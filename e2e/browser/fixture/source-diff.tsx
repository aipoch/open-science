import '@/assets/main.css'
import { createRoot } from 'react-dom/client'
import { useState } from 'react'
import { initI18n } from '@/i18n'
import { DiffViewer } from '@/components/diff-viewer'
import { WorkspaceToolDiffBlock } from '@/pages/workspace/WorkspaceToolDiffBlock'
import { TextAnnotationSurface } from '@/pages/workspace/annotations/TextAnnotationSurface'
import type { TextAnnotation } from '../../../src/shared/annotations'

initI18n('en')
const long = new URLSearchParams(location.search).has('long')
const patch = [
  '--- a/metrics.ts',
  '+++ b/metrics.ts',
  '@@ -10,2 +10,2 @@',
  '-/* obsolete',
  '+const count = values.length',
  ' export const size = count',
  '@@ -30,1 +30,1 @@',
  '-const precision = 1',
  '+const precision = 2',
  '\\ No newline at end of file',
  ''
].join('\n')
const added = long
  ? Array.from({ length: 10000 }, (_, i) => 'const sample' + i + ' = ' + i).join('\n') +
    '\n' +
    'x'.repeat(300) +
    ' end\n'
  : 'const rate = 20\r\n\r\nexport const unit = "ms"\r\n'
export function Fixture(): React.JSX.Element {
  const [annotation, setAnnotation] = useState<TextAnnotation>()
  return (
    <main className="max-h-screen overflow-y-auto mx-auto max-w-3xl space-y-5 bg-background p-6 text-foreground">
      {!long && <DiffViewer name="metrics.ts" patch={patch} />}
      <section>
        <h2 className="mb-2 text-sm">sampling.ts</h2>
        <TextAnnotationSurface
          source={{
            kind: 'session-item',
            sessionId: 'session',
            itemId: 'edit',
            itemType: 'tool-activity',
            sectionId: 'diff:0'
          }}
          activeAnnotations={annotation ? [annotation] : []}
          onAdd={(value) => {
            setAnnotation(value)
            return undefined
          }}
        >
          <WorkspaceToolDiffBlock
            section={{
              kind: 'diff',
              label: 'sampling.ts',
              path: 'sampling.ts',
              language: 'typescript',
              oldText: 'const rate = 10',
              newText: added,
              addedLines: long ? 10001 : 3,
              removedLines: 1
            }}
          />
        </TextAnnotationSurface>
        {annotation && (
          <output>
            {JSON.stringify({ quote: annotation.quote, position: annotation.anchor?.position })}
          </output>
        )}
      </section>
      {long && <div style={{ height: 1500 }} />}
    </main>
  )
}
createRoot(document.getElementById('root')!).render(<Fixture />)
