import type { SourceEditor } from './SourceEditor'
type Editor = typeof SourceEditor
export let loaded: Editor | undefined
export async function preloadSourceEditor(): Promise<Editor> {
  loaded ??= (await import('./SourceEditor')).SourceEditor
  return loaded
}
