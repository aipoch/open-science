import { modelFacingAppMcpToolName } from './app-mcp-names'

export const notebookRouteEndpointEnv = 'OPEN_SCIENCE_OPENCODE_NOTEBOOK_ENDPOINT'
export const notebookRouteTokenEnv = 'OPEN_SCIENCE_OPENCODE_NOTEBOOK_TOKEN'

// Loaded explicitly for the managed 1.19.5 process. Only the authenticated host has the
// session-specific MCP client and the approved code. Neither appears in this plugin file.
export function buildOpenCodeNotebookPlugin(description: string): string {
  const name = modelFacingAppMcpToolName('opencode', 'open-science-notebook', 'repl_execute')
  return [
    'import { tool } from "@opencode-ai/plugin"',
    'export const managedNotebook = async () => {',
    '  const endpoint = process.env[' + JSON.stringify(notebookRouteEndpointEnv) + ']',
    '  const token = process.env[' + JSON.stringify(notebookRouteTokenEnv) + ']',
    '  if (!endpoint || !token) throw new Error("Missing managed Notebook connection")',
    '  const invoke = async (ctx, turn) => {',
    '    const response = await fetch(endpoint, {method: "POST", redirect: "error", signal: ctx.abort,',
    '      headers: {authorization: "Bearer " + token, "content-type": "application/json"},',
    '      body: JSON.stringify({sessionID:ctx.sessionID,callID:ctx.callID,turn})})',
    '    if (!response.ok) throw new Error("Notebook invocation refused (" + response.status + ")")',
    '    return response.json()',
    '  }',
    '  const name = ' + JSON.stringify(name),
    '  return {tool:{[name]:tool({',
    '    description: ' + JSON.stringify(description) + ',',
    '    args:{code:tool.schema.string(), background:tool.schema.boolean().optional(), timeoutMs:tool.schema.number().int().positive().optional()},',
    '    async execute(args, ctx) {',
    '      const {turn} = await invoke(ctx)',
    '      await ctx.ask({permission:name,patterns:["repl_execute"],always:[],metadata:{}})',
    '      const result = await invoke(ctx,turn)',
    '      const output = result.content.filter(c=>c.type==="text").map(c=>c.text).join("\\n")',
    '      if (result.isError) throw new Error(output)',
    '      const attachments = result.content.filter(c=>c.type==="image").map(c=>({type:"file",mime:c.mimeType,url:"data:"+c.mimeType+";base64,"+c.data}))',
    '      return attachments.length ? {title:"repl_execute",output,metadata:{},attachments} : output',
    '    }',
    '  })}}',
    '}'
  ].join('\n')
}
