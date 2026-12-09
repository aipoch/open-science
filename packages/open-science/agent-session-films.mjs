import { mkdir } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join } from 'node:path'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { defaultAgentDeliveryDirectory } from './agent-delivery-directory.mjs'
import { deliverLocalFile } from './local-file-delivery.mjs'

const id = z.string().min(1).max(512)
const scope = z.strictObject({
  sessionId: id,
  projectId: id.optional(),
  branchId: id.optional(),
  mode: z
    .enum(['research-explanation', 'operation-replay', 'scene-video'])
    .default('research-explanation')
})
const output = scope
  .extend({
    filmId: id,
    format: z.enum(['html', 'mp4']),
    resolution: z.enum(['720p', '1080p', '4k']).optional(),
    outputPath: z
      .string()
      .min(1)
      .refine((p) => isAbsolute(p) && !p.includes('\0'))
      .optional()
  })
  .refine(
    (a) =>
      (!a.outputPath || extname(a.outputPath).toLowerCase() === '.' + a.format) &&
      (!a.resolution || a.format === 'mp4'),
    'The output extension must match the format. Resolution applies only to MP4.'
  )

export const sessionFilmCapabilities = [
  {
    name: 'generate_session_film',
    description:
      'Start generating a Film from one Session branch. Keep the returned branch and mode for status and cancellation.',
    inputSchema: scope,
    handler: async (args, { getClient, signal }) =>
      (await getClient()).generateSessionFilm(args, { signal })
  },
  {
    name: 'get_session_film',
    description: 'Read Film progress and the published filmId for one Session branch and mode.',
    inputSchema: scope,
    handler: async (args, { getClient, signal }) =>
      (await getClient()).getSessionFilm(args, { signal })
  },
  {
    name: 'cancel_session_film',
    description:
      'Cancel the generation observed by get_session_film. Pass its scope and progress.startedAt.',
    inputSchema: scope.extend({ expectedStartedAt: z.number().nonnegative().finite() }),
    handler: async (args, { getClient, signal }) =>
      (await getClient()).cancelSessionFilm(args, { signal })
  },
  {
    name: 'export_session_film',
    description:
      'Deliver the selected published Film to a new local HTML or MP4 file. Uses the profile delivery directory unless outputPath is supplied.',
    inputSchema: output,
    async handler({ outputPath, ...args }, { getClient, signal, configRoot }) {
      const client = await getClient()
      const directory = defaultAgentDeliveryDirectory(client.configRoot ?? configRoot)
      const path =
        outputPath ??
        join(
          directory,
          'film-' + createHash('sha256').update(args.filmId).digest('hex'),
          'film.' + args.format
        )
      if (!outputPath) await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      return {
        filmId: args.filmId,
        ...(await deliverLocalFile(() => client.exportSessionFilm(args, { signal }), path, {
          signal,
          verifyResponseDigest: true
        }))
      }
    }
  }
].map((entry) => ({
  ...entry,
  group: 'delivery',
  exposure: { cli: true, mcp: true },
  serviceCapability: 'session-films',
  annotations: {
    readOnlyHint: entry.name === 'get_session_film',
    destructiveHint: entry.name === 'cancel_session_film',
    idempotentHint: entry.name === 'get_session_film',
    openWorldHint: false
  }
}))
