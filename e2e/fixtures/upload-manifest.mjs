/**
 * @param {unknown} content
 * @returns {{ name: string, notebookPath?: string, imageNumber?: number }[]}
 */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- JavaScript agent fixture.
export function readUploadManifest(content) {
  const text = Array.isArray(content)
    ? content
        .filter((part) => part?.type === 'text')
        .map((part) => part.text)
        .join('\n')
    : content
  if (typeof text !== 'string') return []

  // Scripted adapters consume file references without depending on the prompt heading.
  for (const line of text.split('\n').reverse()) {
    if (!line.trimStart().startsWith('[')) continue
    try {
      const entries = JSON.parse(line)
      if (
        Array.isArray(entries) &&
        entries.length > 0 &&
        entries.every(
          (entry) =>
            typeof entry?.name === 'string' &&
            (entry.notebookPath === undefined || typeof entry.notebookPath === 'string')
        )
      )
        return entries
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
  }
  return []
}
