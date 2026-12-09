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

// Loaded explicitly for the managed 1.19.5 process. Only the authenticated host has the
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
    'const args = tool.schema.record(tool.schema.string(), tool.schema.any())',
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
        '      args,',
        '      async execute(input, ctx) {',
        ...(tool.notebookName === 'repl_execute'
          ? [
              '        const {turn} = await invoke(ctx,' +
                JSON.stringify(tool.notebookName) +
                ',input)',
              '        await ctx.ask({permission:' +
                JSON.stringify(tool.name) +
                ',patterns:[' +
                JSON.stringify(tool.notebookName) +
                '],always:[],metadata:{}})',
              '        return render(' +
                JSON.stringify(tool.notebookName) +
                ', await invoke(ctx,' +
                JSON.stringify(tool.notebookName) +
                ',input,turn))'
            ]
          : [
              '        return render(' +
                JSON.stringify(tool.notebookName) +
                ', await invoke(ctx,' +
                JSON.stringify(tool.notebookName) +
                ',input))'
            ]),
        '      }',
        '    }),'
      ].join('\n')
    ),
    '  }}',
    '}'
  ].join('\n')
}
