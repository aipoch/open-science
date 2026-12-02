// The first prepared batch records the origin it could use while a live grant exists.
const backgroundResultContinuationOriginMigration = {
  id: '0061_background_result_continuation_origin',
  statements: [
    'ALTER TABLE "BackgroundResultDelivery" ADD COLUMN "continuationOriginKey" TEXT',
    'ALTER TABLE "BackgroundResultDelivery" ADD COLUMN "continuationBatchSize" INTEGER'
  ],
  verifiers: [
    {
      kind: 'column-exists',
      version: 1,
      table: 'BackgroundResultDelivery',
      column: 'continuationOriginKey'
    },
    {
      kind: 'column-exists',
      version: 1,
      table: 'BackgroundResultDelivery',
      column: 'continuationBatchSize'
    }
  ]
} as const

export { backgroundResultContinuationOriginMigration }
