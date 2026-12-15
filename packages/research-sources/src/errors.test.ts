import { describe, expect, it, vi } from 'vitest'
import { ResearchSourceError, withSourceErrors } from './errors'

describe('source transport errors', () => {
  it.each([
    [401, 'unauthorized'],
    [403, 'upstream_denied'],
    [404, 'not_found'],
    [429, 'rate_limited'],
    [502, 'upstream_unavailable'],
    [504, 'timeout'],
    [418, 'upstream_error']
  ] as const)(
    'classifies HTTP %i without leaking transport details or adding retries',
    async (status, code) => {
      const request = vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('sensitive upstream detail'), { status }))
      await expect(withSourceErrors('pubmed', request)).rejects.toMatchObject({
        source: 'pubmed',
        status,
        code,
        message: `pubmed: ${code} (HTTP ${status})`
      })
      expect(request).toHaveBeenCalledTimes(1)
    }
  )

  it.each([
    [Object.assign(new Error('raw transport URL'), { code: 'timeout' }), 'timeout'],
    [
      Object.assign(new Error('raw transport URL'), { code: 'response_too_large' }),
      'response_too_large'
    ],
    [new SyntaxError('raw response body'), 'invalid_response'],
    [new TypeError('raw network details'), 'network']
  ] as const)('sanitizes transport failures', async (failure, code) => {
    await expect(
      withSourceErrors('pubmed', async () => {
        throw failure
      })
    ).rejects.toMatchObject({
      source: 'pubmed',
      code,
      message: `pubmed: ${code}`
    })
  })

  it('keeps caller cancellation and adapter failures intact', async () => {
    const controller = new AbortController()
    const reason = new Error('caller cancelled')
    await expect(
      withSourceErrors(
        'pubmed',
        async () => {
          controller.abort(reason)
          throw new TypeError('fetch failed')
        },
        controller.signal
      )
    ).rejects.toBe(reason)
    const request = vi.fn()
    await expect(withSourceErrors('pubmed', request, controller.signal)).rejects.toBe(reason)
    expect(request).not.toHaveBeenCalled()
    const invalid = new ResearchSourceError('pubmed', 'invalid_response')
    await expect(
      withSourceErrors('pubmed', async () => {
        throw invalid
      })
    ).rejects.toBe(invalid)
  })
})
