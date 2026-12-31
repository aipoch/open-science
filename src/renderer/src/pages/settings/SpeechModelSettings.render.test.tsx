// @vitest-environment jsdom
import { cleanup, render, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { i18next } from '@/i18n'
import { SpeechServicesPanel } from './SpeechModelSettings'
import * as presets from './speech-voice-presets'
import type { SpeechSnapshot } from '../../../../shared/speech-model-settings'
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = (): void => undefined
const test = vi.fn(async () => ({ ok: true, wav: 'AA==' }))
const save = vi.fn(async (): Promise<SpeechSnapshot> => ({ services: [], revision: 'second' }))
const load = vi.fn(async (): Promise<SpeechSnapshot> => ({ services: [], revision: 'initial' }))
const cancel = vi.fn(async () => {})
const navigate = vi.fn()
beforeEach(async () => {
  await i18next.changeLanguage('en')
  vi.clearAllMocks()
  vi.stubGlobal('api', {
    settings: {
      getSpeechModels: load,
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
  render(
    <SpeechServicesPanel
      view={{ kind: 'speech-service-create', vendorId: 'custom' }}
      navigate={navigate}
    />
  )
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
  expect(screen.getByLabelText('Change provider')).toBeTruthy()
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
it('requires a custom service name without warning about an untouched voice', async () => {
  cleanup()
  render(
    <SpeechServicesPanel
      view={{ kind: 'speech-service-create', vendorId: 'custom' }}
      navigate={navigate}
    />
  )
  const name = await screen.findByLabelText<HTMLInputElement>('Service name')
  expect(name.required).toBe(true)
  expect(name.placeholder).toBe('')
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.change(name, { target: { value: 'Local' } })
  fireEvent.change(screen.getByLabelText('Base URL'), {
    target: { value: 'http://127.0.0.1:8888/v1' }
  })
  fireEvent.change(screen.getByLabelText('Model ID'), { target: { value: 'demo' } })
  expect(screen.getByRole('alert').textContent).toContain('Enter a voice ID')
  expect(screen.queryByText(/Check the service name/)).toBeNull()
  fireEvent.change(screen.getByLabelText('Voice ID'), { target: { value: 'voice' } })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByText<HTMLButtonElement>('Save').disabled).toBe(false)
})
it('requires valid unique choices and protects the last model', () => {
  const remove = (): HTMLButtonElement[] =>
    screen.getAllByLabelText<HTMLButtonElement>('Remove voice configuration')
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
  expect(screen.getByRole('alert').textContent).toContain(
    'This model, voice and language combination is already in use.'
  )
  expect(screen.queryByText(/Check the service name/)).toBeNull()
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
  await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce())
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
it('previews only the valid row and keeps its player through unrelated edits', async () => {
  fireEvent.click(screen.getByText('Add voice configuration'))
  const buttons = screen.getAllByText<HTMLButtonElement>('Test voice')
  expect(buttons.map((button) => button.disabled)).toEqual([false, true])
  expect(screen.getByText<HTMLButtonElement>('Save').disabled).toBe(true)
  fireEvent.click(buttons[0])
  const player = await screen.findByLabelText('Preview')
  expect(test).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      service: expect.objectContaining({
        choices: [expect.objectContaining({ modelId: 'demo', voiceId: 'first', language: 'en' })]
      })
    })
  )
  fireEvent.change(screen.getByLabelText('Service name'), { target: { value: 'Renamed' } })
  fireEvent.change(screen.getAllByLabelText('Display name')[0], { target: { value: 'My sample' } })
  fireEvent.change(screen.getAllByLabelText('Voice ID')[1], { target: { value: 'other' } })
  fireEvent.click(screen.getAllByLabelText('Remove voice configuration')[1])
  fireEvent.click(screen.getByText('Add voice configuration'))
  expect(screen.getByLabelText('Preview')).toBe(player)
  expect(URL.revokeObjectURL).not.toHaveBeenCalled()
  expect(test).toHaveBeenCalledOnce()
  fireEvent.click(screen.getAllByLabelText('Remove voice configuration')[0])
  expect(screen.queryByLabelText('Preview')).toBeNull()
  expect(URL.revokeObjectURL).toHaveBeenCalledOnce()
})
it('does not interrupt a pending preview for another row, but cancels it on key changes', () => {
  test.mockImplementationOnce(() => new Promise(() => {}))
  fireEvent.click(screen.getByText('Test voice'))
  fireEvent.click(screen.getByText('Add voice configuration'))
  fireEvent.change(screen.getAllByLabelText('Model ID')[1], { target: { value: 'second' } })
  fireEvent.change(screen.getAllByLabelText('Voice ID')[1], { target: { value: 'second' } })
  expect(screen.getByText<HTMLButtonElement>('Test voice').disabled).toBe(true)
  expect(cancel).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'replacement' } })
  expect(cancel).toHaveBeenCalledOnce()
  expect(
    screen.getAllByText<HTMLButtonElement>('Test voice').every((button) => !button.disabled)
  ).toBe(true)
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
it('lists each model once without exposing endpoint, key suffix or private voice IDs', async () => {
  cleanup()
  const voice = { id: 'a', modelId: 'speech-2.8-hd', voiceId: 'private-voice', language: 'zh' }
  load.mockResolvedValueOnce({
    revision: 'initial',
    services: [
      {
        id: 'mini',
        name: 'MiniMax',
        vendorId: 'minimax',
        configured: false,
        baseUrl: 'https://api.minimax.cn/v1',
        maskedKey: '••••9999',
        choices: [
          voice,
          { ...voice, id: 'b', language: 'en' },
          { ...voice, id: 'c', modelId: 'speech-2.8-turbo', label: 'Narration' }
        ]
      }
    ]
  })
  render(<SpeechServicesPanel view={{ kind: 'speech-services' }} navigate={navigate} />)
  const row = await screen.findByRole('listitem')
  expect(row.dataset.slot).toBe('settings-list-row')
  expect(within(row).getByTitle('speech-2.8-hd · Narration')).toBeTruthy()
  expect(within(row).getByText('Not configured')).toBeTruthy()
  expect(row.textContent).not.toMatch(/minimax\.cn|9999|private-voice/)
  fireEvent.click(within(row).getByRole('button', { name: 'Edit MiniMax' }))
  expect(navigate).toHaveBeenCalledWith({ kind: 'speech-service-edit', serviceId: 'mini' })
  fireEvent.click(screen.getByRole('button', { name: 'Add speech service' }))
  expect(navigate).toHaveBeenCalledWith({ kind: 'speech-service-create' })
})
it('hides fixed MiniMax endpoints from the provider card and region options', async () => {
  cleanup()
  render(
    <SpeechServicesPanel
      view={{ kind: 'speech-service-create', vendorId: 'minimax' }}
      navigate={navigate}
    />
  )
  const provider = await screen.findByRole('group', { name: 'Provider type' })
  expect(provider.textContent).toContain('MiniMax')
  expect(provider.textContent).not.toContain('api.minimax')
  fireEvent.click(screen.getByLabelText('Region'))
  expect(screen.getByRole('option', { name: 'China' })).toBeTruthy()
  expect(screen.getByRole('option', { name: 'Global' })).toBeTruthy()
  expect(screen.queryByText(/api\.minimax\.(cn|io)/)).toBeNull()
})
it('keeps the preset service name empty and uses the vendor label when saving', async () => {
  cleanup()
  render(
    <SpeechServicesPanel
      view={{ kind: 'speech-service-create', vendorId: 'minimax' }}
      navigate={navigate}
    />
  )
  const name = (await screen.findByLabelText('Service name')) as HTMLInputElement
  expect(name.value).toBe('')
  expect(name.placeholder).toBe('MiniMax')
  fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'demo-key' } })
  expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(save).toHaveBeenCalled())
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({ service: expect.objectContaining({ name: 'MiniMax' }) })
  )
})
it('syncs a preset voice language without locking manual language changes', async () => {
  cleanup()
  render(
    <SpeechServicesPanel
      view={{ kind: 'speech-service-create', vendorId: 'minimax' }}
      navigate={navigate}
    />
  )
  const voice = await screen.findByLabelText('Voice')
  const language = await screen.findByLabelText('Voice language')
  fireEvent.click(voice)
  fireEvent.click(screen.getByRole('option', { name: /German_FriendlyMan/ }))
  expect(language.textContent).toContain('German')
  fireEvent.click(language)
  fireEvent.click(screen.getByRole('option', { name: 'Chinese' }))
  expect(language.textContent).toContain('Chinese')
  fireEvent.click(voice)
  fireEvent.click(screen.getByRole('option', { name: /English_Trustworthy_Man/ }))
  expect(language.textContent).toContain('English')
})
it.each(['bailian', 'volcengine'] as const)(
  'keeps the selected language when returning to a multilingual %s preset',
  async (vendorId) => {
    cleanup()
    render(
      <SpeechServicesPanel view={{ kind: 'speech-service-create', vendorId }} navigate={navigate} />
    )
    const voice = await screen.findByLabelText('Voice')
    const language = screen.getByLabelText('Voice language')
    const name = voice.textContent!
    expect(name).not.toContain('Chinese')
    fireEvent.click(language)
    fireEvent.click(await screen.findByRole('option', { name: 'English' }))
    fireEvent.click(voice)
    fireEvent.click(await screen.findByRole('option', { name: 'Custom voice ID' }))
    expect(screen.getByLabelText('Custom voice ID')).toBeTruthy()
    fireEvent.click(voice)
    fireEvent.click(await screen.findByRole('option', { name }))
    expect(language.textContent).toContain('English')
    expect(screen.queryByLabelText('Custom voice ID')).toBeNull()
  }
)
it('offers four Seed TTS 3.0 voice presets with male and female options', async () => {
  cleanup()
  render(
    <SpeechServicesPanel
      view={{ kind: 'speech-service-create', vendorId: 'volcengine' }}
      navigate={navigate}
    />
  )
  const voice = await screen.findByLabelText('Voice')
  fireEvent.click(voice)
  for (const voiceId of [
    'multi_female_tuanzi_v3_uranus_bigtts',
    'multi_female_zhixingnv_v3_uranus_bigtts',
    'multi_male_taocheng_v3_uranus_bigtts',
    'multi_male_m191_v3_uranus_bigtts'
  ]) {
    expect(screen.getByRole('option', { name: voiceId })).toBeTruthy()
  }
})
it('offers the four confirmed Bailian voice presets in Frankfurt', async () => {
  cleanup()
  render(
    <SpeechServicesPanel
      view={{ kind: 'speech-service-create', vendorId: 'bailian' }}
      navigate={navigate}
    />
  )
  const region = await screen.findByLabelText('Region')
  fireEvent.click(region)
  fireEvent.click(await screen.findByRole('option', { name: /^Germany \(Frankfurt\)$/ }))
  const voice = screen.getByLabelText('Voice')
  fireEvent.click(voice)
  for (const voiceId of [
    'longanhuan_v3.1',
    'longanlingxin_v3.1',
    'xunanchuan_v3.1',
    'longanfengyue_v3.1'
  ]) {
    expect(screen.getByRole('option', { name: voiceId })).toBeTruthy()
  }
})
it('switches Bailian regions and uses a placeholder without validating the workspace format', async () => {
  cleanup()
  render(
    <SpeechServicesPanel
      view={{ kind: 'speech-service-create', vendorId: 'bailian' }}
      navigate={navigate}
    />
  )
  const region = await screen.findByLabelText('Region')
  const workspace = screen.getByLabelText<HTMLInputElement>('Workspace ID')
  const key = screen.getByLabelText<HTMLInputElement>('API key')
  expect(workspace.placeholder).toBe('llm-xxxxxxxxxxxxxxxx')
  fireEvent.click(region)
  fireEvent.click(await screen.findByRole('option', { name: /^Singapore$/ }))
  fireEvent.change(workspace, { target: { value: 'any-workspace' } })
  fireEvent.change(key, { target: { value: 'singapore-key' } })
  fireEvent.click(region)
  fireEvent.click(await screen.findByRole('option', { name: /^China \(Beijing\)$/ }))
  expect(workspace.value).toBe('')
  expect(key.value).toBe('')
})
it('limits Bailian Frankfurt to Flash and downgrades an existing Plus choice', async () => {
  cleanup()
  render(
    <SpeechServicesPanel
      view={{ kind: 'speech-service-create', vendorId: 'bailian' }}
      navigate={navigate}
    />
  )
  const region = await screen.findByLabelText('Region')
  const model = screen.getByLabelText('Model')
  fireEvent.click(model)
  fireEvent.click(await screen.findByRole('option', { name: 'qwen-audio-3.1-tts-plus' }))
  fireEvent.click(region)
  fireEvent.click(await screen.findByRole('option', { name: /^Germany \(Frankfurt\)$/ }))
  expect(model.textContent).toContain('Qwen 3.1 Flash')
  expect(model.textContent).not.toContain('Plus')
  expect(screen.getByRole('status').textContent).toContain('previous model is unavailable')
  expect(screen.getByLabelText('Voice').textContent).toContain('longanhuan_v3.1')
})
it('shows the confirmed Bailian voice presets before a Frankfurt workspace is entered', async () => {
  cleanup()
  render(
    <SpeechServicesPanel
      view={{ kind: 'speech-service-create', vendorId: 'bailian' }}
      navigate={navigate}
    />
  )
  const region = await screen.findByLabelText('Region')
  fireEvent.click(region)
  fireEvent.click(await screen.findByRole('option', { name: /^Germany \(Frankfurt\)$/ }))
  expect(screen.getByLabelText('Voice').textContent).toContain('longanhuan_v3.1')
  expect(screen.queryByDisplayValue('Custom voice ID')).toBeNull()
})
it('names a duplicate service conflict instead of showing a generic warning', async () => {
  cleanup()
  load.mockResolvedValueOnce({
    revision: 'initial',
    services: [
      {
        id: 'taken',
        name: 'MiniMax',
        vendorId: 'minimax',
        configured: true,
        baseUrl: 'https://api.minimax.cn/v1',
        choices: [{ id: 'a', modelId: 'speech-2.8-hd', voiceId: 'male-qn-qingse', language: 'zh' }]
      }
    ]
  })
  render(
    <SpeechServicesPanel
      view={{ kind: 'speech-service-create', vendorId: 'minimax' }}
      navigate={navigate}
    />
  )
  fireEvent.change(await screen.findByLabelText('API key'), { target: { value: 'demo-key' } })
  expect((await screen.findByRole('alert')).textContent).toContain(
    'A speech service with this name already exists.'
  )
  expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.change(screen.getByLabelText('Service name'), { target: { value: 'MiniMax Lab' } })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByText<HTMLButtonElement>('Save').disabled).toBe(false)
})
it.each([
  ['https://api.minimax.cn/v1', 24],
  ['https://api.minimax.io/v1', 18]
] as const)('exhausts all defaults for %s and reuses a freed preset', (base, count) => {
  const choices: SpeechSnapshot['services'][number]['choices'] = []
  for (let i = 0; i < count; i++) {
    const next = presets.nextChoiceDefaults(base, choices)
    expect(next.voiceId).not.toBe('')
    choices.push({ id: crypto.randomUUID(), ...next })
  }
  expect(presets.nextChoiceDefaults(base, choices).voiceId).toBe('')
  const first = choices[0]
  choices[0] = { ...first, voiceId: 'account-voice' }
  expect(presets.nextChoiceDefaults(base, choices)).toEqual({
    modelId: first.modelId,
    voiceId: first.voiceId,
    language: first.language
  })
  choices[0] = { ...first, language: 'zh' }
  expect(presets.nextChoiceDefaults(base, choices).voiceId).toBe(first.voiceId)
})
it('explains the exhausted fallback and restores saving after a custom ID is entered', async () => {
  cleanup()
  const serviceId = crypto.randomUUID()
  const baseUrl = 'https://api.minimax.cn/v1'
  load.mockResolvedValueOnce({
    revision: 'initial',
    services: [
      {
        id: serviceId,
        name: 'MiniMax',
        vendorId: 'minimax',
        configured: true,
        maskedKey: '••••1234',
        baseUrl,
        choices: [{ id: crypto.randomUUID(), ...presets.nextChoiceDefaults(baseUrl) }]
      }
    ]
  })
  // Exercise the UI boundary with one row; the complete region catalogs are tested above.
  const defaults = vi
    .spyOn(presets, 'nextChoiceDefaults')
    .mockReturnValue({ modelId: 'speech-2.8-hd', language: 'en', voiceId: '' })
  render(
    <SpeechServicesPanel view={{ kind: 'speech-service-edit', serviceId }} navigate={navigate} />
  )
  await screen.findByText(/All curated voice and model combinations are in use/)
  const submit = screen.getByText<HTMLButtonElement>('Save')
  expect(submit.disabled).toBe(false)
  const add = screen.getByText('Add voice configuration')
  fireEvent.click(add)
  expect(screen.getByRole('alert').textContent).toContain(
    'Enter a voice ID for every configuration'
  )
  expect(screen.queryByText(/Check the service name/)).toBeNull()
  expect(submit.disabled).toBe(true)
  fireEvent.change(screen.getByLabelText('Custom voice ID'), { target: { value: 'account-voice' } })
  expect(submit.disabled).toBe(false)
  expect(screen.queryByRole('alert')).toBeNull()
  defaults.mockRestore()
  fireEvent.click(screen.getAllByLabelText('Remove voice configuration')[0])
  expect(screen.queryByText(/All curated voice and model combinations/)).toBeNull()
  fireEvent.click(add)
  expect(screen.getAllByLabelText('Custom voice ID')).toHaveLength(1)
  expect(screen.getAllByLabelText('Voice').at(-1)?.textContent).toContain('Trustworthy Man')
  expect(submit.disabled).toBe(false)
})
it('keeps deletion errors inside the confirmation and closes it only after success', async () => {
  cleanup()
  const service = {
    id: 'voice-lab',
    name: 'Voice lab',
    baseUrl: 'http://127.0.0.1:8888/v1',
    configured: true,
    choices: [{ id: 'voice', modelId: 'demo', voiceId: 'first', language: 'en' }]
  }
  load.mockResolvedValueOnce({
    services: [service],
    revision: 'initial',
    binding: { serviceId: service.id, choiceId: 'voice' }
  })
  save.mockRejectedValueOnce(new Error('temporarily unavailable'))
  render(<SpeechServicesPanel view={{ kind: 'speech-services' }} navigate={navigate} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
  const dialog = within(await screen.findByRole('alertdialog', { name: 'Delete speech service?' }))
  expect(dialog.getByText(/Voice lab.*Affected voice selections will be reset/)).toBeTruthy()
  fireEvent.click(dialog.getByRole('button', { name: 'Delete' }))
  expect((await dialog.findByRole('alert')).textContent).toContain(
    'Could not update speech settings'
  )
  expect(dialog.getByRole('button', { name: 'Cancel' }).matches(':disabled')).toBe(false)
  fireEvent.click(dialog.getByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  expect(screen.queryByText(service.name)).toBeNull()
  expect(screen.getByText('No model services added')).toBeTruthy()
  expect(save).toHaveBeenCalledTimes(2)
})
