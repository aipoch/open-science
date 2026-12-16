// @vitest-environment jsdom
import { cleanup, render, fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { i18next } from '@/i18n'
import { SpeechServicesPanel } from './SpeechModelSettings'
const test = vi.fn(async () => ({ ok: true, wav: 'AA==' }))
const save = vi.fn(async () => ({ services: [], revision: 'second' }))
const cancel = vi.fn(async () => {})
const navigate = vi.fn()
beforeEach(async () => {
  await i18next.changeLanguage('en')
  vi.clearAllMocks()
  vi.stubGlobal('api', {
    settings: {
      getSpeechModels: async () => ({ services: [], revision: 'initial' }),
      updateSpeechModels: save,
      testSpeechModel: test,
      cancelSpeechTest: cancel
    }
  })
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = vi.fn(() => 'blob:audio')
      static revokeObjectURL = vi.fn()
    }
  )
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  render(<SpeechServicesPanel view={{ kind: 'speech-service-create' }} navigate={navigate} />)
  for (const [label, value] of [
    ['Service name', 'Voice lab'],
    ['Base URL', 'http://127.0.0.1:8888/v1'],
    ['Model ID', 'demo'],
    ['Voice ID', 'first']
  ])
    fireEvent.change(await screen.findByLabelText(label), { target: { value } })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
it('shares the inline key toggle and clears credentials on a URL change', () => {
  expect(screen.getByRole('group', { name: 'Provider type' }).textContent).toContain(
    'Audio Speech / WAV'
  )
  expect(screen.queryByLabelText('Change provider')).toBeNull()
  const key = screen.getByLabelText<HTMLInputElement>('API key')
  const show = screen.getByLabelText('Show API key')
  expect(show.parentElement).toBe(key.parentElement)
  expect(key.type).toBe('password')
  fireEvent.change(key, { target: { value: 'sample' } })
  fireEvent.click(show)
  expect(key.type).toBe('text')
  expect(show.getAttribute('aria-pressed')).toBe('true')
  fireEvent.change(screen.getByLabelText('Base URL'), {
    target: { value: 'https://example.test/v1' }
  })
  expect(key.type).toBe('password')
  expect(key.value).toBe('')
  expect(key.required).toBe(true)
  expect(screen.getByText<HTMLButtonElement>('Save').disabled).toBe(true)
  expect(screen.getByText<HTMLButtonElement>('Test voice').disabled).toBe(true)
  expect(save).not.toHaveBeenCalled()
})
it('requires valid unique choices and protects the last model', () => {
  const remove = (): HTMLButtonElement[] =>
    screen.getAllByLabelText<HTMLButtonElement>('Remove model')
  const submit = screen.getByText<HTMLButtonElement>('Save')
  expect(remove()[0].disabled).toBe(true)
  fireEvent.click(screen.getByText('Add voice configuration'))
  expect(submit.disabled).toBe(true)
  for (const [label, value] of [
    ['Model ID', 'demo'],
    ['Voice ID', 'first']
  ])
    fireEvent.change(screen.getAllByLabelText(label)[1], { target: { value } })
  expect(submit.disabled).toBe(true)
  expect(screen.getByText(/Check the service name/)).toBeTruthy()
  fireEvent.change(screen.getAllByLabelText('Voice ID')[1], { target: { value: 'second' } })
  expect(submit.disabled).toBe(false)
  fireEvent.click(remove()[1])
  expect(remove()).toHaveLength(1)
  expect(remove()[0].disabled).toBe(true)
  expect(save).not.toHaveBeenCalled()
})
it('plays an ephemeral sample and saves a keyless service separately from binding', async () => {
  fireEvent.click(screen.getByText('Test voice'))
  await screen.findByLabelText('Preview')
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce()
  expect(test).toHaveBeenCalledOnce()
  expect(save).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('Voice ID'), { target: { value: 'second' } })
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:audio')
  fireEvent.click(screen.getByText('Save'))
  await waitFor(() => expect(navigate).toHaveBeenCalledWith({ kind: 'speech-services' }))
  expect(save).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ kind: 'save', key: 'clear', revision: 'initial' })
  )
})
it('reports failed previews inline and clears the warning on edit', async () => {
  test.mockRejectedValueOnce(new Error('offline'))
  fireEvent.click(screen.getByText('Test voice'))
  expect((await screen.findByRole('alert')).textContent).toContain('Speech synthesis failed')
  fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'First' } })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(save).not.toHaveBeenCalled()
})
it('keeps the audio controls available when autoplay is blocked', async () => {
  vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(
    new DOMException('blocked', 'NotAllowedError')
  )
  fireEvent.click(screen.getByText('Test voice'))
  await screen.findByText(/Preview did not start/)
  expect(screen.getByLabelText('Preview').hasAttribute('controls')).toBe(true)
})
it('cancels an in-flight sample on edit without saving a draft', async () => {
  test.mockImplementationOnce(() => new Promise(() => {}))
  fireEvent.click(screen.getByText('Test voice'))
  fireEvent.change(screen.getByLabelText('Voice ID'), { target: { value: 'changed' } })
  expect(cancel).toHaveBeenCalledOnce()
  expect(save).not.toHaveBeenCalled()
})
