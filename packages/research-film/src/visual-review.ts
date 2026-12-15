import { z } from 'zod'

const scene = z.string().min(1).max(100)
const message = z.string().trim().min(1).max(500)
export const filmVisualIssueSchema = z
  .object({
    scene,
    line: z.number().int().nonnegative().max(2).optional(),
    app: z.literal(true).optional(),
    textLayout: z.boolean().optional(),
    renderFailure: z.literal(true).optional(),
    cardOverflow: z.literal(true).optional(),
    opaqueOutline: z.literal(true).optional(),
    script: z
      .string()
      .regex(/^anims\/[\w-]+\.js$/)
      .max(120)
      .optional(),
    message
  })
  .strict()
export type FilmVisualIssue = z.infer<typeof filmVisualIssueSchema>
export const sceneStudySchema = z
  .array(
    z.object({
      exhibit: z.string().max(100),
      description: z.string().max(1200),
      hasPanel: z.boolean().optional(),
      actions: z
        .array(
          z.object({
            id: z.string().max(100),
            label: z.string().max(180),
            surface: z.enum(['scene', 'panel']).optional(),
            effect: z.enum(['geometry', 'view']).optional(),
            visualChange: z.number().min(0).max(1).optional(),
            before: z.string().max(500),
            after: z.string().max(500)
          })
        )
        .max(32)
    })
  )
  .max(128)
export type SceneStudy = z.infer<typeof sceneStudySchema>
const framePosition = z.object({ scene, time: z.number().finite().nonnegative().max(3600) })
export const filmVisualCheckSchema = z
  .object({
    sceneStudy: sceneStudySchema.optional(),
    sceneTitle: z.string().min(1).max(4096).optional(),
    issues: z.array(filmVisualIssueSchema).max(64),
    frames: z.array(framePosition).min(1).max(12)
  })
  .strict()
export const filmVisualResultSchema = z
  .object({
    sceneColor: z
      .string()
      .regex(/^#[0-9a-f]{6}$/i)
      .optional(),
    sceneStudy: sceneStudySchema.optional(),
    sceneTitle: z.string().min(1).max(4096).optional(),
    issues: z.array(filmVisualIssueSchema).max(128),
    frames: z
      .array(
        framePosition.extend({
          jpeg: z
            .string()
            .min(1)
            .max(512 * 1024)
        })
      )
      .max(12)
  })
  .strict()
export type FilmVisualResult = z.infer<typeof filmVisualResultSchema>
