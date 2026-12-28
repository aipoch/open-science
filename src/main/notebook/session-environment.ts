export type SessionEnvironment = { values: Record<string, string>; assertCurrent(): void }
export type ResolveSessionEnvironment = (scope: {
  projectId?: string
  sessionId?: string
}) => SessionEnvironment

// Main-only capability. Object spreads preserve it, while RPC, snapshots and structuredClone omit it.
const key = Symbol('Notebook session environment')
export function withSessionEnvironment<T extends object>(
  request: T,
  resolve?: ResolveSessionEnvironment
): T {
  return resolve ? { ...request, [key]: resolve } : request
}
export function sessionEnvironmentResolver(request: object): ResolveSessionEnvironment | undefined {
  return (request as { [key]?: ResolveSessionEnvironment })[key]
}

export function maskSecretOutput<T>(
  result: T,
  env: Record<string, string> | string[],
  captureLimit?: number
): T {
  const variants = [
    ...new Set(
      Object.values(env)
        .filter((v) => v.length >= 4)
        .flatMap((v) =>
          v.length < 12
            ? [v]
            : [
                v,
                encodeURIComponent(v),
                Buffer.from(v).toString('base64'),
                JSON.stringify(v).slice(1, -1)
              ]
        )
    )
  ].sort((a, b) => b.length - a.length)
  if (!variants.length) return result
  const clean = (v: unknown): unknown => {
    if (typeof v === 'string') {
      // Kernel metadata can be clipped before the host receives it.
      if (
        captureLimit &&
        Array.from(v).length === captureLimit &&
        variants.some((variant) => variant.startsWith(v))
      )
        return '[redacted]'
      return variants.reduce((text, variant) => text.replaceAll(variant, '[redacted]'), v)
    }
    if (Array.isArray(v)) return v.map(clean)
    if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype)
      return Object.fromEntries(Object.entries(v).map(([k, item]) => [k, clean(item)]))
    return v
  }
  return clean(result) as T
}
