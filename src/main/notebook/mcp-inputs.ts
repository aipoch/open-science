import { z } from 'zod'
import { NOTEBOOK_REPL_DEFAULT_TIMEOUT_MS, type ShellRuntimeBinding } from '../../shared/notebook'
import {
  memoryAgentRememberRequestSchema,
  memoryAgentSearchRequestSchema
} from '../../shared/memory'
import { defaultShellRuntimeBinding, shellRuntimeAgentContract } from './shell-runtime'
import {
  MAX_AGENT_USER_CHOICE_OPTIONS,
  MAX_AGENT_USER_CHOICE_QUESTIONS,
  MAX_ELICITATION_LABEL_CHARS,
  MAX_ELICITATION_MESSAGE_CHARS,
  MIN_AGENT_USER_CHOICE_OPTIONS
} from '../../shared/elicitation'

export const MAX_RUNTIME_RESULTS = 40
export const MAX_ENVIRONMENT_RESULTS = 30

const requiredEnvVars = z.array(z.string()).max(16).optional()
const executeToolSchema = {
  requiredEnvVars,
  code: z.string(),
  background: z
    .boolean()
    .optional()
    .describe('Return after durable admission; keep this Python/R Run active in the Session.'),
  cellId: z.string().min(1).optional(),
  language: z.enum(['python', 'r']).optional().describe('Defaults to Python.'),
  kernelSkillIds: z
    .array(z.string().min(1).max(128))
    .optional()
    .describe(
      'Skill IDs for called functions; repeat per dependent cell; call directly, never import.'
    ),
  artifactVersionInputs: z.array(z.string().min(1).max(256)).max(64).optional()
  // No `environment`: the env is the session's bound runtime (notebook_bind_runtime), not a per-call
  // argument. To run in a different env, bind/switch to it first.
}

const replExecuteToolSchema = {
  requiredEnvVars,
  code: z.string(),
  background: z
    .boolean()
    .optional()
    .describe(
      'Return after durable admission; keep this JavaScript REPL Run active in the Session.'
    ),
  timeoutMs: z.number().int().positive().default(NOTEBOOK_REPL_DEFAULT_TIMEOUT_MS)
}

const backgroundRunToolSchema = {
  action: z.enum(['query', 'cancel']),
  runId: z.string().min(1).optional(),
  submissionIdentity: z.string().min(1).optional()
}

const requestNetworkAccessToolSchema = {
  recordId: z
    .string()
    .min(1)
    .max(256)
    .describe('Trusted network block record ID returned by the sandbox.'),
  reason: z.string().trim().min(1).max(1_000)
}

const managePackagesToolSchema = {
  language: z.enum(['python', 'r']),
  packages: z.array(z.string().min(1)).min(1),
  usePip: z.boolean().optional(),
  installer: z.enum(['biocmanager', 'github']).optional(),
  channels: z.array(z.string().min(1)).optional(),
  // No `environment`: packages install into the session's bound runtime (notebook_bind_runtime).
  operation: z.enum(['install', 'uninstall']).optional()
}

const inspectPackagesToolSchema = {
  language: z.enum(['python', 'r']),
  packages: z.array(z.string().min(1)).min(1)
  // No `environment`: packages are inspected in the session's bound runtime.
}

const manageEnvironmentsToolSchema = {
  action: z.enum(['create', 'list', 'remove']),
  language: z.enum(['python', 'r']).optional(),
  name: z.string().optional(),
  packages: z.array(z.string().min(1)).optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().max(MAX_ENVIRONMENT_RESULTS).optional()
}

const listRuntimesToolSchema = {
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().max(MAX_RUNTIME_RESULTS).optional()
}

const bindRuntimeToolSchema = {
  language: z.enum(['python', 'r']),
  runtimeId: z.string().min(1)
}

const userChoiceOptionSchema = z.object({
  label: z.string().trim().min(1).max(MAX_ELICITATION_LABEL_CHARS).regex(/\S/),
  description: z
    .string()
    .trim()
    .min(1)
    .max(MAX_ELICITATION_MESSAGE_CHARS)
    .optional()
    .describe('Additional context when the label alone is unclear.'),
  pros: z
    .string()
    .trim()
    .min(1)
    .max(MAX_ELICITATION_MESSAGE_CHARS)
    .optional()
    .describe(
      "One concrete advantage of choosing this option for the user's task. Omit if not applicable."
    ),
  cons: z
    .string()
    .trim()
    .min(1)
    .max(MAX_ELICITATION_MESSAGE_CHARS)
    .optional()
    .describe(
      'One concrete cost, limitation, or prerequisite of choosing this option. Omit if not applicable.'
    )
})

const userChoiceQuestionSchema = z.object({
  question: z
    .string()
    .trim()
    .min(1)
    .max(MAX_ELICITATION_MESSAGE_CHARS)
    .regex(/\S/)
    .describe('NEVER mention selection mode/count in any language ("可多选"); UI labels kind.'),
  header: z.string().trim().min(1).max(MAX_ELICITATION_LABEL_CHARS).optional(),
  kind: z
    .enum(['single-select', 'multi-select'])
    .default('single-select')
    .describe(
      'Set explicitly: single-select = one exclusive option; multi-select = one or more combinable interests/outputs. Default single-select; text cannot override kind.'
    ),
  options: z
    .array(userChoiceOptionSchema)
    .min(MIN_AGENT_USER_CHOICE_OPTIONS)
    .max(MAX_AGENT_USER_CHOICE_OPTIONS)
    .refine(
      (options) => new Set(options.map((option) => option.label)).size === options.length,
      'Option labels must be unique.'
    )
})

const requestUserInputToolSchema = {
  questions: z.array(userChoiceQuestionSchema).min(1).max(MAX_AGENT_USER_CHOICE_QUESTIONS)
}

const wslSetupSelectProfileSchema = {
  distro: z.string().trim().min(1).max(256),
  user: z.string().trim().min(1).max(128),
  expectedRevision: z.number().int().nonnegative()
}

const wslSetupOpenTerminalSchema = {
  target: z.enum(['powershell', 'distro']),
  distro: z.string().trim().min(1).max(256).optional(),
  user: z.string().trim().min(1).max(128).optional()
}

export const buildShellExecuteToolSchema = (
  runtime: NodeJS.Platform | ShellRuntimeBinding = process.platform
): Record<string, z.ZodTypeAny> => {
  const binding = typeof runtime === 'string' ? defaultShellRuntimeBinding(runtime) : runtime

  return {
    requiredEnvVars,
    command: z.string().describe(shellRuntimeAgentContract(binding).commandDescription),
    background: z
      .boolean()
      .optional()
      .describe('Return after durable admission; keep this Shell Command active in the Session.'),
    timeoutMs: z.number().int().positive().optional()
  }
}

// Shared by MCP registration and the standalone OpenCode plugin. Keep this module free of handlers.
export const notebookInputs = {
  request_session_secret: {
    envVar: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/),
    purpose: z.string().min(1).max(300),
    hostHint: z.string().optional().catch(undefined),
    reason: z.enum(['missing', '401', '403', '429'])
  },
  ask_user_question: requestUserInputToolSchema,
  notebook_execute: executeToolSchema,
  background_run: backgroundRunToolSchema,
  repl_execute: replExecuteToolSchema,
  bash_execute: buildShellExecuteToolSchema(),
  request_network_access: requestNetworkAccessToolSchema,
  notebook_state: {
    runIds: z.array(z.string().min(1).max(256)).length(1).optional(),
    outputStream: z.enum(['stdout', 'stderr', 'traceback']).optional(),
    outputOffset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    outputLimit: z.number().int().min(1).max(2_000).optional()
  },
  list_authorized_directories: {},
  list_notebook_runtimes: listRuntimesToolSchema,
  notebook_bind_runtime: bindRuntimeToolSchema,
  notebook_switch_runtime: bindRuntimeToolSchema,
  notebook_restart: {
    kernel: z
      .literal('repl')
      .optional()
      .describe('Control interpreter; excludes language/environment.'),
    language: z
      .enum(['python', 'r'])
      .optional()
      .describe('Data-kernel language; requires environment.'),
    environment: z.string().min(1).optional().describe('Environment paired with language.')
  },
  notebook_shutdown: {},
  inspect_packages: inspectPackagesToolSchema,
  manage_packages: managePackagesToolSchema,
  manage_environments: manageEnvironmentsToolSchema,
  list_memory_categories: {},
  search_memories: memoryAgentSearchRequestSchema.shape,
  remember_memory: memoryAgentRememberRequestSchema.shape,
  wsl_setup_diagnostics: {},
  wsl_setup_install_platform: {},
  wsl_setup_install_recommended_distro: {},
  wsl_setup_select_profile: wslSetupSelectProfileSchema,
  wsl_setup_open_terminal: wslSetupOpenTerminalSchema
}
