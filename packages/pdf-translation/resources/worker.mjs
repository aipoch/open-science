import { workerData, parentPort } from 'node:worker_threads'
import { generateReflow } from './reflow.mjs'
import { generate } from './writer/generate.mjs'
import {
  timings,
  retainedUnitObjects,
  check,
  retainedUnits,
  omittedLinks,
  diagnostics
} from './writer/shared.mjs'
import { translateFormLabels } from './form-labels.mjs'
import { replaceChangedPages } from './writer/emit.mjs'

try {
  if (workerData.layout === 'reflow') {
    const result = await generateReflow(workerData)
    parentPort.postMessage(result, [result.data.buffer])
  } else {
    const selectedPages = workerData.incremental
      ? new Set(workerData.incremental.pageNumbers)
      : undefined
    const units = selectedPages
      ? workerData.units.filter((unit) =>
          unit.fragments.some((fragment) => selectedPages.has(fragment.pageNumber))
        )
      : workerData.units
    const generationStarted = performance.now()
    const generated = await generate({ ...workerData, units, selectedPages })
    timings.generationMs = performance.now() - generationStarted
    const labelsStarted = performance.now()
    const formFailures = new Map()
    let data =
      workerData.preserveUnsupported && !workerData.skipFormLabels
        ? await translateFormLabels(
            generated,
            units,
            workerData.pages,
            (input) => generate({ ...input, preserveUnmatched: workerData.preserveUnmatched }),
            (unit, localUnit) => {
              formFailures.set(unit, formFailures.get(unit) ?? retainedUnitObjects.get(localUnit))
            }
          )
        : generated
    timings.formLabelsMs = performance.now() - labelsStarted
    if (workerData.incremental) {
      const mergeStarted = performance.now()
      data = await replaceChangedPages(
        workerData.incremental.data,
        data,
        workerData.incremental.pageNumbers,
        workerData.pages.length
      )
      timings.mergeMs = performance.now() - mergeStarted
    }
    check(data.length <= 64 * 1024 ** 2)
    // A successful Form rewrite supersedes the earlier top-level fallback. Only
    // clear it after saving, and keep it if any corresponding local unit fell back.
    for (const [unit, failure] of formFailures) {
      const index = workerData.units.indexOf(unit)
      if (!failure) retainedUnits.delete(index)
      else if (retainedUnits.has(index)) Object.assign(retainedUnits.get(index), failure)
    }
    parentPort.postMessage(
      {
        data,
        layoutFailures: [...retainedUnits.values()],
        omittedLinks,
        diagnostics: diagnostics()
      },
      [data.buffer]
    )
  }
} catch (error) {
  parentPort.postMessage({
    failure: error.failure ?? { code: 'worker-failed' },
    diagnostics: diagnostics()
  })
}
