import { parseReferences } from './package-note-references'

self.onmessage = ({ data }: MessageEvent<Parameters<typeof parseReferences>>) => {
  try {
    self.postMessage(parseReferences(...data))
  } catch {
    self.postMessage(null)
  }
}
