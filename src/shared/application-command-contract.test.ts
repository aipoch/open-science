import { describe, expect, it } from 'vitest'
import {
  DesktopRuntimeDisconnectedError,
  DesktopRuntimeWriteNotSubmittedError
} from './desktop-runtime-recovery'

import {
  acpSessionAdmissionIpcResult,
  ApplicationCommandError,
  CODEX_SESSION_PROVIDER_MISMATCH,
  toApplicationCommandErrorEnvelope,
  unwrapApplicationCommandOutcome
} from './application-command-contract'

describe('application command contract', () => {
  it.each([new DesktopRuntimeDisconnectedError(), new DesktopRuntimeWriteNotSubmittedError()])(
    'preserves the reviewed connection failure category $code',
    (error) => {
      const envelope = toApplicationCommandErrorEnvelope(error)
      expect(envelope).toEqual({ code: error.code, message: error.message })
      expect(() => unwrapApplicationCommandOutcome({ ok: false, error: envelope })).toThrow(
        expect.objectContaining({ code: error.code })
      )
      expect(envelope).not.toHaveProperty('cause')
    }
  )

  it('preserves only public application command error codes', () => {
    expect(
      toApplicationCommandErrorEnvelope(
        new ApplicationCommandError('invalid-command-arguments', 'Invalid project request.')
      )
    ).toEqual({
      code: 'invalid-command-arguments',
      message: 'Invalid project request.'
    })
    expect(
      toApplicationCommandErrorEnvelope(
        Object.assign(new Error('Database unavailable.'), { code: 'SQLITE_BUSY' })
      )
    ).toEqual({ code: 'command-failed', message: 'Database unavailable.' })
  })

  it('unwraps results and reconstructs typed failures', () => {
    const result = { id: 'project-1' }

    expect(unwrapApplicationCommandOutcome({ ok: true, result })).toBe(result)
    expect(() =>
      unwrapApplicationCommandOutcome({
        ok: false,
        error: { code: 'command-unavailable', message: 'Projects are unavailable.' }
      })
    ).toThrow(
      expect.objectContaining({
        name: 'ApplicationCommandError',
        code: 'command-unavailable',
        message: 'Projects are unavailable.'
      })
    )
    expect(() =>
      unwrapApplicationCommandOutcome({
        ok: false,
        error: { code: 'session-size-limit', message: 'Session is too large.' }
      })
    ).toThrow(expect.objectContaining({ code: 'session-size-limit' }))
  })

  it('fails closed on malformed outcomes', () => {
    expect(() => unwrapApplicationCommandOutcome({ ok: true })).toThrow(
      expect.objectContaining({ code: 'invalid-command-result' })
    )
    expect(() =>
      unwrapApplicationCommandOutcome({
        ok: false,
        error: { code: 'SQLITE_BUSY', message: 'private detail' }
      })
    ).toThrow(expect.objectContaining({ code: 'invalid-command-result' }))
  })
})

// Error parameters must survive transport without becoming arbitrary diagnostic payloads.
it('round-trips a CSL macro name through the public error envelope', () => {
  const error = new ApplicationCommandError('csl-undefined-macro', 'Undefined macro', {
    macro: 'author-原名'
  })
  const envelope = toApplicationCommandErrorEnvelope(error)
  expect(envelope).toEqual({
    code: 'csl-undefined-macro',
    message: 'Undefined macro',
    parameters: { macro: 'author-原名' }
  })
  expect(() =>
    unwrapApplicationCommandOutcome(JSON.parse(JSON.stringify({ ok: false, error: envelope })))
  ).toThrow(expect.objectContaining({ code: error.code, parameters: error.parameters }))
})

it.each([undefined, null, {}, { macro: 42 }, { macro: 'name', privatePath: '/private' }])(
  'rejects malformed CSL parameters: %j',
  (parameters) => {
    expect(() =>
      unwrapApplicationCommandOutcome({
        ok: false,
        error: { code: 'csl-undefined-macro', message: 'Undefined macro', parameters }
      })
    ).toThrow(expect.objectContaining({ code: 'invalid-command-result' }))
  }
)

it('does not forward parameters on unrelated command failures', () => {
  expect(
    toApplicationCommandErrorEnvelope(
      new ApplicationCommandError('command-failed', 'Failed', { macro: 'private' })
    )
  ).toEqual({ code: 'command-failed', message: 'Failed' })
  expect(() =>
    unwrapApplicationCommandOutcome({
      ok: false,
      error: { code: 'command-failed', message: 'Failed', parameters: { macro: 'private' } }
    })
  ).toThrow(expect.objectContaining({ code: 'invalid-command-result' }))
})

// Failure categories must survive both JSON transport and the renderer's typed reconstruction.
it.each([
  'settings-storage-unavailable',
  'settings-invalid',
  'settings-credential-unavailable'
] as const)('round-trips %s without exposing private diagnostics', (code) => {
  const error = Object.assign(new ApplicationCommandError(code, 'Settings could not be loaded.'), {
    cause: new Error('/private/profile/secret')
  })
  const wire = JSON.parse(
    JSON.stringify({ ok: false, error: toApplicationCommandErrorEnvelope(error) })
  )
  expect(wire.error).toEqual({ code, message: 'Settings could not be loaded.' })
  expect(() => unwrapApplicationCommandOutcome(wire)).toThrow(expect.objectContaining({ code }))
})

it('carries a bounded Codex mismatch through the ACP admission envelope', async () => {
  const parameters = {
    savedProvider: 'openai',
    currentProvider: 'open-science-chatgpt-https',
    recoverableTransport: 'auto' as const
  }
  const result = await acpSessionAdmissionIpcResult(async () => {
    throw new ApplicationCommandError(CODEX_SESSION_PROVIDER_MISMATCH, 'Codex mismatch', parameters)
  })

  expect(() => unwrapApplicationCommandOutcome(JSON.parse(JSON.stringify(result)))).toThrow(
    expect.objectContaining({ code: CODEX_SESSION_PROVIDER_MISMATCH, parameters })
  )
})

it.each([
  undefined,
  { savedProvider: 'openai', currentProvider: 'openai' },
  { savedProvider: 'openai', currentProvider: 'https://private.invalid' },
  { savedProvider: 'openai', currentProvider: 'other', recoverableTransport: 'tcp' },
  { savedProvider: 'openai', currentProvider: 'other', privatePath: '/tmp/private' }
])('rejects a malformed Codex mismatch envelope: %j', (parameters) => {
  expect(() =>
    unwrapApplicationCommandOutcome({
      ok: false,
      error: { code: CODEX_SESSION_PROVIDER_MISMATCH, message: 'Codex mismatch', parameters }
    })
  ).toThrow(expect.objectContaining({ code: 'invalid-command-result' }))
})

it.each([
  'literature-metadata-temporarily-unavailable',
  'literature-metadata-lookup-failed'
] as const)('round-trips controlled lookup failures for %s without diagnostic payloads', (code) => {
  const parameters = {
    failures: [{ source: 'europe-pmc', reason: 'service-unavailable' }]
  } as const
  const error = new ApplicationCommandError(code, 'Reference metadata lookup failed.', parameters)
  const envelope = toApplicationCommandErrorEnvelope(error)
  expect(envelope).toEqual({ code, message: error.message, parameters })
  expect(() =>
    unwrapApplicationCommandOutcome(JSON.parse(JSON.stringify({ ok: false, error: envelope })))
  ).toThrow(expect.objectContaining({ code, parameters }))
})

it.each([
  { failures: [] },
  { failures: [{ source: 'crossref', reason: 'network', privateUrl: 'secret' }] },
  { failures: [{ source: 'unknown-provider', reason: 'network' }] },
  { failures: [{ source: 'pubmed', reason: 'private stack trace' }] },
  { failures: Array.from({ length: 4 }, () => ({ source: 'crossref', reason: 'not-found' })) },
  { failures: [{ source: 'arxiv', reason: 'unknown' }], privatePath: '/private' }
])('rejects uncontrolled lookup error parameters: %j', (parameters) => {
  expect(() =>
    unwrapApplicationCommandOutcome({
      ok: false,
      error: {
        code: 'literature-metadata-lookup-failed',
        message: 'Lookup failed.',
        parameters
      }
    })
  ).toThrow(expect.objectContaining({ code: 'invalid-command-result' }))
})
