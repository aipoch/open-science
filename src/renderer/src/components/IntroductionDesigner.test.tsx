// @vitest-environment jsdom
import { useEffect, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type {
  IntroductionTemplate,
  TemplateCommand,
  TemplateResult
} from '../../../shared/introduction-template'
import { IntroductionDesigner } from './IntroductionDesigner'

vi.mock('@/pages/workspace/previews/PackageIntroductionFrame', () => ({
  PackageIntroductionFrame: ({
    content,
    onPrepared
  }: {
    content: string
    onPrepared?: (ok: boolean) => void
  }) => {
    useEffect(() => onPrepared?.(true), [onPrepared])
    return <div data-testid="managed-preview">{content}</div>
  }
}))

const template: IntroductionTemplate = {
  id: 'research-overview',
  version: '1.0.0',
  title: 'Research overview',
  description: 'A research overview',
  bytes: 0
}

function Harness({ command }: { command: TemplateCommand }): React.JSX.Element {
  const [preview, setPreview] = useState(false)
  return (
    <IntroductionDesigner
      operationId="operation"
      command={command}
      source="<html><body>Original</body></html>"
      resources={[]}
      frame={{ attachmentsKey: 0, onOpenLink: () => undefined }}
      preview={preview}
      renderPreview={(content) => <div data-testid="rendered-preview">{content}</div>}
      editing={false}
      disabled={false}
      onPreview={setPreview}
      onAdopt={vi.fn()}
      onClose={vi.fn()}
      onStart={vi.fn()}
    />
  )
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('switches to the rendered version, opens a large preview, and edits prompts in a popover', async () => {
  const generated = '<html><body>Generated</body></html>'
  const command = vi.fn<TemplateCommand>(async (request): Promise<TemplateResult> => {
    if (request.action === 'list') return { kind: 'catalog', templates: [template] }
    if (request.action === 'generate') return { kind: 'generated', html: generated }
    return { kind: 'error', reason: 'invalid' }
  })
  render(<Harness command={command} />)

  await waitFor(() => expect(command).toHaveBeenCalledWith({ action: 'list' }))
  await screen.findByRole('button', { name: 'Use' })
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Use' })))
  await waitFor(() =>
    expect(screen.getByTestId('rendered-preview').textContent).toContain(generated)
  )
  expect(document.querySelector('pre')).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
  const previewDialog = await screen.findByRole('dialog', { name: /Preview/ })
  expect(within(previewDialog).getByTestId('rendered-preview').textContent).toContain(generated)
  const adjust = within(previewDialog).getByRole('button', { name: 'Adjust prompt' })
  fireEvent.pointerDown(adjust, { button: 0 })
  fireEvent.pointerUp(adjust, { button: 0 })
  fireEvent.click(adjust)
  const prompt = await screen.findByRole('dialog', { name: 'Adjust prompt' })
  const input = within(prompt).getByRole('textbox', { name: 'Describe changes' })
  fireEvent.change(input, { target: { value: 'Keep the summary concise' } })
  await act(async () => fireEvent.click(within(prompt).getByRole('button', { name: 'Regenerate' })))
  expect(command.mock.calls.some(([request]) => request.action === 'generate')).toBe(true)
})

it('explains the idle timeout and lets the author retry without showing source', async () => {
  const command = vi.fn<TemplateCommand>(async (request) => {
    if (request.action === 'list') return { kind: 'catalog', templates: [template] }
    return { kind: 'error', reason: 'timeout' }
  })
  render(<Harness command={command} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Use' }))
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('No output from the agent for 10 minutes. Try again.')
  expect(document.querySelector('pre')).toBeNull()
  expect(screen.getByRole('button', { name: 'Adjust prompt' })).toBeTruthy()
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Regenerate' })))
  const calls = command.mock.calls.filter(([req]) => req.action === 'generate')
  expect(calls).toHaveLength(2)
  expect(calls[0][0]).not.toEqual(calls[1][0])
})
