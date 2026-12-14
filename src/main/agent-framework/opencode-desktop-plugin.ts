import { createHash } from 'node:crypto'
import { appMcpServerNames } from './app-mcp-names'

export class OpenCodeCatalogMismatch extends Error {
  constructor(cause?: unknown) {
    super('OpenCode Session requires a separate tool catalog.', { cause })
  }
}

export const desktopTicketField = '__openScienceInvocation'
export const desktopEndpointEnv = 'OPEN_SCIENCE_OPENCODE_DESKTOP_ENDPOINT'
export const desktopTokenEnv = 'OPEN_SCIENCE_OPENCODE_DESKTOP_TOKEN'

// OpenCode validates model arguments before this hook, then asks its native permission
// question before actually issuing tools/call. Only the gateway consumes the one-use ticket.
export function desktopToolsPlugin(): string {
  const prefixes = appMcpServerNames('opencode')
    .filter((name) => name !== 'open_science_notebook')
    .map((name) => name + '_')
  return `import { createHash } from 'node:crypto'
  const prefixes = ${JSON.stringify(prefixes)}
  export const desktopTools = async () => ({
    "tool.execute.before": async ({tool,sessionID,callID}, {args}) => {
      if (!prefixes.some(prefix => tool.startsWith(prefix))) return
      if (Object.hasOwn(args, ${JSON.stringify(desktopTicketField)})) throw new Error("Reserved desktop tool argument")
      const digest = createHash("sha256").update(JSON.stringify(args)).digest("hex")
      const result = await fetch(process.env.${desktopEndpointEnv} + "/prepare", {
        method:"POST", redirect:"error", headers:{"content-type":"application/json",
          authorization:"Bearer " + process.env.${desktopTokenEnv}},
        body: JSON.stringify({tool,sessionID,callID,digest})
      })
      if (!result.ok) throw new Error("Desktop tool is unavailable for this Session")
      args[${JSON.stringify(desktopTicketField)}] = (await result.json()).ticket
    }
  })`
}

export const desktopPluginFile =
  'desktop-tools-' + createHash('sha256').update(desktopToolsPlugin()).digest('hex') + '.mjs'
