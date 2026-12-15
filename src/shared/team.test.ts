import { describe, expect, it } from 'vitest'

import {
  getTeamServerUrlError,
  joinTeamBaseUrl,
  teamModelIdFromBootstrap,
  teamModelLabel,
  teamModelSummaries,
  teamModelWireId,
  teamProtocolsToEndpoints,
  mapTeamGatewayError,
  readTeamModelCapabilities,
  readTeamUsage
} from './team'

describe('Team shared contract', () => {
  it('requires https for a non-loopback server and allows loopback http for development', () => {
    expect(getTeamServerUrlError('')).toBe('server-url-missing')
    expect(getTeamServerUrlError('lab.example.com')).toBe('server-url-invalid')
    expect(getTeamServerUrlError('http://lab.example.com')).toBe('server-url-insecure')
    expect(getTeamServerUrlError('https://lab.example.com')).toBeUndefined()
    expect(getTeamServerUrlError('HTTPS://lab.example.com')).toBeUndefined()
    expect(getTeamServerUrlError('HTTP://lab.example.com')).toBe('server-url-insecure')
    expect(getTeamServerUrlError('http://127.0.0.1:8080')).toBeUndefined()
    expect(getTeamServerUrlError('http://127.0.0.2:8080')).toBe('server-url-insecure')
  })

  it('rejects query strings, fragments and embedded credentials', () => {
    expect(getTeamServerUrlError('https://lab.example.com/?foo=1')).toBe('server-url-query')
    expect(getTeamServerUrlError('https://lab.example.com/#x')).toBe('server-url-query')
    expect(getTeamServerUrlError('https://user:pass@lab.example.com')).toBe(
      'server-url-credentials'
    )
    expect(getTeamServerUrlError('https://lab.example.com/?token=1')).toBe('server-url-credentials')
  })

  it('namespaces model ids without changing the wire id', () => {
    expect(teamModelIdFromBootstrap('research-default')).toBe('team:research-default')
    expect(teamModelIdFromBootstrap('lab:research-default')).toBe('team:lab:research-default')
    expect(teamModelWireId('team:research-default')).toBe('research-default')
    expect(teamModelWireId('team:lab:research-default')).toBe('lab:research-default')
    expect(teamModelWireId('research-default')).toBe('research-default')
    expect(teamModelLabel('team:research-default')).toBe('research-default')
  })

  it('maps bootstrap protocols to desktop routes', () => {
    expect(
      teamProtocolsToEndpoints({
        id: 'a',
        protocols: ['chat-completions', 'responses', 'messages', 'gemini', 'future']
      })
    ).toEqual(['chat-completions', 'responses', 'messages'])
    expect(teamProtocolsToEndpoints({ id: 'a', protocols: [] })).toEqual([])
  })

  it('joins the server address and the bootstrap model base url', () => {
    expect(joinTeamBaseUrl('https://lab.example.com/', '/v1')).toBe('https://lab.example.com/v1')
    expect(joinTeamBaseUrl('https://lab.example.com', 'v1')).toBe('https://lab.example.com/v1')
    expect(joinTeamBaseUrl('https://lab.example.com', 'https://lab.example.com/v1')).toBe(
      'https://lab.example.com/v1'
    )
    expect(() => joinTeamBaseUrl('https://lab.example.com', 'https://gw.example.com/v1')).toThrow(
      'must stay on the configured deployment'
    )
  })

  it('keeps available models and their advertised protocols in the status summary', () => {
    const models = teamModelSummaries([
      {
        id: 'a',
        name: 'A',
        protocols: ['chat-completions'],
        available: true,
        pricing: { multiplier: 1.09, free: false }
      },
      { id: 'lab:a', protocols: ['chat-completions'] },
      { id: 'b', name: 'B', protocols: ['chat-completions'], enabled: false },
      { id: 'c', name: 'C', protocols: ['responses'], available: false },
      { id: 'haiku', protocols: ['messages'] },
      { id: 'gemini', protocols: ['gemini', 'future'] }
    ])
    expect(models.map((model) => model.id)).toEqual([
      'team:a',
      'team:lab:a',
      'team:haiku',
      'team:gemini'
    ])
    expect(models[0]?.protocols).toEqual(['chat-completions'])
    expect(models[2]?.protocols).toEqual(['messages'])
    expect(models[3]?.protocols).toEqual(['gemini', 'future'])
    expect(models[0]?.pricing).toEqual({ multiplier: 1.09, free: false })
    expect(models[1]).not.toHaveProperty('pricing')
    expect(models[1]?.protocols).toEqual(['chat-completions'])
  })
})

describe('readTeamModelCapabilities', () => {
  it('keeps known effort values, modalities and limits', () => {
    expect(
      readTeamModelCapabilities({
        reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
        modalities: { input: ['text', ' image ', 'text'] },
        limit: { context: 1_000_000, output: 64_000 }
      })
    ).toEqual({
      reasoningValues: ['low', 'high', 'max'],
      inputModalities: ['text', 'image'],
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000
    })
  })

  it('supports a toggle-only reasoning profile', () => {
    expect(readTeamModelCapabilities({ reasoning_options: [{ type: 'toggle' }] })).toEqual({
      reasoningToggle: true,
      inputModalities: []
    })
  })

  it('returns an empty profile for an empty capability object', () => {
    expect(readTeamModelCapabilities({})).toEqual({ inputModalities: [] })
  })

  it('drops malformed values and unknown effort levels', () => {
    expect(
      readTeamModelCapabilities({
        reasoning_options: [{ type: 'effort', values: ['low', 'turbo', 3, 'max'] }],
        modalities: { input: ['image', 4, ''] },
        limit: { context: '1000', output: -1 }
      })
    ).toEqual({
      reasoningValues: ['low', 'max'],
      inputModalities: ['image']
    })
    expect(readTeamModelCapabilities('not-an-object')).toBeUndefined()
    expect(readTeamModelCapabilities(undefined)).toBeUndefined()
  })
})

describe('readTeamUsage', () => {
  const snapshot = {
    scale: 1000,
    org_wallet: { balance_mp: 850_000 },
    member_allowance: { unlimited: false, limit_mp: 200_000, remaining_mp: 155_125 },
    effective: { remaining_mp: 155_125, limited_by: 'member' }
  }

  it('converts milli-points using the scale in the snapshot', () => {
    expect(readTeamUsage(snapshot)).toEqual({
      organizationBalance: 850,
      memberAllowance: { limit: 200, remaining: 155.125 },
      availablePoints: 155.125
    })
    expect(readTeamUsage({ ...snapshot, scale: 100 })?.availablePoints).toBe(1551.25)
  })

  it('preserves a negative wallet balance and an unlimited member allowance', () => {
    expect(
      readTeamUsage({
        ...snapshot,
        org_wallet: { balance_mp: -5 },
        member_allowance: { unlimited: true, limit_mp: null, remaining_mp: null },
        effective: { remaining_mp: 0, limited_by: 'org' }
      })
    ).toEqual({ organizationBalance: -0.005, memberAllowance: null, availablePoints: 0 })
  })

  it.each([
    { ...snapshot, scale: 0 },
    { ...snapshot, scale: 1.5 },
    { ...snapshot, org_wallet: { balance_mp: '850000' } },
    { ...snapshot, effective: { remaining_mp: -1 } },
    { ...snapshot, member_allowance: { unlimited: false, limit_mp: null, remaining_mp: null } },
    { available: true, token: { available: true } }
  ])('rejects an invalid or legacy points snapshot %#', (body) => {
    expect(readTeamUsage(body)).toBeUndefined()
  })
})

describe('mapTeamGatewayError', () => {
  it.each([
    [
      404,
      'model_not_found',
      'The model has no available upstream channel right now (it may not be published or its channel may be disabled).'
    ],
    [402, 'insufficient_quota', 'The upstream subscription or quota is exhausted.'],
    [402, 'INSUFFICIENT_POINTS', 'Your team has insufficient points.'],
    [402, 'MEMBER_LIMIT_REACHED', 'You have reached your team points allowance for this period.'],
    [403, 'MODEL_NOT_PRICED', 'This team model does not have pricing configured.'],
    [400, 'context_length_exceeded', 'The context exceeds the model context window.'],
    [
      402,
      'UPSTREAM_TOKEN_INVALID',
      'This model key is invalid or out of quota. Ask an admin to top it up, then enable it.'
    ],
    [
      401,
      'authentication_error',
      'The upstream credential is invalid. Check the team channel configuration.'
    ],
    [
      403,
      'invalid_api_key',
      'The upstream credential is invalid. Check the team channel configuration.'
    ],
    [429, 'UPSTREAM_RATE_LIMITED', 'Too many team requests. Try again in a moment.'],
    [
      502,
      'UPSTREAM_ERROR',
      'The team server could not reach the model provider. Check the team channel status.'
    ]
  ] as const)('maps Team gateway code %s to an actionable error', (status, code, message) => {
    expect(mapTeamGatewayError(status, { error: { code } })).toEqual({ code, message })
  })

  it('keeps the Team sign-in fallback and leaves unknown codes unmapped', () => {
    expect(mapTeamGatewayError(401, { error: { message: 'expired' } })).toEqual({
      code: 'unauthorized',
      message: 'Your team sign-in expired. Sign in again.'
    })
    expect(mapTeamGatewayError(502, { error: { code: 'UNKNOWN_CODE' } })).toBeUndefined()
    expect(mapTeamGatewayError(502, 'not-an-object')).toBeUndefined()
  })
})
