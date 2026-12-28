// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { i18next } from '@/i18n'
import { SpeechServicesPanel } from './SpeechModelSettings'

if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = (): void => undefined

beforeEach(async () => {
  await i18next.changeLanguage('en')
  vi.stubGlobal('api', {
    settings: { getSpeechModels: vi.fn(async () => ({ services: [], revision: 'initial' })) }
  })
  render(
    <SpeechServicesPanel
      view={{ kind: 'speech-service-create', vendorId: 'minimax' }}
      navigate={vi.fn()}
    />
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('starts without warnings and adds distinct presets without requiring a custom ID', async () => {
  const model = await screen.findByLabelText('Model')
  expect(model.textContent).toContain('speech-2.8-hd')
  expect(screen.queryByText(/Check the service name/)).toBeNull()
  const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
  expect(save.disabled).toBe(true)
  fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'demo-key' } })
  const add = screen.getByRole('button', { name: 'Add voice configuration' })
  fireEvent.click(add)
  fireEvent.click(add)
  expect(screen.getAllByLabelText('Model')[1].textContent).toContain('speech-2.8-turbo')
  expect(screen.queryByLabelText('Custom voice ID')).toBeNull()
  expect(save.disabled).toBe(false)
})

it('blocks saving duplicate choices but keeps individual previews available', async () => {
  const name = await screen.findByLabelText<HTMLInputElement>('Service name')
  expect(name.value).toBe('')
  fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'demo-key' } })
  fireEvent.click(screen.getByText('Add voice configuration'))
  const save = screen.getByText<HTMLButtonElement>('Save')
  expect(save.disabled).toBe(false)
  fireEvent.click(screen.getAllByLabelText('Model')[1])
  fireEvent.click(await screen.findByRole('option', { name: 'speech-2.8-hd' }))
  expect(save.disabled).toBe(true)
  expect(screen.getByRole('alert').textContent).toContain(
    'This model, voice and language combination is already in use.'
  )
  expect(
    screen.getAllByText<HTMLButtonElement>('Test voice').every((button) => !button.disabled)
  ).toBe(true)
  fireEvent.click(screen.getAllByLabelText('Voice language')[1])
  fireEvent.click(await screen.findByRole('option', { name: 'Chinese' }))
  expect(save.disabled).toBe(false)
  expect(screen.queryByRole('alert')).toBeNull()
})

it('replaces a region-only preset and preserves a compatible voice and manual language', async () => {
  const region = await screen.findByLabelText('Region')
  fireEvent.click(screen.getByText('Add voice configuration'))
  const voices = screen.getAllByLabelText('Voice')
  const languages = screen.getAllByLabelText('Voice language')
  fireEvent.click(voices[1])
  fireEvent.click(await screen.findByRole('option', { name: /German_FriendlyMan/ }))
  fireEvent.click(languages[1])
  fireEvent.click(await screen.findByRole('option', { name: 'Chinese' }))
  fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'demo-key' } })
  fireEvent.click(region)
  fireEvent.click(await screen.findByRole('option', { name: 'Global' }))
  expect(voices[0].textContent).toContain('Graceful Lady')
  expect(languages[0].textContent).toContain('English')
  expect(voices[1].textContent).toContain('FriendlyMan')
  expect(languages[1].textContent).toContain('Chinese')
  expect(screen.getByText(/The previous voice is unavailable/)).toBeTruthy()
  expect(screen.queryByLabelText('Custom voice ID')).toBeNull()
  expect(screen.getByLabelText<HTMLInputElement>('API key').value).toBe('')
  expect(screen.getByText<HTMLButtonElement>('Save').disabled).toBe(true)
  fireEvent.click(voices[0])
  fireEvent.click(await screen.findByRole('option', { name: /Japanese_CalmLady/ }))
  expect(screen.queryByText(/The previous voice is unavailable/)).toBeNull()
})

it('reserves a shared voice in a later row before replacing a regional preset', async () => {
  const region = await screen.findByLabelText('Region')
  fireEvent.click(screen.getByText('Add voice configuration'))
  const voices = screen.getAllByLabelText('Voice')
  fireEvent.click(voices[1])
  fireEvent.click(await screen.findByRole('option', { name: /English_Graceful_Lady/ }))
  fireEvent.click(screen.getAllByLabelText('Model')[1])
  fireEvent.click(await screen.findByRole('option', { name: 'speech-2.8-hd' }))
  fireEvent.click(region)
  fireEvent.click(await screen.findByRole('option', { name: 'Global' }))
  fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'new-key' } })
  expect(voices[1].textContent).toContain('Graceful Lady')
  expect(voices[0].getAttribute('aria-invalid')).toBe('true')
  expect(screen.queryByLabelText('Custom voice ID')).toBeNull()
  expect(screen.getByRole('alert').textContent).toContain('Select another voice for this region.')
  const save = screen.getByText<HTMLButtonElement>('Save')
  expect(save.disabled).toBe(true)
  fireEvent.click(voices[0])
  fireEvent.click(await screen.findByRole('option', { name: /French_MaleNarrator/ }))
  expect(save.disabled).toBe(false)
  expect(screen.queryByRole('alert')).toBeNull()
})
