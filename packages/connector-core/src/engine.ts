import { ResearchHttpClient, type ResearchHttpOptions } from '@aipoch/research-sources/http'
import type { ConnectorCredentials, ToolDescriptor } from './types'

export { ResearchHttpError as ConnectorHttpError } from '@aipoch/research-sources/http'

export class ParserEngine extends ResearchHttpClient {
  constructor(opts?: ResearchHttpOptions) {
    super({ ...opts, userAgent: opts?.userAgent ?? 'connector-core/0.1.0' })
  }

  async call(
    descriptor: ToolDescriptor,
    args: Record<string, unknown>,
    credentials: ConnectorCredentials,
    signal?: AbortSignal
  ): Promise<unknown> {
    signal?.throwIfAborted()
    for (const key of descriptor.required ?? []) {
      if (args[key] == null) throw new Error(`missing required arg: ${key}`)
    }
    return this.withTransport(
      descriptor.credentialKeys
        ? Object.fromEntries(descriptor.credentialKeys.map((key) => [key, credentials[key]]))
        : credentials,
      async (ctx) => {
        if (descriptor.run) return descriptor.run(ctx, args)
        if (!descriptor.url || !descriptor.parse) {
          throw new Error(`descriptor ${descriptor.id} needs either run() or url()+parse()`)
        }
        const url = descriptor.url(args)
        const raw =
          descriptor.format === 'text' ? await ctx.fetchText(url) : await ctx.fetchJson(url)
        return descriptor.parse(raw, args)
      },
      {
        signal,
        totalTimeoutMs: descriptor.totalTimeoutMs,
        maxResponseBytes: descriptor.maxResponseBytes,
        target: `${descriptor.connector}/${descriptor.id}`
      }
    )
  }
}
