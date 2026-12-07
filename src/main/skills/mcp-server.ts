import { nodeRuntimeEnvironmentEntries } from '../node-process-host'
import type { McpServerStdio } from '@agentclientprotocol/sdk'
import { McpServer as ModelContextProtocolServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { installToolErrorRecovery, TOOL_ARGUMENT_RECOVERY } from '../../shared/tool-error-recovery'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

import type { ConversationSkillImportResult } from '../../shared/settings'
import {
  REQUEST_SKILL_IMPORT_TOOL_DESCRIPTION,
  REQUEST_SKILL_IMPORT_TOOL_NAME,
  SKILL_IMPORT_MCP_SERVER_NAME
} from '../../shared/skill-import'
import { SKILL_IMPORT_MCP_SERVER_ARG } from '../mcp-server-args'
import { fetchLocalRpc, type LocalRpcTransport } from '../local-rpc-transport'
import { LOCAL_RESOURCE_BUDGETS } from '../resource-budget'
import { parseGitHubSkillUrl } from '@aipoch/skills/sources'

const requestSkillImportToolSchema = {
  attachment_uri: z
    .string()
    .url()
    .optional()
    .describe(
      'Exact uri from an application-provided <attached_skill_package> in the current turn with skillImportEligible: true. Ordinary ZIPs marked <attached_local_archive> are ineligible.'
    ),
  turn_token: z
    .string()
    .uuid()
    .optional()
    .describe('Exact skillImportTurnToken from the same attachment reference.'),
  github_url: z
    .string()
    .url()
    .refine((url) => parseGitHubSkillUrl(url) !== null, 'Must be an HTTPS github.com Skill URL.')
    .optional()
    .describe('Exact public HTTPS github.com URL of the Skill directory or its SKILL.md file.')
}
const requestSkillImportToolDefinition = {
  title: 'Request Skill import',
  description: REQUEST_SKILL_IMPORT_TOOL_DESCRIPTION,
  inputSchema: requestSkillImportToolSchema
}
const SKILL_IMPORT_SYSTEM_PROMPT_APPEND = [
  '<open_science_skill_import_instructions>',
  'When the user explicitly asks to import or install an external Skill, send their exact GitHub Skill URL or current eligible attachment directly to request_skill_import without searching or fetching first.',
  'For an explicit import request with only a name or keywords, search first and wait for results before calling request_skill_import. Call it only after finding one unambiguous Skill URL or after the user selects a candidate. If multiple candidates match, show them and ask the user to choose. If search is unavailable or finds no match, ask for the exact URL.',
  'For import from an ordinary ZIP or pasted Skill content, ask for an eligible package or exact GitHub Skill URL. Do not inspect the ZIP or search for a substitute.',
  'Never run an external installer or copy packages into a Skill directory yourself.',
  '</open_science_skill_import_instructions>'
].join('\n')

type SkillImportRpcConnection = LocalRpcTransport & {
  token: string
  release?: () => void
}

type SkillImportMcpEnvironment = SkillImportRpcConnection & {
  sessionId: string
}

type SkillImportMcpHandler = {
  requestImport: (
    attachmentUri: string,
    turnToken: string
  ) => Promise<ConversationSkillImportResult>
  requestGitHubImport: (githubUrl: string) => Promise<ConversationSkillImportResult>
}

type SkillImportMcpServerConfigRequest = SkillImportMcpEnvironment & {
  command: string
  entryPath: string
}

type RpcResponse = {
  result?: ConversationSkillImportResult
  error?: string
}

type SkillImportRpcParams = { attachmentUri: string; turnToken: string } | { githubUrl: string }

const createSkillImportMcpServer = (handler: SkillImportMcpHandler): ModelContextProtocolServer => {
  const server = installToolErrorRecovery(
    new ModelContextProtocolServer({ name: SKILL_IMPORT_MCP_SERVER_NAME, version: '1.0.0' })
  )

  server.registerTool(
    REQUEST_SKILL_IMPORT_TOOL_NAME,
    requestSkillImportToolDefinition,
    async ({ attachment_uri, turn_token, github_url }) => {
      if (github_url && (attachment_uri || turn_token)) {
        throw new Error(
          `SKILL_IMPORT_SOURCE_INVALID: Pass github_url alone, or attachment_uri with turn_token, not both. ${TOOL_ARGUMENT_RECOVERY}`
        )
      }
      if (!github_url && (!attachment_uri || !turn_token)) {
        throw new Error(
          `SKILL_IMPORT_SOURCE_INVALID: Pass either github_url, or both attachment_uri and turn_token from the eligible attachment. ${TOOL_ARGUMENT_RECOVERY}`
        )
      }
      let result: ConversationSkillImportResult
      try {
        result = github_url
          ? await handler.requestGitHubImport(github_url)
          : await handler.requestImport(attachment_uri!, turn_token!)
      } catch (error) {
        // The application checked the exact source; a guessed alternative cannot fix it.
        throw new Error(
          `SKILL_IMPORT_FAILED: ${error instanceof Error ? error.message : String(error)} Do not retry with a guessed URI, URL, or token; tell the user what failed.`,
          { cause: error }
        )
      }
      // Keep every affected Skill name, but state identical batch failure guidance only once.
      const groupedErrors = new Map<string, string[]>()
      for (const entry of result.errors ?? []) {
        const names = groupedErrors.get(entry.error) ?? []
        names.push(entry.name)
        groupedErrors.set(entry.error, names)
      }
      const compact = result.errors
        ? {
            ...result,
            errors: [...groupedErrors].map(([error, names]) =>
              names.length === 1 ? { name: names[0], error } : { names, error }
            )
          }
        : result
      return {
        content: [{ type: 'text', text: JSON.stringify(compact, null, 2) }]
      }
    }
  )

  return server
}

const createSkillImportMcpServerConfig = ({
  command,
  entryPath,
  endpoint,
  socketPath,
  token,
  sessionId
}: SkillImportMcpServerConfigRequest): McpServerStdio => ({
  name: SKILL_IMPORT_MCP_SERVER_NAME,
  command,
  args: [entryPath, SKILL_IMPORT_MCP_SERVER_ARG],
  env: [
    ...nodeRuntimeEnvironmentEntries(),
    { name: 'OPEN_SCIENCE_SKILL_IMPORT_RPC_ENDPOINT', value: endpoint },
    ...(socketPath
      ? [{ name: 'OPEN_SCIENCE_SKILL_IMPORT_RPC_SOCKET_PATH', value: socketPath }]
      : []),
    { name: 'OPEN_SCIENCE_SKILL_IMPORT_RPC_TOKEN', value: token },
    { name: 'OPEN_SCIENCE_SKILL_IMPORT_SESSION_ID', value: sessionId }
  ]
})

const requireEnvironmentVariable = (env: NodeJS.ProcessEnv, name: string): string => {
  const value = env[name]
  if (!value) throw new Error(`Missing Skill import MCP environment variable: ${name}`)
  return value
}

const createSkillImportMcpEnvironmentFromProcess = (
  env: NodeJS.ProcessEnv = process.env
): SkillImportMcpEnvironment => ({
  endpoint: requireEnvironmentVariable(env, 'OPEN_SCIENCE_SKILL_IMPORT_RPC_ENDPOINT'),
  socketPath: env.OPEN_SCIENCE_SKILL_IMPORT_RPC_SOCKET_PATH,
  token: requireEnvironmentVariable(env, 'OPEN_SCIENCE_SKILL_IMPORT_RPC_TOKEN'),
  sessionId: requireEnvironmentVariable(env, 'OPEN_SCIENCE_SKILL_IMPORT_SESSION_ID')
})

const callSkillImportRpcRequest = async (
  environment: SkillImportMcpEnvironment,
  params: SkillImportRpcParams
): Promise<ConversationSkillImportResult> => {
  const response = await fetchLocalRpc(
    environment,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${environment.token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        method: 'skillImport',
        params: { sessionId: environment.sessionId, ...params }
      })
    },
    'Skill import RPC'
  )
  const payload = (await response.json()) as RpcResponse

  if (!response.ok || payload.error || !payload.result) {
    throw new Error(payload.error ?? `Skill import RPC failed with status ${response.status}`)
  }
  return payload.result
}

const callSkillImportRpc = (
  environment: SkillImportMcpEnvironment,
  attachmentUri: string,
  turnToken: string
): Promise<ConversationSkillImportResult> =>
  callSkillImportRpcRequest(environment, { attachmentUri, turnToken })

const callGitHubSkillImportRpc = (
  environment: SkillImportMcpEnvironment,
  githubUrl: string
): Promise<ConversationSkillImportResult> => callSkillImportRpcRequest(environment, { githubUrl })

const runSkillImportMcpServer = async (
  environment = createSkillImportMcpEnvironmentFromProcess()
): Promise<void> => {
  const server = createSkillImportMcpServer({
    requestImport: (attachmentUri, turnToken) =>
      callSkillImportRpc(environment, attachmentUri, turnToken),
    requestGitHubImport: (githubUrl) => callGitHubSkillImportRpc(environment, githubUrl)
  })
  await server.connect(
    new StdioServerTransport(process.stdin, process.stdout, {
      maxBufferSize: LOCAL_RESOURCE_BUDGETS.requestBytes
    })
  )
}

export {
  REQUEST_SKILL_IMPORT_TOOL_NAME,
  REQUEST_SKILL_IMPORT_TOOL_DESCRIPTION,
  SKILL_IMPORT_MCP_SERVER_ARG,
  SKILL_IMPORT_MCP_SERVER_NAME,
  SKILL_IMPORT_SYSTEM_PROMPT_APPEND,
  callGitHubSkillImportRpc,
  callSkillImportRpc,
  createSkillImportMcpEnvironmentFromProcess,
  createSkillImportMcpServer,
  createSkillImportMcpServerConfig,
  requestSkillImportToolDefinition,
  requestSkillImportToolSchema,
  runSkillImportMcpServer
}
export type {
  SkillImportMcpEnvironment,
  SkillImportMcpHandler,
  SkillImportMcpServerConfigRequest,
  SkillImportRpcConnection
}
