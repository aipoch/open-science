// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ClassifiedFailure } from '../../../../shared/failure/contract'
import type { TurnOutcome } from '../../../../shared/session-persistence'
import { TurnOutcomeNotice, type TurnOutcomeActions } from './TurnOutcomeNotice'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('turn outcome notice action ownership', () => {
  let container: HTMLDivElement
  let root: Root
  let actions: TurnOutcomeActions

  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    actions = {
      artifactRetryDisabled: false,
      onRetryArtifact: vi.fn(),
      onReportError: vi.fn(),
      resolveError: (error) => error?.trim() || 'The run failed with no error message.'
    }
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  const render = (
    outcome: Exclude<TurnOutcome, { kind: 'completed' }>,
    promptMessageId = 'historical-prompt'
  ): void => {
    act(() =>
      root.render(
        <TurnOutcomeNotice outcome={outcome} promptMessageId={promptMessageId} actions={actions} />
      )
    )
  }

  it('reports the clicked failed turn even when another failure is current', () => {
    render({
      kind: 'failed',
      settledAt: 1,
      error: 'Historical opaque error: Bearer private-credential',
      failure: { category: 'internal' as const, diagnostics: {} }
    })
    act(() =>
      container.querySelector<HTMLButtonElement>('[aria-label="Report this error"]')?.click()
    )
    expect(actions.onReportError).toHaveBeenCalledExactlyOnceWith(
      'Historical opaque error: Bearer [redacted]'
    )
  })

  it('uses each outcome reportability without borrowing the current turn flag', () => {
    render({
      kind: 'failed',
      settledAt: 1,
      error: 'Provider diagnostic',
      failure: { category: 'service' as const, diagnostics: {} }
    })
    expect(container.querySelector('[aria-label="Report this error"]')).toBeNull()
    render({
      kind: 'failed',
      settledAt: 1,
      error: 'Opaque older failure',
      failure: { category: 'internal' as const, diagnostics: {} }
    })
    expect(container.querySelector('[aria-label="Report this error"]')).not.toBeNull()
  })

  it.each([
    ['internal', 'Request failed'],
    ['service', 'Model provider error']
  ] as const)('keeps the opaque ACP response in Details for category %s', (category, title) => {
    const body = '{"vendor_detail":"stream ended","api_key":"private-value"}'
    render({
      kind: 'failed',
      settledAt: 1,
      failure: {
        category,
        ...(category === 'service' ? { responseMessage: body } : {}),
        diagnostics: { raw: 'Internal error: ' + body }
      }
    })

    expect(container.querySelector('h2')?.textContent).toBe(title)
    expect(container.querySelector('[role="alert"], [role="status"]')?.textContent).not.toContain(
      'stream ended'
    )
    const details = container.querySelector('details')
    expect(details?.open).toBe(false)
    expect(details?.querySelector('pre')?.textContent).toContain('stream ended')
    expect(details?.querySelector('pre')?.textContent).toMatch(/^Info: \{"vendor_detail"/)
    expect(details?.querySelector('pre')?.textContent).not.toContain('Internal error')
    expect(details?.querySelector('pre')?.textContent).not.toContain('-32603')
    expect(container.textContent).not.toContain('private-value')
  })

  it.each([undefined, 'Internal error'])(
    'keeps the saved provider message in Details with raw %s',
    (raw) => {
      render({
        kind: 'failed',
        settledAt: 1,
        failure: {
          category: 'service',
          responseMessage: 'Example service is unavailable',
          diagnostics: { raw, status: 503, provider: 'Example Provider', model: 'example-model' }
        }
      })
      expect(container.querySelector('h2')?.textContent).toBe('Model provider error')
      expect(container.querySelector('[role="status"]')?.textContent).not.toContain(
        'Example service is unavailable'
      )
      expect(container.querySelector('details pre')?.textContent).toContain(
        'Example service is unavailable'
      )
      expect(container.querySelector('details pre')?.textContent).not.toContain('Internal error')
      const summary = container.querySelector('details > summary')
      expect(summary?.textContent).toContain('status: 503')
      expect(summary?.textContent).toContain('provider: Example Provider')
      expect(summary?.textContent).toContain('model: example-model')
      expect(container.querySelector('[data-notice-action="report"]')).toBeNull()
      expect(container.textContent).not.toContain('Report this error')
    }
  )

  it('keeps the configured model context in expanded and copied local diagnostics', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    try {
      render({
        kind: 'failed',
        settledAt: 1,
        failure: {
          category: 'internal',
          reason: 'internal/payload-expired',
          diagnostics: {
            code: 'payload-expired',
            provider: 'Example Provider',
            model: 'example-model',
            raw: 'Transfer expired: Bearer private-credential'
          }
        }
      })

      const details = container.querySelector('details')!
      const summary = details.querySelector('summary')!
      expect(details.open).toBe(false)
      expect(summary.textContent).toContain('code: payload-expired')
      expect(summary.textContent).not.toMatch(/provider:|model:/)
      act(() => summary.click())
      expect(details.open).toBe(true)
      const text = details.querySelector('pre')?.textContent
      expect(text).toContain('provider: Example Provider')
      expect(text).toContain('model: example-model')
      expect(text).toContain('Bearer [redacted]')
      expect(text).not.toContain('private-credential')

      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-notice-action="copy-error"]')!.click()
      )
      expect(writeText).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(text!))
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each<ClassifiedFailure>([
    {
      category: 'configuration',
      reason: 'configuration/billing',
      diagnostics: { protocol: 'chat-completions', status: 402 }
    },
    {
      category: 'input',
      reason: 'input/context-overflow',
      contextOverflowSource: 'provider',
      diagnostics: { protocol: 'responses', code: 'context_length_exceeded', phase: 'response' }
    }
  ])('keeps the model and provider in the summary of $reason', (failure) => {
    render({
      kind: 'failed',
      settledAt: 1,
      failure: {
        ...failure,
        diagnostics: {
          ...failure.diagnostics,
          provider: 'Example Provider',
          model: 'example-model'
        }
      }
    })
    const summary = container.querySelector('details > summary')
    expect(summary?.textContent).toContain('provider: Example Provider')
    expect(summary?.textContent).toContain('model: example-model')
  })

  it('opens model settings for a provider configuration failure while showing its response', () => {
    const openSettings = vi.fn()
    actions.settingsAction = () => ({ label: 'Model settings', onClick: openSettings })
    render({
      kind: 'failed',
      settledAt: 1,
      failure: {
        category: 'configuration',
        reason: 'configuration/model-unavailable',
        responseMessage: 'Example model unavailable',
        diagnostics: { status: 404 }
      }
    })
    expect(container.querySelector('h2')?.textContent).toBe('Model provider error')
    expect(container.textContent).toContain('Example model unavailable')
    expect(container.querySelector('[data-notice-action="report"]')).toBeNull()
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-notice-action="open-provider-settings"]')
        ?.click()
    )
    expect(openSettings).toHaveBeenCalledOnce()
  })

  it('captures the failed prompt for native Artifact publication retry', () => {
    render({
      kind: 'failed',
      settledAt: 1,
      error: 'Detailed native finalization failure',
      recovery: 'retry-artifact-publication'
    })
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Retry Artifact publication"]')
        ?.click()
    )
    expect(actions.onRetryArtifact).toHaveBeenCalledExactlyOnceWith('historical-prompt')
  })

  it.each(['interrupted', 'cancelled'] as const)(
    'leaves %s recovery presentation to the Session',
    (kind) => {
      render(
        kind === 'cancelled'
          ? { kind, settledAt: 1, recovery: 'resume' }
          : { kind, settledAt: 1, cause: 'app-restart', recovery: 'resume' }
      )
      expect(container.textContent).toBe('')
      expect(container.querySelector('[data-slot="turn-outcome-notice"]')).toBeNull()
      expect(container.querySelector('[aria-label="Resume session"]')).toBeNull()
    }
  )

  it('keeps live ordinary terminal-write exhaustion on the global storage surface', () => {
    render(
      { kind: 'interrupted', settledAt: 1, cause: 'terminal-commit-failed', recovery: 'resume' },
      'current-prompt'
    )
    expect(container.textContent).toBe('')
    expect(container.querySelector('[aria-label="Resume session"]')).toBeNull()
  })
})
