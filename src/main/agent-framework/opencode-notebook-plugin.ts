import inputSource from '../notebook/mcp-inputs.ts?opencode'
import { modelFacingAppMcpToolName } from './app-mcp-names'
import {
  buildShellExecuteDoc,
  NOTEBOOK_MCP_SERVER_NAME,
  NOTEBOOK_RPC_TOOLS,
  WSL_SETUP_RPC_TOOLS
} from '../notebook/mcp-server'

export const notebookRouteEndpointEnv = 'OPEN_SCIENCE_OPENCODE_NOTEBOOK_ENDPOINT'
export const notebookRouteTokenEnv = 'OPEN_SCIENCE_OPENCODE_NOTEBOOK_TOKEN'

const managedNotebookTools = [...NOTEBOOK_RPC_TOOLS, ...WSL_SETUP_RPC_TOOLS].map((tool) => ({
  name: modelFacingAppMcpToolName('opencode', NOTEBOOK_MCP_SERVER_NAME, tool.name),
  notebookName: tool.name,
  description: tool.description
}))

const managedNotebookApprovalTools = new Set([
  'notebook_execute',
  'repl_execute',
  'bash_execute',
  'request_network_access',
  'notebook_bind_runtime',
  'notebook_switch_runtime',
  'notebook_restart',
  'notebook_shutdown',
  'manage_packages',
  'manage_environments',
  'remember_memory',
  'wsl_setup_install_platform',
  'wsl_setup_install_recommended_distro',
  'wsl_setup_select_profile',
  'wsl_setup_open_terminal'
])

// Loaded explicitly for the verified managed process. Only the authenticated host has the
// session-specific MCP client and the approved code. Neither appears in this plugin file.
export function buildOpenCodeNotebookPlugin(description: string): string {
  // A shared Windows process can serve PowerShell and WSL Sessions simultaneously.
  const sharedShell = process.platform === 'win32'
  const tools = managedNotebookTools.map((tool) => ({
    ...tool,
    ...(sharedShell && tool.notebookName === 'bash_execute'
      ? { description: buildShellExecuteDoc(null) }
      : {}),
    ...(tool.notebookName === 'repl_execute' ? { description } : {})
  }))
  return [
    'import { tool } from "@opencode-ai/plugin"',
    'const endpoint = process.env[' + JSON.stringify(notebookRouteEndpointEnv) + ']',
    'const token = process.env[' + JSON.stringify(notebookRouteTokenEnv) + ']',
    inputSource,
    ...(sharedShell
      ? [
          'const shell = notebook.notebookInputs.bash_execute',
          'shell.command = shell.command.describe("Use the command syntax specified for this Session.")'
        ]
      : []),
    'export const managedNotebook = async () => {',
    '  if (!endpoint || !token) throw new Error("Missing managed Notebook connection")',
    '  const validateExecution = (ctx, notebookTool, input) => {',
    '    ctx.abort?.throwIfAborted()',
    '    const field = notebookTool === "bash_execute" ? "command" :',
    '      notebookTool === "notebook_execute" || notebookTool === "repl_execute" ? "code" : null',
    // ACP replaces the entire input with object-valued arguments. Even identical
    // commands can hide different execution options. Shell previews prefer code.
    '    if (field) {',
    '      const nested = input?.arguments',
    '      const wrapped = nested && typeof nested === "object" && !Array.isArray(nested)',
    '      const conflicting = field === "command" && typeof input?.code === "string" && input.code !== input.command',
    '      if (wrapped || conflicting || !notebook.notebookInputs[notebookTool][field].safeParse(input?.[field]).success)',
    '        throw new Error("Invalid input before approval. Nothing dispatched. Provide one unambiguous top-level " + field + " string without an arguments wrapper. Correct only the format once per goal with a new call. Ask the user for missing task details. If still blocked, report progress and stop. Never retry after cancellation or denial.")',
    '    }',
    '  }',
    '  const invoke = async (ctx, notebookTool, input, turn, submissionId) => {',
    '    ctx.abort?.throwIfAborted()',
    '    const guidance = " Do not replay. Check existing authorized records. Reuse confirmed results, report known failures, or pause if uncertain."',
    // ACP logs failed tool text. Only include the public correlation ID from prepare.
    '    const unknown = (stage) => {',
    '      ctx.abort?.throwIfAborted()',
    '      let lookup = ""',
    '      if (typeof submissionId === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(submissionId)) {',
    '        lookup = input?.background === true',
    '          ? " Query background_run with submissionIdentity " + submissionId + "."',
    '          : " Check notebook_state for executionInvocationId " + submissionId + ". If absent, report the outcome as unknown."',
    '      }',
    '      throw new Error("Notebook result unknown. " + notebookTool + " " + stage + " failed." + guidance + lookup)',
    '    }',
    '    const response = await fetch(endpoint, {method: "POST", redirect: "error", signal: ctx.abort,',
    '      headers: {authorization: "Bearer " + token, "content-type": "application/json"},',
    '      body: JSON.stringify({sessionID:ctx.sessionID,callID:ctx.callID,tool:notebookTool,arguments:input,turn})}).catch(() => unknown("request"))',
    '    if (!response.ok) {',
    '      if (turn && response.status >= 500) return unknown("host execution")',
    '      const body = await response.json().catch(() => null)',
    '      ctx.abort?.throwIfAborted()',
    '      const reasons = {',
    '        400: ["Invalid invocation.", "Invalid arguments."],',
    '        401: ["Invalid managed Notebook connection."],',
    '        403: ["No current approval for this call."],',
    '        404: ["Notebook turn unavailable.", "Notebook tool unavailable."],',
    '        405: ["POST required."],',
    '        409: ["Call already pending."],',
    '        413: ["Invalid invocation."],',
    '        500: ["MCP request failed."]',
    '      }',
    '      const reason = reasons[response.status]?.includes(body?.error) ? body.error : ""',
    '      throw new Error("Notebook invocation refused (" + response.status + ") " + reason + guidance)',
    '    }',
    '    return response.json().catch(() => unknown("response decoding"))',
    '  }',
    '  const render = (notebookTool, result) => {',
    '    const output = result.content.filter(c=>c.type==="text").map(c=>c.text).join("\\n")',
    '    if (result.isError) throw new Error(output)',
    '    const attachments = result.content.filter(c=>c.type==="image").map(c=>({type:"file",mime:c.mimeType,url:"data:"+c.mimeType+";base64,"+c.data}))',
    '    return attachments.length ? {title:notebookTool,output,metadata:{},attachments} : output',
    '  }',
    '  return {tool:{',
    ...tools.map((tool) =>
      [
        '    ' + JSON.stringify(tool.name) + ':tool({',
        '      description:' + JSON.stringify(tool.description) + ',',
        '      args: notebook.notebookInputs[' + JSON.stringify(tool.notebookName) + '],',
        '      async execute(input, ctx) {',
        '        validateExecution(ctx,' + JSON.stringify(tool.notebookName) + ',input)',
        '        const first = await invoke(ctx,' + JSON.stringify(tool.notebookName) + ',input)',
        ...(managedNotebookApprovalTools.has(tool.notebookName)
          ? [
              '        if (first.turn) {',
              '          try {',
              '            await ctx.ask({permission:' +
                JSON.stringify(tool.name) +
                ',patterns:[' +
                JSON.stringify(tool.notebookName) +
                '],always:[],metadata:{}})',
              '            ctx.abort?.throwIfAborted()',
              '          } catch {',
              '            await fetch(endpoint, {method: "POST", redirect: "error", signal: AbortSignal.timeout(2000),',
              '              headers: {authorization: "Bearer " + token, "content-type": "application/json"},',
              '              body: JSON.stringify({sessionID:ctx.sessionID,callID:ctx.callID,turn:first.turn,abandon:true})}).catch(() => {})',
              '            ctx.abort?.throwIfAborted()',
              '            throw new Error("Notebook approval was not granted. Nothing dispatched. Do not retry.")',
              '          }',
              '          return render(' +
                JSON.stringify(tool.notebookName) +
                ', await invoke(ctx,' +
                JSON.stringify(tool.notebookName) +
                ',input,first.turn,first.executionInvocationId))',
              '        }'
            ]
          : []),
        '        return render(' + JSON.stringify(tool.notebookName) + ', first)',
        '      }',
        '    }),'
      ].join('\n')
    ),
    '  }}',
    '}'
  ].join('\n')
}
