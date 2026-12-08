import type { LiteratureRendererApi } from '../renderer-host'

const PROJECT_ITEM_BATCH_SIZE = 200

export async function linkImportedProjectItems(
  literature: Pick<LiteratureRendererApi['literature'], 'transact'>,
  projectId: string,
  itemIds: readonly string[]
): Promise<void> {
  for (let offset = 0; offset < itemIds.length; offset += PROJECT_ITEM_BATCH_SIZE) {
    await literature.transact({
      kind: 'set-project-items',
      projectId,
      itemIds: itemIds.slice(offset, offset + PROJECT_ITEM_BATCH_SIZE),
      included: true,
      source: 'library'
    })
  }
}
