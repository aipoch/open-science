import { basename, dirname, join } from 'node:path'
import { PROMPT_CACHE_PLACEMENTS } from '@aipoch/providers'
import { z } from 'zod'

export const HARNESS_ACP_ARG = '--internal-agent-acp'
// scripts/build-backend.mjs emits this harness-only entry beside the bundled backend's index.cjs.
export const HARNESS_ENTRY_FILE = 'internal-agent.cjs'

// The bundled backend launches the built-in Agent from its own small entry instead of loading the
// whole backend module graph. An unbundled entry still dispatches the Agent as a runtime helper.
export const harnessEntryPath = (backendEntryPath: string): string =>
  basename(backendEntryPath) === 'index.cjs'
    ? join(dirname(backendEntryPath), HARNESS_ENTRY_FILE)
    : backendEntryPath
export const HARNESS_AUTH_METHOD = 'open-science-agent'
export const isHarnessSessionId = (id: string): boolean => /^[a-f0-9-]{36}$/.test(id)
export const HARNESS_INSTRUCTIONS = 'open-science-agent/instructions'
export const HARNESS_TOOL_LESS = 'open-science-agent/tool-less'
export const HARNESS_OWNER = 'open-science-agent/owner'
export const HARNESS_CHECKPOINT_LOCK_META = 'open-science-agent/checkpoint-lock-operation'
export const HARNESS_CHECKPOINT_LOCK_METHOD = '_open-science-agent/checkpoint-lock'
export const HARNESS_CONTEXT_BUDGET = 'open-science-agent/context-budget'
export const HARNESS_EPHEMERAL_SESSION = 'open-science-agent/ephemeral-session'
export const HARNESS_USER_TEXT_RANGE = 'open-science-agent/user-text-range'
export const HARNESS_TRACE_READINESS_METHOD = '_open-science-agent/trace-readiness'
export const HARNESS_TRACE_ENABLED = 'open-science-agent/trace-enabled'
export const HARNESS_STEERING_TURN = 'open-science-agent/steering-turn'
export const HARNESS_STEERING_RECEIPT = 'open-science-agent/steering-receipt'
export const HARNESS_STEERING_UNCONFIRMED = 'deliveryUnconfirmed'
export const ACP_STEERING_METHOD = '_session/steering'
export const STEERING_IDLE_BEHAVIOR = 'promptRequired' as const
export const HARNESS_OTLP_TRACES_ENDPOINT = 'OPEN_SCIENCE_AGENT_OTLP_TRACES_ENDPOINT'
export const HARNESS_OTLP_TRACES_API_KEY = 'OPEN_SCIENCE_AGENT_OTLP_TRACES_API_KEY'
export const HARNESS_OTLP_TRACES_HEADERS_FILE = 'OPEN_SCIENCE_AGENT_OTLP_TRACES_HEADERS_FILE'
export const HARNESS_OTLP_TRACES_HEADERS = 'OPEN_SCIENCE_AGENT_OTLP_TRACES_HEADERS'
export const HARNESS_OTLP_DIAGNOSTICS = 'OPEN_SCIENCE_AGENT_OTLP_DIAGNOSTICS'
export const HARNESS_OTLP_CAPTURE_CONTENT = 'OPEN_SCIENCE_AGENT_OTLP_CAPTURE_CONTENT'
export const HARNESS_OTLP_CAPTURE_API_REQUEST = 'OPEN_SCIENCE_AGENT_OTLP_CAPTURE_API_REQUEST'
export const HARNESS_OTLP_CAPTURE_TOOL_ARGUMENTS = 'OPEN_SCIENCE_AGENT_OTLP_CAPTURE_TOOL_ARGUMENTS'
export const HARNESS_OTLP_CAPTURE_TOOL_RESULTS = 'OPEN_SCIENCE_AGENT_OTLP_CAPTURE_TOOL_RESULTS'
export const HARNESS_OTLP_ENV_FILE = 'OPEN_SCIENCE_AGENT_OTLP_ENV_FILE'
export const HARNESS_OTLP_SWITCHES = [
  HARNESS_OTLP_DIAGNOSTICS,
  HARNESS_OTLP_CAPTURE_CONTENT,
  HARNESS_OTLP_CAPTURE_API_REQUEST,
  HARNESS_OTLP_CAPTURE_TOOL_ARGUMENTS,
  HARNESS_OTLP_CAPTURE_TOOL_RESULTS
] as const
export const harnessOwnerSchema = z
  .object({
    projectId: z.string().min(1).max(512),
    sessionId: z.string().min(1).max(512).optional()
  })
  .strict()

export const harnessCheckpointLockOperationSchema = z.uuid()
const checkpointLockIdentity = {
  operationId: harnessCheckpointLockOperationSchema,
  timeoutMs: z.number().int().positive()
}
export const harnessCheckpointLockSchema = z.discriminatedUnion('status', [
  z.strictObject({ ...checkpointLockIdentity, status: z.literal('waiting') }),
  z.strictObject({
    ...checkpointLockIdentity,
    status: z.enum(['acquired', 'timed-out', 'failed']),
    durationMs: z.number().int().nonnegative()
  })
])

// Only the host's revocable loopback credential crosses ACP; never the provider account key.
export const harnessConfigSchema = z
  .object({
    protocol: z.enum(['chat-completions', 'responses', 'messages']).default('chat-completions'),
    endpoint: z
      .string()
      .url()
      .refine((value) => {
        const url = new URL(value)
        return (
          url.protocol === 'http:' &&
          ['127.0.0.1', '[::1]'].includes(url.hostname) &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          ['/v1/chat/completions', '/v1/responses', '/v1/messages'].includes(url.pathname)
        )
      }),
    token: z
      .string()
      .min(1)
      .regex(/^[^\r\n]+$/),
    model: z.string().trim().min(1),
    // Stable across connection generations; opaque reasoning may not cross providers/models.
    modelIdentity: z.string().min(1),
    teamUsage: z.literal(true).optional(),
    inputCapabilities: z
      .object({
        images: z.boolean().optional(),
        files: z.boolean().optional(),
        audio: z.boolean().optional(),
        video: z.boolean().optional()
      })
      .strict()
      .optional(),
    promptCachePlacement: z.enum(PROMPT_CACHE_PLACEMENTS).optional(),
    sessionHeader: z.literal('x-opencode-session').optional(),
    contextWindow: z.number().int().min(4096),
    maxOutputTokens: z.number().int().positive().optional(),
    parameters: z.record(z.string(), z.unknown()).default({}),
    compactionParameters: z.record(z.string(), z.unknown()).optional()
  })
  .strict()
  .refine((value) => !value.promptCachePlacement || value.protocol === 'messages')
  .refine(
    (value) =>
      value.protocol !== 'messages' ||
      (!Object.hasOwn(value.parameters, 'cache_control') &&
        !Object.hasOwn(value.compactionParameters ?? {}, 'cache_control'))
  )
  .refine(
    (value) =>
      new URL(value.endpoint).pathname ===
      `/v1/${value.protocol === 'chat-completions' ? 'chat/completions' : value.protocol}`
  )
export type HarnessConfig = z.infer<typeof harnessConfigSchema>
