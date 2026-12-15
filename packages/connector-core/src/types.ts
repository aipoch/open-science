import type { HttpContext, HttpCredentials } from '@aipoch/research-sources/http'

export type ConnectorCredentials = HttpCredentials
export type ToolContext = HttpContext

// One connector tool = a request-mapper (url) + response-parser (parse), or a run() escape hatch.
export type ToolDescriptor = {
  id: string
  connector: string
  description: string
  input: Record<string, unknown> // JSON Schema for the tool args (also used by docs)
  // Human-readable shape of the returned value, shown as a "Returns:" block in the skill doc so an
  // agent knows the result structure without running a probe cell. Free-form (prose or a shape sketch).
  returns?: string
  // Schema-valid example data. Callers render their own invocation syntax.
  exampleArgs?: Record<string, unknown>
  required?: string[]
  // Code-only dispatch metadata. It is not part of the generated tool schema or persisted state.
  credentialKeys?: readonly string[]
  /** Optional credential collection policy; the host owns prompting and reauthorization. */
  optionalCredential?: { id: string; key: string; retryStatus: number }
  requiredCredential?: string
  format?: 'json' | 'text'
  // Whole-call deadline, including retries, waits and all requests in run(). Overrides the engine default.
  totalTimeoutMs?: number
  // Raw response-body budget. Overrides the engine default for tools with unusually small or large payloads.
  maxResponseBytes?: number
  url?: (args: Record<string, unknown>) => string
  parse?: (raw: unknown, args: Record<string, unknown>) => unknown
  run?: (ctx: ToolContext, args: Record<string, unknown>) => Promise<unknown>
}
