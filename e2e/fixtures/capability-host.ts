import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

export type HarnessRequest = {
  model?: string
  messages: { role: string; content?: unknown; tool_calls?: unknown[] }[]
  tools?: { function: { name: string; parameters?: unknown } }[]
}
export type HarnessReply =
  | string
  | { tool: string; args: Record<string, unknown>; preamble?: string }
  | { status: number; error: { type: string; message: string } }
  | null

export async function capabilityHost(
  app: import('./electron-app').ElectronApp,
  reply: (body: HarnessRequest) => HarnessReply | Promise<HarnessReply>,
  options: { supportsImageInput?: boolean; contextWindow?: number } = {}
): Promise<{
  page: import('@playwright/test').Page
  requests: HarnessRequest[]
  close(): Promise<void>
}> {
  const requests: HarnessRequest[] = []
  const gateway = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString()) as HarnessRequest
    requests.push(body)
    const result = await reply(body)
    if (result && typeof result === 'object' && 'error' in result) {
      response.writeHead(result.status, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: result.error }))
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    if (result === null) {
      response.write(': waiting\n\n')
      return
    }
    const call = typeof result !== 'string'
    const name = call
      ? body.tools?.find((t) => t.function.name.endsWith(`__${result.tool}`))?.function.name
      : undefined
    const delta = call
      ? {
          tool_calls: [
            {
              index: 0,
              id: `call-${requests.length}`,
              type: 'function',
              function: { name: name ?? result.tool, arguments: JSON.stringify(result.args) }
            }
          ]
        }
      : { content: result.slice(Math.ceil(result.length / 2)) }
    // Real providers fragment replies; one-chunk fixtures hide missing ACP message identities.
    if (typeof result !== 'string' && result.preamble)
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: result.preamble }, finish_reason: null }] })}\n\n`
      )
    if (typeof result === 'string')
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: result.slice(0, Math.ceil(result.length / 2)) }, finish_reason: null }] })}\n\n`
      )
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 20 } })}\n\ndata: [DONE]\n\n`
    )
  })
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve))
  const close = async (): Promise<void> => {
    gateway.closeAllConnections()
    await new Promise<void>((resolve) => gateway.close(() => resolve()))
  }
  try {
    const page = await app.completeOnboarding()
    await page.evaluate(
      async ({ baseUrl, supportsImageInput, contextWindow }) => {
        await window.api.settings.setSessionDetailsModel({ configuration: { mode: 'disabled' } })
        const settings = await window.api.settings.upsertProvider({
          type: 'custom',
          name: 'Harness capability fixture',
          baseUrl,
          model: 'harness-capabilities',
          key: 'fixture',
          apiEndpoints: ['chat-completions'],
          supportsImageInput,
          contextWindow,
          maxOutputTokens: 4096
        })
        const provider = settings.providers.find((p) => p.name === 'Harness capability fixture')!
        await window.api.settings.setActiveProvider({ id: provider.id, model: provider.model! })
        await window.api.settings.setDefaultPermissionProfile({ profile: 'ask' })
      },
      {
        baseUrl: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1`,
        contextWindow: options.contextWindow ?? 200000,
        supportsImageInput: options.supportsImageInput ?? true
      }
    )
    await page.evaluate(() => window.api.settings.setAgentFramework({ id: 'open-science-agent' }))
    return { page, requests, close }
  } catch (error) {
    await close()
    throw error
  }
}

export const lastUser = (body: HarnessRequest): string =>
  JSON.stringify(body.messages.findLast((m) => m.role === 'user')?.content)
