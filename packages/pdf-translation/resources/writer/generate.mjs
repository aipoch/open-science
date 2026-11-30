// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type -- Unbundled Node worker JavaScript. */
import { prepareFonts } from './fonts.mjs'
import { openSourceDocument } from './load.mjs'
import { planDocument } from './layout.mjs'
import { paintDocument } from './paint.mjs'

// This worker owns all engine/font memory and has no filesystem input supplied by the renderer.
// Terminating it cancels WASM work as well as JavaScript; only bundled fonts are read from disk.
export async function generate({
  data,
  units,
  pages,
  preserveUnsupported = false,
  preserveUnmatched = false,
  allowLinkOmission = false,
  dropLinks = [],
  formLabels = false,
  selectedPages
}) {
  const request = {
    data,
    units,
    pages,
    preserveUnsupported,
    preserveUnmatched,
    allowLinkOmission,
    dropLinks,
    formLabels,
    selectedPages
  }
  const fontSet = await prepareFonts(request)

  const document = await openSourceDocument(request)
  const { input } = document
  const layout = await planDocument(request, document, fontSet)

  try {
    return await paintDocument({ layout, request, document, fontSet })
  } finally {
    input.close()
  }
}
