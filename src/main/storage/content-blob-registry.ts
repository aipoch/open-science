import { Prisma } from '@prisma/client'
import { isPublishedPdfContent, registerPublishedPdfContent } from '../pdf-documents/identity'

type ContentBlobRegistration = {
  id: string
  storageKey: string
  checksum: string
  sizeBytes: bigint
  contentType?: string | null
  state?: 'staging' | 'available'
  createdAt?: Date
  verifiedAt?: Date
}

type ContentBlobIdentity = Pick<
  ContentBlobRegistration,
  'id' | 'storageKey' | 'checksum' | 'sizeBytes'
>

const contentBlobIdForVersion = (
  ownerKind: 'upload-version' | 'artifact-version' | 'literature-attachment-version',
  versionId: string
): string => `${ownerKind}:${versionId}`

const assertMatchingContent = (
  existing: {
    id: string
    storageKey: string
    checksum: string
    sizeBytes: bigint
    contentType: string | null
  },
  input: ContentBlobRegistration
): void => {
  if (
    existing.id !== input.id ||
    existing.storageKey !== input.storageKey ||
    existing.checksum !== input.checksum ||
    existing.sizeBytes !== input.sizeBytes ||
    existing.contentType !== (input.contentType ?? null)
  ) {
    throw new Error(`Content blob identity conflicts with immutable bytes: ${input.storageKey}`)
  }
}

const findMatchingContentBlob = async (
  transaction: Prisma.TransactionClient,
  input: ContentBlobRegistration
): Promise<{ state: string; verifiedAt: Date | null; pdfDocumentId: string | null } | null> => {
  const existing = await transaction.contentBlob.findFirst({
    where: { OR: [{ id: input.id }, { storageKey: input.storageKey }] }
  })
  if (existing) {
    assertMatchingContent(existing, input)
    if (existing.state === 'quarantined') {
      throw new Error(`Quarantined content blob cannot acquire a new owner: ${existing.id}`)
    }
  }
  return existing
}

const createContentBlob = async (
  transaction: Prisma.TransactionClient,
  input: ContentBlobRegistration
): Promise<void> => {
  await transaction.contentBlob.create({
    select: { id: true },
    data: {
      id: input.id,
      storageKey: input.storageKey,
      checksum: input.checksum,
      sizeBytes: input.sizeBytes,
      contentType: input.contentType,
      state: input.state ?? 'staging',
      createdAt: input.createdAt,
      verifiedAt: input.verifiedAt
    }
  })
}

const registerContentBlob = async (
  transaction: Prisma.TransactionClient,
  input: ContentBlobRegistration
): Promise<void> => {
  const existing = await findMatchingContentBlob(transaction, input)
  if (!existing) await createContentBlob(transaction, input)
  const registered = existing ?? input
  if (registered.state === 'available' && registered.verifiedAt)
    await registerPublishedPdfContent(transaction, input)
}

// Verified bytes can be published directly when registration and promotion share a
// transaction. An existing blob may already have a PDF identity from another source.
const publishVerifiedContentBlob = async (
  transaction: Prisma.TransactionClient,
  input: Omit<ContentBlobRegistration, 'state' | 'verifiedAt'>
): Promise<{ hasPdfDocument: boolean }> => {
  const verifiedAt = new Date()
  let hasPdfDocument = isPublishedPdfContent(input)
  // New versions normally own a fresh ID and storage key. Let SQLite check
  // both unique constraints before reading an existing registration.
  try {
    await createContentBlob(transaction, { ...input, state: 'available', verifiedAt })
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002')
      throw error
    const existing = await findMatchingContentBlob(transaction, input)
    if (!existing) throw error
    hasPdfDocument ||= !!existing.pdfDocumentId
    await transaction.contentBlob.update({
      where: { id: input.id },
      data: { state: 'available', verifiedAt },
      select: { id: true }
    })
  }
  await registerPublishedPdfContent(transaction, input)
  return { hasPdfDocument }
}

const markContentBlobAvailable = async (
  transaction: Prisma.TransactionClient,
  input: ContentBlobIdentity,
  verifiedAt = new Date()
): Promise<void> => {
  const existing = await transaction.contentBlob.findUnique({ where: { id: input.id } })
  if (!existing) throw new Error(`Content blob authority is missing: ${input.id}`)
  assertMatchingContent(existing, { ...input, contentType: existing.contentType })
  if (existing.state === 'quarantined') {
    throw new Error(`Quarantined content blob cannot be published: ${input.id}`)
  }
  await transaction.contentBlob.update({
    where: { id: input.id },
    data: { state: 'available', verifiedAt }
  })
  await registerPublishedPdfContent(transaction, existing)
}

const deleteStagingContentBlob = async (
  transaction: Prisma.TransactionClient,
  id: string
): Promise<void> => {
  await transaction.contentBlob.deleteMany({ where: { id, state: 'staging' } })
}

export {
  contentBlobIdForVersion,
  deleteStagingContentBlob,
  markContentBlobAvailable,
  publishVerifiedContentBlob,
  registerContentBlob
}
export type { ContentBlobIdentity, ContentBlobRegistration }
