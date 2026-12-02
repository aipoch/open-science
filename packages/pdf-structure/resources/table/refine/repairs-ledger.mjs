// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */

const CROP_REPAIRS = [
  { tag: 'native-ruled-interval-columns-recovered', when: (ctx) => ctx.nativeIntervalColumns },
  { tag: 'wide-bottom-crop-recovered', when: (ctx) => ctx.wideBottomCrop },
  { tag: 'native-side-table-boundary-recovered', when: (ctx) => ctx.sideTableBoundary },
  { tag: 'separated-terminal-record-crop-recovered', when: (ctx) => ctx.separatedTerminalCrop },
  { tag: 'ruled-terminal-column-recovered', when: (ctx) => ctx.ruledTerminalColumn },
  { tag: 'ruled-bottom-boundary-crop-recovered', when: (ctx) => ctx.ruledBottomBoundaryCrop }
]

export function initializeRepairs(ctx) {
  const { tableCrop, clippedCrop, groupedStubRowRecovered, recordGrid, originalCrop } = ctx
  const issues = new Set(),
    repairs = tableCrop.table.wrappedCountGrid
      ? ['wrapped-count-grid-recovered']
      : tableCrop.table.recoveredGrid
        ? ['closed-numeric-grid-recovered']
        : []
  ctx.repairs = repairs
  ctx.issues = issues
  for (const { tag, when } of CROP_REPAIRS) if (when(ctx)) repairs.push(tag)
  repairs.push(...clippedCrop.repairs)
  if (ctx.rightmostNumericColumn?.repair) repairs.push(ctx.rightmostNumericColumn.repair)
  if (groupedStubRowRecovered) repairs.push('grouped-stub-row-recovered')
  if (recordGrid?.repair) repairs.push(recordGrid.repair)
  if (tableCrop.table.cropRect !== originalCrop) repairs.push('captioned-rule-crop-recovered')
}
