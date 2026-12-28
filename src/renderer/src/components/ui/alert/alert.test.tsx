// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import { ShieldX } from 'lucide-react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Alert, AlertHelp, AlertSupportLink } from '@/components/ui/alert'

describe.each([false, true])('Alert (page layout: %s)', (fullPage) => {
  afterEach(cleanup)

  it('renders only the sections whose props are provided', () => {
    render(<Alert level="warning" variant={fullPage ? 'page' : 'card'} title="Something broke" />)

    expect(
      screen.getByRole('heading', { name: 'Something broke', level: fullPage ? 1 : 2 })
    ).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('renders every section and wires the callbacks', () => {
    const onQuit = vi.fn()
    const onRetry = vi.fn()
    const onIssue = vi.fn()

    render(
      <Alert
        level="error"
        variant={fullPage ? 'page' : 'card'}
        icon={ShieldX}
        title="Broken"
        description={'More detail'}
        diagnostics={{ mode: 'disclosure', text: 'some_code · 0009_migration' }}

        footer={
          <AlertSupportLink
            label={'Get help'}
            tooltip={'Opens a pre-filled draft'}
            onClick={onIssue}
          />
        }
        actions={{
          primary: { label: 'Retry', onClick: onRetry, disabled: true },
          secondary: { label: 'Quit', onClick: onQuit }
        }}
      >
        <AlertHelp
          whyLabel={'Why this happened'}
          why={'Because reasons'}
          howLabel={'How to fix'}
          how={'Fix it this way'}
        />
      </Alert>
    )

    expect(screen.getByText('Broken')).toBeTruthy()
    expect(screen.getByText('More detail')).toBeTruthy()
    expect(screen.getByText('some_code · 0009_migration')).toBeTruthy()
    expect(screen.getByText('Why this happened')).toBeTruthy()
    expect(screen.getByText('Because reasons')).toBeTruthy()
    expect(screen.getByText('How to fix')).toBeTruthy()
    expect(screen.getByText('Fix it this way')).toBeTruthy()

    const quit = screen.getByRole('button', { name: 'Quit' })
    expect(quit.dataset.variant).toBe('ghost')
    quit.click()
    expect(onQuit).toHaveBeenCalledOnce()

    const retry = screen.getByRole('button', { name: 'Retry' })
    expect(retry.dataset.variant).toBe('default')
    expect(retry).toHaveProperty('disabled', true)
    retry.click()
    expect(onRetry).not.toHaveBeenCalled()

    screen.getByRole('button', { name: /Get help/ }).click()
    expect(onIssue).toHaveBeenCalledOnce()
  })

  it.each([
    ['primary', undefined, 'default'],
    ['primary', 'outline', 'outline'],
    ['secondary', undefined, 'ghost'],
    ['secondary', 'outline', 'outline']
  ] as const)('renders a lone %s action with variant %s as %s', (slot, variant, expected) => {
    render(
      <Alert
        level="warning"
        variant={fullPage ? 'page' : 'card'}
        title="t"
        actions={{ [slot]: { label: 'Retry', variant, onClick: vi.fn() } }}
      />
    )

    expect(screen.getByRole('button').dataset.variant).toBe(expected)
  })

  it('shows a spinner and blocks clicks while a button is loading', () => {
    const onRetry = vi.fn()
    const { container } = render(
      <Alert
        level="warning"
        variant={fullPage ? 'page' : 'card'}
        title="t"
        actions={{ primary: { label: 'Retrying…', onClick: onRetry, loading: true } }}
      />
    )

    const retry = screen.getByRole('button', { name: /Retrying/ })
    expect(retry).toHaveProperty('disabled', true)
    expect(container.querySelector('.animate-spin')).not.toBeNull()
    expect(retry.getAttribute('aria-busy')).toBe('true')
    retry.click()
    expect(onRetry).not.toHaveBeenCalled()
  })
})

describe('contextual notice content', () => {
  afterEach(cleanup)

  it('defaults to an information card and keeps Close available during retry', () => {
    const onDismiss = vi.fn()
    const retry = vi.fn()
    const { container } = render(
      <Alert
        title="Pending"
        actions={{ primary: { label: 'Retry', loading: true, onClick: retry } }}
        onDismiss={onDismiss}
      />
    )
    expect(container.querySelector('section')?.dataset).toMatchObject({
      alertVariant: 'card',
      alertLevel: 'info'
    })
    screen.getByRole('button', { name: 'Retry' }).click()
    screen.getByRole('button', { name: 'Close' }).click()
    expect(retry).not.toHaveBeenCalled()
    expect(onDismiss.mock.calls).toEqual([['user']])
    expect(screen.getByRole('heading', { name: 'Pending' })).toBeTruthy()
  })

  it('places primary recovery before secondary in keyboard order', () => {
    render(
      <Alert
        level="warning"
        title="Installation blocked"
        actions={{
          primary: { label: 'Manage local skills', onClick: vi.fn() },
          secondary: { label: 'Refresh', onClick: vi.fn() }
        }}
      />
    )
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Manage local skills',
      'Refresh'
    ])
  })

  it('keeps diagnostics collapsed and outside the alert while recovery stays available', () => {
    render(
      <Alert
        level="warning"
        role="alert"
        title="Version check failed"
        diagnostics={{ mode: 'disclosure', label: 'Diagnostics', text: 'version_mismatch' }}
        actions={{ primary: { label: 'Retry', onClick: vi.fn() } }}
      />
    )
    const diagnostics = screen.getByText('Diagnostics').closest('details')!
    expect(diagnostics).not.toBeNull()
    expect(diagnostics.open).toBe(false)
    expect(screen.getByText('version_mismatch').closest('[role="alert"]')).toBeNull()
    expect(screen.getByRole('alert').textContent).toContain('Version check failed')
    expect(screen.getByRole('button', { name: 'Retry' }).closest('details')).toBeNull()
  })

  it('associates each recovery choice with its consequence and renders owner content', () => {
    render(
      <Alert
        level="warning"
        title="Tag version updated"
        actions={{
          primary: {
            label: 'Continue editing draft',
            description: 'Save later to replace the latest version.',
            onClick: vi.fn()
          },
          secondary: {
            label: 'Load latest version',
            description: 'Replace the current draft.',
            onClick: vi.fn()
          }
        }}
      >
        <p>Latest saved version: Research</p>
      </Alert>
    )
    expect(screen.getByText('Latest saved version: Research')).toBeTruthy()
    for (const [name, description] of [
      ['Continue editing draft', 'Save later to replace the latest version.'],
      ['Load latest version', 'Replace the current draft.']
    ]) {
      const button = screen.getByRole('button', { name })
      expect(document.getElementById(button.getAttribute('aria-describedby')!)?.textContent).toBe(
        description
      )
    }
  })
})
