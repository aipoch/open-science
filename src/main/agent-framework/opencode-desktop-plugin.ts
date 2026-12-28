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
export const desktopReadsOnlyEnv = 'OPEN_SCIENCE_OPENCODE_READS_ONLY'
export const notebookReadGuidance =
  'Registered files are Notebook inputs. Pass the exact notebookPath string from the attached file manifest to Notebook, without converting it to an absolute path or using native read. ' +
  'Use repl_execute with node:fs for bounded byte or text reads, await host.readPdfPage({path: exactNotebookPath, page: oneBasedPage}) for PDF pages, or await host.viewImage({path: exactNotebookPath}) for images when available. ' +
  'For structured documents such as Excel and Word, use notebook_execute with an available parser for the actual format.'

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
      const read = tool === 'read'
      if (!read && (process.env.${desktopReadsOnlyEnv} === '1' || !prefixes.some(prefix => tool.startsWith(prefix)))) return
      if (Object.hasOwn(args, ${JSON.stringify(desktopTicketField)})) throw new Error("Reserved desktop tool argument")
      const evidence = read ? {filePath: args.filePath} :
        {digest: createHash("sha256").update(JSON.stringify(args)).digest("hex")}
      const result = await fetch(process.env.${desktopEndpointEnv} + "/prepare", {
        method:"POST", redirect:"error", headers:{"content-type":"application/json",
          authorization:"Bearer " + process.env.${desktopTokenEnv}},
        body: JSON.stringify({tool,sessionID,callID,...evidence})
      })
      if (read && result.status === 422) {
        if (result.headers.get("content-type")?.includes("application/json")) {
          const body = await result.json()
          if (body.error === "read-unavailable") throw new Error("File unavailable in this session. Check the path and current attachments. The file may be missing or inaccessible.")
          if (body.error === "notebook-input") throw new Error(${JSON.stringify(notebookReadGuidance)})
        }
        throw new Error("Desktop tool is unavailable for this Session")
      }
      if (!result.ok) throw new Error("Desktop tool is unavailable for this Session")
      if (!read) args[${JSON.stringify(desktopTicketField)}] = (await result.json()).ticket
    }
  })`
}

export const desktopPluginFile =
  'desktop-tools-' + createHash('sha256').update(desktopToolsPlugin()).digest('hex') + '.mjs'
