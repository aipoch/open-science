import type { SourceEditor } from './SourceEditor'

type Editor = typeof SourceEditor
export let loaded: Editor | undefined

// Chromium remembers failed module fetches by URL. Give an explicit retry a distinct
// Vite entry while keeping the editor and its dependencies out of the startup bundle.
const retryEntry = import.meta.glob<Editor>('./SourceEditor.tsx', {
  query: '?retry',
  import: 'SourceEditor'
})

export async function preloadSourceEditor(retry = false): Promise<Editor> {
  loaded ??= retry
    ? await retryEntry['./SourceEditor.tsx']!()
    : (await import('./SourceEditor')).SourceEditor
  return loaded
}
