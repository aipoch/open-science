import { z } from 'zod'
import { APP } from './app-config'

export const INTRODUCTION_TEMPLATE_MARKETPLACE_URL = `${APP.cdnBaseUrl}/template-marketplace/v1/`

export type IntroductionTemplate = {
  id: string
  version: string
  title: string
  description: string
  bytes: number
}

export const templateRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({
    action: z.enum(['cover', 'preview']),
    template: z.string().min(1).max(64),
    version: z.string().min(1).max(32)
  }),
  z.strictObject({ action: z.literal('cancel'), id: z.uuid() }),
  z.strictObject({
    action: z.literal('generate'),
    operationId: z.string().min(1).max(256),
    id: z.uuid(),
    template: z.string().min(1).max(64),
    version: z.string().max(32),
    source: z.string().max(131072),
    instruction: z.string().max(4096),
    resources: z
      .array(
        z.strictObject({
          name: z.string().max(512),
          destination: z.string().max(2048),
          image: z.boolean()
        })
      )
      .max(200)
  })
])
export type TemplateRequest = z.infer<typeof templateRequest>
export type TemplateResult =
  | { kind: 'catalog'; templates: IntroductionTemplate[] }
  | { kind: 'cover'; dataUrl: string }
  | { kind: 'preview'; html: string }
  | { kind: 'generated'; html: string }
  | { kind: 'error'; reason: 'catalog' | 'timeout' | 'model' | 'invalid' | 'cancelled' }
export type TemplateCommand = (request: TemplateRequest) => Promise<TemplateResult>
