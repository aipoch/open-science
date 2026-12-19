import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { fetchTeamLiteratureBlob, TeamApi, TeamApiError } from './team-api'

const SERVER = 'https://lab.example.com'

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })

const requestBody = (fetchMock: ReturnType<typeof vi.fn>, index = 0): Record<string, unknown> => {
  const call = fetchMock.mock.calls[index]!
  return JSON.parse(String((call[1] as RequestInit).body)) as Record<string, unknown>
}

afterEach(() => {
  vi.useRealTimers()
})

describe('Team API client', () => {
  it('registers a PKCE login attempt with the stable installation id', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse(201, {
        request_id: 'req_1',
        authorization_url: 'https://lab.example.com/oauth/authorize?request_id=req_1',
        expires_at: '2026-11-15T10:05:00Z'
      })
    )
    const api = new TeamApi({ fetch: fetchMock, now: () => Date.parse('2026-11-15T10:00:00Z') })
    const attempt = await api.registerLoginAttempt({
      serverUrl: SERVER,
      redirectUri: 'http://127.0.0.1:49152/oauth/callback',
      state: 'state-0123456789abcdef',
      codeChallenge: 'challenge',
      installationId: 'installation-1',
      deviceName: 'lab-mac',
      deviceInfo: { hostname: 'lab-mac', platform: 'darwin' }
    })

    expect(attempt.requestId).toBe('req_1')
    expect(attempt.expiresAt).toBe(Date.parse('2026-11-15T10:05:00Z'))
    expect(requestBody(fetchMock)).toMatchObject({
      client_id: 'open-science-desktop',
      redirect_uri: 'http://127.0.0.1:49152/oauth/callback',
      state: 'state-0123456789abcdef',
      code_challenge: 'challenge',
      code_challenge_method: 'S256',
      installation_id: 'installation-1',
      device_name: 'lab-mac',
      device_info: { hostname: 'lab-mac', platform: 'darwin' }
    })
  })

  it('exchanges the code with the exact registered redirect uri', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse(200, {
        access_token: 'at_1',
        token_type: 'Bearer',
        expires_in: 900,
        refresh_token: 'rt_1',
        refresh_expires_in: 2592000,
        session_expires_at: '2026-12-15T10:00:00Z'
      })
    )
    const api = new TeamApi({ fetch: fetchMock, now: () => 1_000 })
    const tokens = await api.exchangeCode({
      serverUrl: SERVER,
      code: 'code_1',
      redirectUri: 'http://127.0.0.1:49152/oauth/callback',
      codeVerifier: 'verifier'
    })
    const body = new URLSearchParams(String((fetchMock.mock.calls[0]![1] as RequestInit).body))
    expect(body.get('grant_type')).toBe('authorization_code')
    expect(body.get('redirect_uri')).toBe('http://127.0.0.1:49152/oauth/callback')
    expect(body.get('code_verifier')).toBe('verifier')
    expect(tokens).toMatchObject({ accessToken: 'at_1', refreshToken: 'rt_1', expiresIn: 900 })
  })

  it('aborts an in-flight token exchange when the login is cancelled', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        })
    )
    const api = new TeamApi({ fetch: fetchMock })
    const controller = new AbortController()
    const pending = expect(
      api.exchangeCode({
        serverUrl: SERVER,
        code: 'code_1',
        redirectUri: 'http://127.0.0.1:49152/oauth/callback',
        codeVerifier: 'verifier',
        signal: controller.signal
      })
    ).rejects.toMatchObject({ code: 'cancelled' })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    controller.abort()
    await pending
  })

  it('preserves the full token endpoint Retry-After beyond the notification poll cap', async () => {
    const api = new TeamApi({
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response('{}', {
          status: 429,
          headers: { 'Retry-After': '600' }
        })
      )
    })
    await expect(api.refreshToken(SERVER, 'rt_old')).rejects.toMatchObject({
      code: 'rate-limited',
      retryAfterMs: 600_000
    })
  })

  it('treats invalid_grant on refresh as an expired sign-in', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        jsonResponse(400, { error: 'invalid_grant', error_description: 'refresh token rotated' })
      )
    const api = new TeamApi({ fetch: fetchMock })
    const error = await api.refreshToken(SERVER, 'rt_old').catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(TeamApiError)
    expect((error as TeamApiError).code).toBe('unauthorized')
  })

  it('does not retry a failed request', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(502, {}))
    const api = new TeamApi({ fetch: fetchMock })
    await expect(api.bootstrap(SERVER, 'at_1')).rejects.toMatchObject({ code: 'server-error' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('maps entitlement failures and the device limit to actionable codes', async () => {
    const cases: Array<[number, unknown, string]> = [
      [403, { error: { code: 'SEAT_REQUIRED' } }, 'seat-required'],
      [403, { error: 'invalid_grant', reason: 'LICENSE_INACTIVE' }, 'license-inactive'],
      [
        409,
        {
          error: 'device limit reached; choose a device to replace',
          details: { device_limit: 2 }
        },
        'device-limit'
      ]
    ]
    for (const [status, body, code] of cases) {
      const api = new TeamApi({
        fetch: vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(status, body))
      })
      await expect(api.bootstrap(SERVER, 'at_1')).rejects.toMatchObject({ code })
    }
  })

  it('parses bootstrap models and keeps only the fields this client uses', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse(200, {
        user: { id: 'usr_1', display_name: 'Researcher', org_id: 'org_1' },
        device: { id: 'dev_1', name: 'Research workstation' },
        models: [
          {
            id: 'research-default',
            name: 'Research Assistant',
            protocol: 'openai',
            protocols: ['openai', 'openai-response'],
            streaming: true,
            enabled: true,
            available: true,
            capabilities: {
              reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
              modalities: { input: ['text', 'image'] },
              limit: { context: 1_000_000, output: 64_000 }
            },
            pricing: {
              display_multiplier: 1.09,
              free: false,
              input_points_per_1m: 1000
            },
            upstream_model: 'must-not-be-used'
          },
          { id: 'free', pricing: { display_multiplier: 0, free: true } },
          { id: 'invalid-pricing', pricing: { display_multiplier: -1 } },
          { id: 'legacy' },
          {
            id: 'canonical',
            protocol: 'anthropic',
            protocols: ['chat-completions', 'responses', 'messages', 'gemini', 'future']
          },
          { id: 'invalid-protocol', protocol: 42 },
          { id: 'invalid-protocols', protocols: 'openai' }
        ],
        default_model_id: 'research-default',
        model_base_url: '/v1'
      })
    )
    const api = new TeamApi({ fetch: fetchMock })
    const bootstrap = await api.bootstrap(SERVER, 'at_1')
    expect(bootstrap.user).toMatchObject({ id: 'usr_1', display_name: 'Researcher' })
    expect(bootstrap.models[0]).toMatchObject({
      id: 'research-default',
      protocols: ['chat-completions', 'responses'],
      capabilities: {
        reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
        modalities: { input: ['text', 'image'] },
        limit: { context: 1_000_000, output: 64_000 }
      }
    })
    expect(bootstrap.models[0]).not.toHaveProperty('upstream_model')
    expect(bootstrap.models[0]?.pricing).toEqual({ multiplier: 1.09, free: false })
    expect(bootstrap.models.slice(1)).toEqual([
      { id: 'free', protocols: ['chat-completions'], pricing: { multiplier: 0, free: true } },
      { id: 'invalid-pricing', protocols: ['chat-completions'] },
      { id: 'legacy', protocols: ['chat-completions'] },
      {
        id: 'canonical',
        protocols: ['chat-completions', 'responses', 'messages', 'gemini', 'future']
      },
      { id: 'invalid-protocol', protocols: [] },
      { id: 'invalid-protocols', protocols: [] }
    ])
  })

  it.each(['', '  '])('rejects bootstrap with an empty user ID %j', async (id) => {
    const api = new TeamApi({
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        jsonResponse(200, {
          user: { id, display_name: 'Researcher' },
          device: { id: 'dev_1' }
        })
      )
    })

    await expect(api.bootstrap(SERVER, 'at_1')).rejects.toMatchObject({ code: 'invalid-response' })
  })

  it('reads the authenticated points snapshot without exposing the token', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse(200, {
        scale: 1000,
        org_wallet: { balance_mp: 850_000, total_granted_mp: 1_000_000, total_used_mp: 150_000 },
        member_allowance: {
          unlimited: false,
          limit_mp: 200_000,
          used_mp: 45_000,
          remaining_mp: 155_000,
          reset_period: 'monthly',
          period_started_at: '2026-11-01T00:00:00+08:00',
          period_ends_at: '2026-12-01T00:00:00+08:00'
        },
        effective: { remaining_mp: 155_000, limited_by: 'member' },
        fetched_at: '2026-11-24T12:00:00Z'
      })
    )
    const api = new TeamApi({ fetch: fetchMock })
    const usage = await api.usage(SERVER, 'at_1')
    expect(usage).toEqual({
      organizationBalance: 850,
      memberAllowance: { limit: 200, remaining: 155 },
      availablePoints: 155
    })
    const call = fetchMock.mock.calls[0]!
    expect(String(call[0])).toBe(`${SERVER}/api/me/usage`)
    expect((call[1] as RequestInit).headers).toMatchObject({ authorization: 'Bearer at_1' })
    expect(JSON.stringify(usage)).not.toContain('at_1')
  })

  it('probes only a real Team service identity', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(200, { service: 'open-science-lab', protocol_version: '1' })
      )
      .mockResolvedValueOnce(jsonResponse(200, { service: 'some-other-service' }))
    const api = new TeamApi({ fetch: fetchMock })
    await expect(api.clientBootstrap(SERVER)).resolves.toBeUndefined()
    await expect(api.clientBootstrap(SERVER)).rejects.toMatchObject({ code: 'invalid-response' })
  })

  it('reads the billed amount for exactly one settled request, including zero', async () => {
    const requestId = 'req_abcdefghijklmnop'
    const record = { id: requestId, status: 'settled', billed_mp: 2385, needs_reconcile: false }
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(200, { record }))
      .mockResolvedValueOnce(jsonResponse(200, { record: { ...record, billed_mp: 0 } }))
      .mockResolvedValueOnce(jsonResponse(200, { record: { ...record, needs_reconcile: true } }))
      .mockResolvedValueOnce(jsonResponse(200, { record: { ...record, id: 'req_other' } }))
      .mockResolvedValueOnce(jsonResponse(404, { error: { code: 'MODEL_REQUEST_NOT_FOUND' } }))
    const api = new TeamApi({ fetch: fetchMock })
    await expect(api.callMilliPoints(SERVER, 'at_1', requestId)).resolves.toBe(2385)
    await expect(api.callMilliPoints(SERVER, 'at_1', requestId)).resolves.toBe(0)
    await expect(api.callMilliPoints(SERVER, 'at_1', requestId)).resolves.toBeUndefined()
    await expect(api.callMilliPoints(SERVER, 'at_1', requestId)).resolves.toBeUndefined()
    await expect(api.callMilliPoints(SERVER, 'at_1', requestId)).resolves.toBeUndefined()
    await expect(api.callMilliPoints(SERVER, 'at_1', '../usage')).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(5)
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`${SERVER}/api/me/usage/records/${requestId}`)
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({ authorization: 'Bearer at_1' })
  })

  it('fails fast with a timeout instead of hanging', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError'))
          )
        })
    )
    const api = new TeamApi({ fetch: fetchMock })
    const pending = api.bootstrap(SERVER, 'at_1').catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(9_000)
    const error = await pending
    expect(error).toBeInstanceOf(TeamApiError)
    expect((error as TeamApiError).code).toBe('timeout')
  })

  it('calls organization cases list, detail, and download endpoints and preserves 503 storage reason', async () => {
    const item = {
      id: 'case_1',
      name: 'RNA workflow',
      code: '7Q2M9X4B',
      description: 'Desc',
      size_bytes: 512,
      sha256: 'a'.repeat(64),
      created_at: '2026-11-17T00:00:00Z',
      owner: { id: 'usr_1', display_name: 'Alice' },
      can_delete: false,
      summary: {
        schema_version: 1,
        features: ['content-dedupe'],
        file_count: 2,
        total_bytes: 512,
        excluded_files: 0,
        omission_count: 0,
        omissions: []
      }
    }
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ items: [item], total: 1, page: 2, page_size: 20 }), {
          status: 200
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ case: { ...item, original_filename: 'workflow.science' } }), {
          status: 200
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            url: 'https://storage.example.test/workflow.science',
            expires_at: '2026-11-17T00:05:00Z',
            size_bytes: 512,
            sha256: 'A'.repeat(64),
            name: 'RNA workflow',
            code: '7Q2M9X4B'
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'STORAGE_NOT_CONFIGURED' } }), {
          status: 503
        })
      )

    const api = new TeamApi({ fetch: fetchMock })
    const listPage = await api.listCases('https://lab.example.com', 'tok-1', {
      q: '7Q2M9X4B',
      page: 2,
      pageSize: 20
    })
    expect(listPage.items).toHaveLength(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'https://lab.example.com/api/cases?q=7Q2M9X4B&page=2&page_size=20'
    )

    const detail = await api.getCase('https://lab.example.com', 'tok-1', 'case_1')
    expect(detail.original_filename).toBe('workflow.science')

    const ticket = await api.getCaseDownload('https://lab.example.com', 'tok-1', 'case_1')
    expect(ticket.sha256).toBe('a'.repeat(64))

    await expect(api.listCases('https://lab.example.com', 'tok-1')).rejects.toMatchObject({
      status: 503,
      reason: 'STORAGE_NOT_CONFIGURED'
    })
    await expect(api.getCase('https://lab.example.com', 'tok-1', '../bad')).rejects.toMatchObject({
      code: 'invalid-response'
    })
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('enforces credentials omit, redirect error, and rejects fetch redirect TypeErrors as server-error', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('redirect mode is set to error'))
    const api = new TeamApi({ fetch: fetchMock })
    await expect(api.listCases(SERVER, 'tok-1')).rejects.toMatchObject({ code: 'server-error' })
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      credentials: 'omit',
      redirect: 'error'
    })
  })

  it('streams a .science package via POST /api/cases with progress and parses the created case', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lab-api-upload-'))
    const archivePath = join(dir, 'sample.science')
    const payload = Buffer.from('PK\x03\x04-synthetic-science-archive-bytes')
    writeFileSync(archivePath, payload)

    try {
      const created = {
        id: 'case_upload_1',
        name: 'Uploaded Experiment',
        code: '9A2B3C4D',
        description: 'Key workflow notes',
        size_bytes: payload.byteLength,
        sha256: 'b'.repeat(64),
        created_at: '2026-11-18T00:00:00Z',
        owner: { id: 'usr_1', display_name: 'Alice' },
        can_delete: true,
        original_filename: 'experiment-2026-11-18.science',
        summary: {
          schema_version: 1,
          features: [],
          file_count: 1,
          total_bytes: payload.byteLength,
          excluded_files: 0,
          omission_count: 0,
          omissions: []
        }
      }

      let capturedRaw = ''
      const capturedHeaders: Record<string, string> = {}
      const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
        const headers = new Headers(init?.headers)
        headers.forEach((value, key) => {
          capturedHeaders[key] = value
        })
        capturedRaw = Buffer.from(
          await new Response(init?.body as BodyInit).arrayBuffer()
        ).toString('utf8')
        return jsonResponse(201, { case: created })
      })

      const progressEvents: Array<[number, number]> = []
      const api = new TeamApi({ fetch: fetchMock })
      const result = await api.uploadCase(SERVER, 'tok-upload', {
        archivePath,
        filename: 'experiment-2026-11-18.science',
        name: '  Uploaded Experiment  ',
        description: '  Key workflow notes  ',
        clientUploadId: 'upload-12345678',
        onProgress: (completed, total) => progressEvents.push([completed, total])
      })

      expect(result).toMatchObject({
        id: 'case_upload_1',
        name: 'Uploaded Experiment',
        code: '9A2B3C4D',
        description: 'Key workflow notes',
        original_filename: 'experiment-2026-11-18.science'
      })
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`${SERVER}/api/cases`)
      expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
        method: 'POST',
        credentials: 'omit',
        redirect: 'error',
        duplex: 'half'
      })
      expect(capturedHeaders.authorization).toBe('Bearer tok-upload')
      expect(capturedHeaders['content-type']).toMatch(
        /^multipart\/form-data; boundary=----OpenScienceBoundary/
      )
      expect(capturedRaw).toContain('name="name"\r\n\r\nUploaded Experiment\r\n')
      expect(capturedRaw).toContain('name="description"\r\n\r\nKey workflow notes\r\n')
      expect(capturedRaw).toContain('name="client_upload_id"\r\n\r\nupload-12345678\r\n')
      expect(capturedRaw).toContain(
        'name="file"; filename="experiment-2026-11-18.science"\r\nContent-Type: application/octet-stream\r\n\r\nPK\x03\x04-synthetic-science-archive-bytes\r\n'
      )
      expect(progressEvents[0]).toEqual([0, payload.byteLength])
      expect(progressEvents.at(-1)).toEqual([payload.byteLength, payload.byteLength])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('validates upload inputs locally and preserves Team HTTP failure codes on uploadCase', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lab-api-upload-err-'))
    const archivePath = join(dir, 'empty.science')
    const validPath = join(dir, 'valid.science')
    writeFileSync(archivePath, Buffer.alloc(0))
    writeFileSync(validPath, Buffer.from('valid-bytes'))

    try {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse(409, { error: { code: 'UPLOAD_IN_PROGRESS' } }))
        .mockResolvedValueOnce(jsonResponse(413, { error: { code: 'PACKAGE_TOO_LARGE' } }))
        .mockResolvedValueOnce(jsonResponse(408, { error: { code: 'UPLOAD_TIMEOUT' } }))
        .mockResolvedValueOnce(jsonResponse(401, { error: { code: 'SESSION_INVALID' } }))

      const api = new TeamApi({ fetch: fetchMock })

      await expect(
        api.uploadCase(SERVER, 'tok', {
          archivePath: validPath,
          filename: 'a.science',
          name: 'Valid',
          clientUploadId: 'bad id!'
        })
      ).rejects.toMatchObject({ code: 'invalid-response' })

      await expect(
        api.uploadCase(SERVER, 'tok', {
          archivePath,
          filename: 'empty.science',
          name: 'Valid',
          clientUploadId: 'upload-12345678'
        })
      ).rejects.toMatchObject({ status: 400, reason: 'PACKAGE_INVALID' })

      expect(fetchMock).not.toHaveBeenCalled()

      await expect(
        api.uploadCase(SERVER, 'tok', {
          archivePath: validPath,
          filename: 'valid.science',
          name: 'Valid',
          clientUploadId: 'upload-12345678'
        })
      ).rejects.toMatchObject({ status: 409, reason: 'UPLOAD_IN_PROGRESS' })

      await expect(
        api.uploadCase(SERVER, 'tok', {
          archivePath: validPath,
          filename: 'valid.science',
          name: 'Valid',
          clientUploadId: 'upload-12345679'
        })
      ).rejects.toMatchObject({ status: 413, reason: 'PACKAGE_TOO_LARGE' })

      await expect(
        api.uploadCase(SERVER, 'tok', {
          archivePath: validPath,
          filename: 'valid.science',
          name: 'Valid',
          clientUploadId: 'upload-12345680'
        })
      ).rejects.toMatchObject({ code: 'timeout', status: 408, reason: 'UPLOAD_TIMEOUT' })

      await expect(
        api.uploadCase(SERVER, 'tok', {
          archivePath: validPath,
          filename: 'valid.science',
          name: 'Valid',
          clientUploadId: 'upload-12345681'
        })
      ).rejects.toMatchObject({ code: 'unauthorized', status: 401 })

      const aborted = new AbortController()
      aborted.abort()
      await expect(
        api.uploadCase(
          SERVER,
          'tok',
          {
            archivePath: validPath,
            filename: 'valid.science',
            name: 'Valid',
            clientUploadId: 'upload-12345682'
          },
          aborted.signal
        )
      ).rejects.toMatchObject({ code: 'cancelled' })

      const midController = new AbortController()
      fetchMock.mockImplementationOnce(async (_url, init) => {
        const reader = (init?.body as ReadableStream<Uint8Array>).getReader()
        await reader.read()
        midController.abort()
        await reader.read().catch(() => undefined)
        throw new DOMException('Aborted', 'AbortError')
      })
      await expect(
        api.uploadCase(
          SERVER,
          'tok',
          {
            archivePath: validPath,
            filename: 'valid.science',
            name: 'Valid',
            clientUploadId: 'upload-12345683'
          },
          midController.signal
        )
      ).rejects.toMatchObject({ code: 'cancelled' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Team Skill endpoints', () => {
  it('sends bearer-authenticated list, dictionary and lookup requests', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse(200, {}))
    const api = new TeamApi({ fetch: fetchMock })
    const signal = new AbortController().signal
    await api.teamSkill(
      SERVER,
      'lab-token',
      { kind: 'list', filters: { q: 'ABCD1234', category: 'Local category', page: 2 } },
      signal
    )
    await api.teamSkill(SERVER, 'lab-token', { kind: 'categories' }, signal)
    await api.teamSkill(SERVER, 'lab-token', { kind: 'lookup', ids: ['skl_1'] }, signal)
    expect(fetchMock.mock.calls.map(([url]) => String(url).replace(SERVER, ''))).toEqual([
      '/api/skills?q=ABCD1234&category=Local+category&page=2',
      '/api/dictionaries/skill_category',
      '/api/skills/lookup'
    ])
    expect(requestBody(fetchMock, 2)).toEqual({ ids: ['skl_1'] })
    for (const [, init] of fetchMock.mock.calls) {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer lab-token')
      expect(init).toMatchObject({ credentials: 'omit', redirect: 'error' })
    }
  })

  it('streams the reviewed bytes in a version-conditional multipart update and reports progress', async () => {
    const archive = new TextEncoder().encode('fixture bytes')
    const onProgress = vi.fn()
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      expect(url).toBe(SERVER + '/api/skills/skl_example')
      expect(init?.method).toBe('PUT')
      const fields = await new Response(init?.body, { headers: init?.headers }).formData()
      expect(fields.has('category')).toBe(false)
      expect(fields.get('expected_version')).toBe('2.1.0')
      expect(fields.get('description')).toBe('')
      expect(await (fields.get('file') as File).text()).toBe('fixture bytes')
      return jsonResponse(200, { skill: {} })
    })
    const api = new TeamApi({ fetch: fetchMock })
    await api.teamSkill(
      SERVER,
      'lab-token',
      {
        kind: 'publish',
        id: 'skl_example',
        fields: { expected_version: '2.1.0', description: '' },
        archive,
        onProgress
      },
      new AbortController().signal
    )
    expect(onProgress).toHaveBeenLastCalledWith(archive.length, archive.length)
  })
})

describe('Team literature API', () => {
  const timestamp = '2026-12-08T01:02:03.123456Z'
  const download = {
    url: 'https://objects.example.test/literature?signature=temporary',
    expires_at: timestamp,
    filename: 'data.json.gz',
    size_bytes: 3,
    sha256: 'a'.repeat(64)
  }
  const attachment = {
    id: 'attachment_001',
    kind: 'fullText',
    title: '',
    filename: 'paper.pdf',
    content_type: 'application/pdf',
    size_bytes: 3,
    sha256: createHash('sha256').update('PDF').digest('hex'),
    page_count: null,
    created_at: timestamp
  }
  const fields = {
    item_id: 'item_001',
    attachment_kind: 'fullText' as const,
    filename: attachment.filename,
    content_type: attachment.content_type,
    sha256: attachment.sha256
  }

  it('authenticates reads, maps list filters including false, and encodes lookups as JSON', async () => {
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(200, { items: [], page: 2, page_size: 100, total: 4 }))
      .mockResolvedValueOnce(jsonResponse(200, { matches: [] }))
      .mockResolvedValueOnce(jsonResponse(200, download))
    const api = new TeamApi({ fetch: network })
    const signal = new AbortController().signal
    await expect(
      api.teamLiterature(
        SERVER,
        'test-token',
        {
          action: 'list',
          query: { collectionId: 'collection_1', q: 'a + b', hasPdf: false, page: 2, pageSize: 100 }
        },
        signal
      )
    ).resolves.toMatchObject({ total: 4 })
    const [url, init] = network.mock.calls[0]
    expect(new URL(String(url)).pathname).toBe('/api/literature/items')
    expect(Object.fromEntries(new URL(String(url)).searchParams)).toEqual({
      q: 'a + b',
      collection_id: 'collection_1',
      has_pdf: 'false',
      page: '2',
      page_size: '100'
    })
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-token')
    expect(init).toMatchObject({ credentials: 'omit', redirect: 'error' })

    const identifiers = [{ scheme: 'doi', value: '10.1234/example' }]
    await api.teamLiterature(SERVER, 'test-token', { action: 'lookup', identifiers }, signal)
    expect(network.mock.calls[1][0]).toBe(SERVER + '/api/literature/items/lookup')
    expect(JSON.parse(String(network.mock.calls[1][1]?.body))).toEqual({ identifiers })
    await expect(
      api.teamLiterature(
        SERVER,
        'test-token',
        {
          action: 'downloadBlob',
          kind: 'journal',
          id: 'journal_001'
        },
        signal
      )
    ).resolves.toEqual(download)
    expect(network.mock.calls[2][0]).toBe(
      SERVER + '/api/literature/downloads?kind=journal&id=journal_001'
    )
  })

  it('parses summary storage breakdown fields and tolerates additive server response fields', async () => {
    const network = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse(200, {
        role: 'org_admin',
        org_name: 'Example Team',
        quota_bytes: 10_000,
        used_bytes: 3_500,
        literature_used_bytes: 2_000,
        cases_used_bytes: 1_500,
        max_attachment_bytes: 1_000,
        active_item_count: 2,
        trash_item_count: 1,
        collections: [],
        journal_datasets: [],
        citation_styles: [],
        future_server_field: 'ignored'
      })
    )
    const api = new TeamApi({ fetch: network })
    const summary = await api.teamLiterature(
      SERVER,
      'test-token',
      { action: 'summary' },
      new AbortController().signal
    )
    expect(summary).toEqual({
      role: 'org_admin',
      org_name: 'Example Team',
      quota_bytes: 10_000,
      used_bytes: 3_500,
      literature_used_bytes: 2_000,
      cases_used_bytes: 1_500,
      max_attachment_bytes: 1_000,
      active_item_count: 2,
      trash_item_count: 1,
      collections: [],
      journal_datasets: [],
      citation_styles: []
    })
  })

  it('sends JSON seconds uploads and streams attachment files with the server multipart fields', async () => {
    const root = mkdtempSync(join(tmpdir(), 'team-literature-api-'))
    try {
      const path = join(root, attachment.filename)
      writeFileSync(path, 'PDF')
      const network = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse(201, { attachment, instant: true }))
        .mockImplementationOnce(async (url, init) => {
          expect(String(url)).toBe(SERVER + '/api/literature/assets')
          expect(init?.body).toBeInstanceOf(ReadableStream)
          const body = await new Response(init?.body, { headers: init?.headers }).formData()
          expect(body.get('kind')).toBe('attachment')
          expect(body.get('item_id')).toBe(fields.item_id)
          expect(body.get('attachment_kind')).toBe(fields.attachment_kind)
          expect(body.get('filename')).toBe(fields.filename)
          expect(body.get('sha256')).toBeNull()
          const upload = body.get('file') as File
          expect(upload.name).toBe(fields.filename)
          expect(await upload.text()).toBe('PDF')
          return jsonResponse(201, { attachment, instant: false })
        })
      const api = new TeamApi({ fetch: network })
      const signal = new AbortController().signal
      await expect(
        api.teamLiterature(
          SERVER,
          'test-token',
          {
            action: 'uploadAttachment',
            fields
          },
          signal
        )
      ).resolves.toMatchObject({ instant: true })
      expect(JSON.parse(String(network.mock.calls[0][1]?.body))).toEqual({
        kind: 'attachment',
        ...fields
      })
      await expect(
        api.teamLiterature(
          SERVER,
          'test-token',
          {
            action: 'uploadAttachment',
            fields,
            file: { path }
          },
          signal
        )
      ).resolves.toMatchObject({ instant: false })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('maps patch mutations and accepts a 204 for deletion', async () => {
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(409, {
          error: { code: 'REVISION_CONFLICT', details: { current_revision: 7 } }
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    const api = new TeamApi({ fetch: network })
    const signal = new AbortController().signal
    await expect(
      api.teamLiterature(
        SERVER,
        'test-token',
        {
          action: 'patchCollection',
          collectionId: 'collection_1',
          expectedRevision: 5,
          parentId: null,
          addItemIds: ['item_001']
        },
        signal
      )
    ).rejects.toMatchObject({
      status: 409,
      reason: 'REVISION_CONFLICT',
      details: { current_revision: 7 }
    })
    expect(JSON.parse(String(network.mock.calls[0][1]?.body))).toEqual({
      expected_revision: 5,
      parent_id: null,
      add_item_ids: ['item_001']
    })
    await expect(
      api.teamLiterature(
        SERVER,
        'test-token',
        {
          action: 'delete',
          itemId: 'item_001',
          permanent: true
        },
        signal
      )
    ).resolves.toEqual({})
    expect(network.mock.calls[1][0]).toBe(SERVER + '/api/literature/items/item_001?permanent=true')
  })

  it.each([
    [409, 'BLOB_NOT_FOUND'],
    [409, 'STYLE_ID_CONFLICT'],
    [409, 'COLLECTION_NAME_CONFLICT'],
    [413, 'STORAGE_QUOTA_EXCEEDED'],
    [413, 'ASSET_TOO_LARGE'],
    [429, 'UPLOAD_BUSY'],
    [403, 'LITERATURE_FORBIDDEN'],
    [503, 'STORAGE_NOT_CONFIGURED']
  ])('preserves %d %s without retrying', async (status, code) => {
    const network = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse(status, { error: { code, message: 'Server failure' } }))
    const api = new TeamApi({ fetch: network })
    await expect(
      api.teamLiterature(
        SERVER,
        'test-token',
        {
          action: 'publishCitationStyle',
          content: '<style />',
          replace: true
        },
        new AbortController().signal
      )
    ).rejects.toMatchObject({ status, reason: code })
    expect(network).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(network.mock.calls[0][1]?.body))).toEqual({
      kind: 'style',
      content: '<style />',
      replace: true
    })
  })

  it('binds loopback HTTP literature download tickets to HTTP loopback team servers', async () => {
    const network = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const signal = new AbortController().signal

    expect(() =>
      fetchTeamLiteratureBlob('http://127.0.0.1:9000/blob', signal, SERVER, network)
    ).toThrow(TeamApiError)
    expect(() =>
      fetchTeamLiteratureBlob('http://localhost:9000/blob', signal, undefined, network)
    ).toThrow(TeamApiError)
    expect(network).not.toHaveBeenCalled()

    await expect(
      fetchTeamLiteratureBlob(
        'http://127.0.0.1:9000/blob',
        signal,
        'http://127.0.0.1:8082',
        network
      )
    ).resolves.toBeInstanceOf(Response)
    await expect(
      fetchTeamLiteratureBlob('https://objects.example.test/blob', signal, SERVER, network)
    ).resolves.toBeInstanceOf(Response)
    expect(network).toHaveBeenCalledTimes(2)
  })
})

describe('Team API notifications and SSE sync', () => {
  const sseStreamResponse = (
    chunks: readonly string[],
    options: { status?: number; contentType?: string } = {}
  ): Response => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk))
        }
        controller.close()
      }
    })
    return new Response(stream, {
      status: options.status ?? 200,
      headers: { 'content-type': options.contentType ?? 'text/event-stream; charset=utf-8' }
    })
  }

  it('sends If-None-Match, handles 304 Not Modified, and parses conditional 200 sync with ETag', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            enabled: true,
            server_time: '2026-12-16T08:00:00Z',
            announcement_revision: '4',
            skills_revision: '2',
            skills_enabled: true
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json', etag: '"rev-4-2"' }
          }
        )
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 304,
          headers: { etag: '"rev-4-2"' }
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 304 }))

    const api = new TeamApi({ fetch: fetchMock })
    const first = await api.syncTeamNotificationsConditional(SERVER, 'tok_1')
    expect(first).toEqual({
      notModified: false,
      etag: '"rev-4-2"',
      sync: {
        enabled: true,
        server_time: '2026-12-16T08:00:00Z',
        announcement_revision: '4',
        skills_revision: '2',
        skills_enabled: true
      }
    })
    expect(
      (fetchMock.mock.calls[0]![1]?.headers as Record<string, string>)['if-none-match']
    ).toBeUndefined()

    const second = await api.syncTeamNotificationsConditional(SERVER, 'tok_1', {
      ifNoneMatch: '"rev-4-2"'
    })
    expect((fetchMock.mock.calls[1]![1]?.headers as Record<string, string>)['if-none-match']).toBe(
      '"rev-4-2"'
    )
    expect(second).toEqual({ notModified: true, etag: '"rev-4-2"' })

    // Missing ETag header on 304 preserves the caller's If-None-Match value.
    const third = await api.syncTeamNotificationsConditional(SERVER, 'tok_1', {
      ifNoneMatch: '"rev-4-2"'
    })
    expect(third).toEqual({ notModified: true, etag: '"rev-4-2"' })
  })

  it('rejects redirects, invalid schemas, and clamps numeric/HTTP-date Retry-After on 429', async () => {
    const nowMs = Date.parse('2026-12-16T08:00:00Z')
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('', { status: 302, headers: { location: 'https://other.example.com' } })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'RATE_LIMITED' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '12' }
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'RATE_LIMITED' } }), {
          status: 429,
          headers: {
            'content-type': 'application/json',
            'retry-after': 'Wed, 16 Dec 2026 08:10:00 GMT'
          }
        })
      )
      .mockResolvedValueOnce(jsonResponse(200, { enabled: true, bad: true }))

    const api = new TeamApi({ fetch: fetchMock, now: () => nowMs })

    await expect(api.syncTeamNotificationsConditional(SERVER, 'tok_1')).rejects.toMatchObject({
      code: 'server-error'
    })
    await expect(api.syncTeamNotificationsConditional(SERVER, 'tok_1')).rejects.toMatchObject({
      code: 'rate-limited',
      status: 429,
      retryAfterMs: 12_000
    })
    // 10 minutes HTTP-date is clamped to the 300_000ms ceiling.
    await expect(api.syncTeamNotificationsConditional(SERVER, 'tok_1')).rejects.toMatchObject({
      code: 'rate-limited',
      status: 429,
      retryAfterMs: 300_000
    })
    await expect(api.syncTeamNotificationsConditional(SERVER, 'tok_1')).rejects.toMatchObject({
      code: 'invalid-response'
    })
  })

  it('parses SSE ready/sync frames across split CRLF chunks and ignores ping comments', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        sseStreamResponse([
          ': ping\r\n\r\n',
          'event: ready\r',
          '\n\r\n',
          'event: sync\ndata: {}\n\n',
          'event: unknown\n\n',
          'event: sync\r\r'
        ])
      )
    const api = new TeamApi({ fetch: fetchMock })
    const onReady = vi.fn()
    const onSync = vi.fn()
    const controller = new AbortController()

    await api.streamTeamNotifications(SERVER, 'tok_1', { onReady, onSync }, controller.signal)
    expect(onReady).toHaveBeenCalledTimes(1)
    expect(onSync).toHaveBeenCalledTimes(2)
  })

  it('rejects non-event-stream SSE responses, 429 Retry-After, and oversized SSE lines while accepting >64 KiB multi-frame chunks', async () => {
    const manyValidFramesChunk = `${': ping\n'.repeat(10_000)}event: sync\n\n`
    expect(manyValidFramesChunk.length).toBeGreaterThan(64 * 1024)

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'RATE_LIMITED' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '30' }
        })
      )
      .mockResolvedValueOnce(sseStreamResponse([manyValidFramesChunk]))
      .mockResolvedValueOnce(sseStreamResponse(['a'.repeat(65 * 1024)]))
      .mockResolvedValueOnce(sseStreamResponse([`${'a'.repeat(65 * 1024)}\n`]))

    const api = new TeamApi({ fetch: fetchMock })
    const handlers = { onReady: vi.fn(), onSync: vi.fn() }
    const signal = new AbortController().signal

    await expect(
      api.streamTeamNotifications(SERVER, 'tok_1', handlers, signal)
    ).rejects.toMatchObject({
      code: 'invalid-response'
    })
    await expect(
      api.streamTeamNotifications(SERVER, 'tok_1', handlers, signal)
    ).rejects.toMatchObject({
      code: 'rate-limited',
      status: 429,
      retryAfterMs: 30_000
    })
    await expect(
      api.streamTeamNotifications(SERVER, 'tok_1', handlers, signal)
    ).resolves.toBeUndefined()
    expect(handlers.onSync).toHaveBeenCalledTimes(1)
    await expect(
      api.streamTeamNotifications(SERVER, 'tok_1', handlers, signal)
    ).rejects.toMatchObject({
      code: 'invalid-response'
    })
    await expect(
      api.streamTeamNotifications(SERVER, 'tok_1', handlers, signal)
    ).rejects.toMatchObject({
      code: 'invalid-response'
    })
  })

  it('times out inactive SSE streams via the watchdog and cancels reader on external abort', async () => {
    vi.useFakeTimers()
    const cancelWatchdog = vi.fn(async () => undefined)
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async (_input, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener(
              'abort',
              () => controller.error(new DOMException('Aborted', 'AbortError')),
              { once: true }
            )
          },
          cancel: cancelWatchdog
        })
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' }
        })
      })
      .mockImplementationOnce(async (_input, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener(
              'abort',
              () => controller.error(new DOMException('Aborted', 'AbortError')),
              { once: true }
            )
          }
        })
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' }
        })
      })

    const api = new TeamApi({ fetch: fetchMock })
    const handlers = { onReady: vi.fn(), onSync: vi.fn() }

    const timeoutPromise = api
      .streamTeamNotifications(SERVER, 'tok_1', handlers, new AbortController().signal)
      .catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(65_001)
    await expect(timeoutPromise).resolves.toMatchObject({ code: 'timeout' })

    const abortController = new AbortController()
    const abortPromise = api
      .streamTeamNotifications(SERVER, 'tok_1', handlers, abortController.signal)
      .catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)
    abortController.abort()
    await expect(abortPromise).resolves.toMatchObject({ code: 'cancelled' })
  })

  it('encodes announcement queries, ids, and read mutations and surfaces 409/404 reasons', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(200, {
          announcement_revision: '5',
          server_time: '2026-12-16T08:00:00Z',
          unread_count: 1,
          next_expiry_at: null,
          next_cursor: 'cur_2',
          items: [
            {
              id: 'ann/1',
              kind: 'announcement',
              title: 'Notice',
              priority: 'important',
              publisher: 'Admin',
              published_at: '2026-12-16T08:00:00Z',
              expires_at: null,
              read_at: null
            }
          ]
        })
      )
      .mockResolvedValueOnce(
        jsonResponse(409, { error: { code: 'ANNOUNCEMENT_LIST_CHANGED', message: 'Stale cursor' } })
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          id: 'ann/1',
          kind: 'announcement',
          title: 'Notice',
          body: 'Hello',
          priority: 'important',
          publisher: 'Admin',
          published_at: '2026-12-16T08:00:00Z',
          expires_at: null,
          read_at: null
        })
      )
      .mockResolvedValueOnce(jsonResponse(200, { id: 'ann/1', read_at: '2026-12-16T08:01:00Z' }))
      .mockResolvedValueOnce(
        jsonResponse(404, { error: { code: 'ANNOUNCEMENT_NOT_FOUND', message: 'Gone' } })
      )

    const api = new TeamApi({ fetch: fetchMock })
    const page = await api.listTeamAnnouncements(SERVER, 'tok_1', { limit: 20, cursor: 'cur_1' })
    expect(fetchMock.mock.calls[0]![0]).toBe(`${SERVER}/api/me/announcements?limit=20&cursor=cur_1`)
    expect(page.items).toHaveLength(1)

    await expect(
      api.listTeamAnnouncements(SERVER, 'tok_1', { cursor: 'stale' })
    ).rejects.toMatchObject({ status: 409, reason: 'ANNOUNCEMENT_LIST_CHANGED' })

    const detail = await api.getTeamAnnouncement(SERVER, 'tok_1', 'ann/1')
    expect(fetchMock.mock.calls[2]![0]).toBe(`${SERVER}/api/me/announcements/ann%2F1`)
    expect(detail.body).toBe('Hello')

    const read = await api.markTeamAnnouncementRead(SERVER, 'tok_1', 'ann/1')
    expect(fetchMock.mock.calls[3]![0]).toBe(`${SERVER}/api/me/announcements/ann%2F1/read`)
    expect(fetchMock.mock.calls[3]![1]?.method).toBe('PUT')
    expect(read.read_at).toBe('2026-12-16T08:01:00Z')

    await expect(api.getTeamAnnouncement(SERVER, 'tok_1', 'missing')).rejects.toMatchObject({
      status: 404,
      reason: 'ANNOUNCEMENT_NOT_FOUND'
    })
  })
})
