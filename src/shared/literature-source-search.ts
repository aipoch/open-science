import { z } from 'zod'
import { literatureItemInputSchema } from '@aipoch/literature-library/item'
import { defineApplicationCommandContract, validationCodec } from './application-command-contract'

export const LITERATURE_SEARCH_SOURCES = ['pubmed'] as const
export const LITERATURE_SOURCE_QUERY_MAX_LENGTH = 4096
const sourceSchema = z.enum(LITERATURE_SEARCH_SOURCES)

// PubMed ESearch exposes only the first 9,999 matches (last offset 9,998).
export const PUBMED_SEARCH_ACCESSIBLE_LIMIT = 9_999

export const literatureSourceSearchRequestSchema = z
  .object({
    source: sourceSchema,
    query: z.string().trim().min(1).max(LITERATURE_SOURCE_QUERY_MAX_LENGTH),
    offset: z
      .number()
      .int()
      .min(0)
      .max(PUBMED_SEARCH_ACCESSIBLE_LIMIT - 1)
      .optional(),
    limit: z.number().int().min(1).max(50).optional(),
    requestId: z.string().uuid().optional()
  })
  .strict()

export const literatureSourceSearchResultSchema = z
  .object({
    source: sourceSchema,
    query: z.string().min(1),
    total: z.number().int().nonnegative(),
    searchableTotal: z.number().int().min(0).max(PUBMED_SEARCH_ACCESSIBLE_LIMIT),
    offset: z
      .number()
      .int()
      .min(0)
      .max(PUBMED_SEARCH_ACCESSIBLE_LIMIT - 1),
    nextOffset: z
      .number()
      .int()
      .min(0)
      .max(PUBMED_SEARCH_ACCESSIBLE_LIMIT - 1)
      .nullable(),
    items: z.array(literatureItemInputSchema).max(50),
    omittedPmids: z.array(z.string().regex(/^\d+$/u)).max(50),
    unsupportedBookPmids: z.array(z.string().regex(/^\d+$/u)).max(50).optional(),
    unmatchedTerms: z.array(z.string().trim().min(1)).optional()
  })
  .strict()

export type LiteratureSourceSearchRequest = z.infer<typeof literatureSourceSearchRequestSchema>
export type LiteratureSourceSearchResult = z.infer<typeof literatureSourceSearchResultSchema>

export const literatureSourceSearchContract = defineApplicationCommandContract(
  validationCodec(z.tuple([literatureSourceSearchRequestSchema])),
  validationCodec(literatureSourceSearchResultSchema)
)
