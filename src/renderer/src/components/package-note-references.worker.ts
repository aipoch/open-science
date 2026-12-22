import { parseReferences, ReferenceLimit } from './package-note-references'

self.onmessage = ({ data }: MessageEvent<Parameters<typeof parseReferences>>) => {
  try {
    self.postMessage(parseReferences(...data))
  } catch (error) {
    self.postMessage(error instanceof ReferenceLimit ? 'limit' : null)
  }
}
