// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { Alert, type AlertLevel } from '@/components/ui/alert'

afterEach(cleanup)

it('adds a subtle shadow only to filled cards and allows opting out', () => {
  const { container } = render(
    <>
      <Alert title="Default card" />
      <Alert variant="card" shadow={false} title="Flat card" />
      <Alert variant="inline" shadow title="Inline guidance" />
      <Alert variant="page" shadow title="Startup issue" />
    </>
  )
  const raised = container.querySelectorAll('section.shadow-xs')
  expect(raised).toHaveLength(1)
  expect(raised[0].textContent).toBe('Default card')
  expect(screen.getByText('Flat card').closest('.alert-card')).toBeTruthy()
})

it.each<AlertLevel>(['info', 'success', 'warning', 'error'])(
  'supports %s without making passive guidance a live alert',
  (level) => {
    render(
      <Alert
        level={level}
        role="note"
        description={
          <>
            <p>First reason</p>
            <p>Second reason</p>
          </>
        }
      />
    )
    const summary = screen.getByRole('note')
    expect(summary.textContent).toBe('First reasonSecond reason')
    expect(summary.closest('section')?.dataset.alertLevel).toBe(level)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
    expect(summary.querySelector('p p')).toBeNull()
  }
)

it('keeps existing error and contextual callers on the same semantic renderer', () => {
  const { container } = render(
    <>
      <Alert level="info" title="Information" />
      <Alert level="warning" variant="inline" role="note" description={'Warning'} />
      <Alert level="error" title="Failure" />
    </>
  )
  expect([...container.querySelectorAll('section')].map((node) => node.dataset.alertLevel)).toEqual(
    ['info', 'warning', 'error']
  )
})

it('selects unboxed presentation only for contextual notices', () => {
  const { container } = render(
    <>
      <Alert level="error" variant="inline" role="alert" description={<>Local failure</>} />
      <Alert level="warning" variant="inline" description={'Local recovery'} />
      <Alert level="warning" description={'Regional recovery'} />
      <Alert level="warning" variant="page" title="Startup failure" />
    </>
  )
  expect(
    [...container.querySelectorAll('section')].map((node) => node.dataset.alertVariant)
  ).toEqual(['inline', 'inline', 'card', 'page'])
  expect(screen.getByRole('alert').textContent).toBe('Local failure')
  expect(screen.getByRole('alert').getAttribute('aria-atomic')).toBe('true')
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Startup failure')
})
