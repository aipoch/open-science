import inputSource from '../notebook/mcp-inputs.ts?opencode'
import { modelFacingAppMcpToolName } from './app-mcp-names'
import {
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
  const tools = managedNotebookTools.map((tool) => ({
    ...tool,
    ...(tool.notebookName === 'repl_execute' ? { description } : {})
  }))
  return [
    'import { tool } from "@opencode-ai/plugin"',
    'const endpoint = process.env[' + JSON.stringify(notebookRouteEndpointEnv) + ']',
    'const token = process.env[' + JSON.stringify(notebookRouteTokenEnv) + ']',
    inputSource,
    'export const managedNotebook = async () => {',
    '  if (!endpoint || !token) throw new Error("Missing managed Notebook connection")',
    '  const invoke = async (ctx, notebookTool, input, turn) => {',
    '    const response = await fetch(endpoint, {method: "POST", redirect: "error", signal: ctx.abort,',
    '      headers: {authorization: "Bearer " + token, "content-type": "application/json"},',
    '      body: JSON.stringify({sessionID:ctx.sessionID,callID:ctx.callID,tool:notebookTool,arguments:input,turn})})',
    '    if (!response.ok) throw new Error("Notebook invocation refused (" + response.status + ")")',
    '    return response.json()',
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
        '        const first = await invoke(ctx,' + JSON.stringify(tool.notebookName) + ',input)',
        ...(managedNotebookApprovalTools.has(tool.notebookName)
          ? [
              '        if (first.turn) {',
              '          await ctx.ask({permission:' +
                JSON.stringify(tool.name) +
                ',patterns:[' +
                JSON.stringify(tool.notebookName) +
                '],always:[],metadata:{}})',
              '          return render(' +
                JSON.stringify(tool.notebookName) +
                ', await invoke(ctx,' +
                JSON.stringify(tool.notebookName) +
                ',input,first.turn))',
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
