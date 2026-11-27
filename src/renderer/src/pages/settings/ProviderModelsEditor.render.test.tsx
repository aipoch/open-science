// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CatalogModel } from '@aipoch/providers'

import { ProviderModelsEditor } from './ProviderModelsEditor'
import {
  mergeLocalModels,
  providerModelFormRow,
  providerModelsFromForm,
  type ProviderModelFormRow
} from './provider-model-form'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const syncedCatalog: CatalogModel[] = [
  {
    id: 'openai/gpt-5.4',
    name: 'GPT-5.4',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsImageInput: true,
    supportsVideoInput: true,
    supportsAudioInput: false,
    reasoningEffort: {
      supported: true,
      values: ['minimal', 'low', 'medium', 'high', 'xhigh']
    }
  }
]

describe('ProviderModelsEditor', () => {
  it('shows synced placeholders, expands capabilities, records overrides, and resets back to synced', () => {
    let rows: ProviderModelFormRow[] = [providerModelFormRow({ id: 'openai/gpt-5.4' })]
    const handleChange = vi.fn((next: ProviderModelFormRow[]) => {
      rows = next
      render()
    })
    const render = (): void => {
      act(() => {
        root.render(
          <ProviderModelsEditor
            rows={rows}
            onChange={handleChange}
            syncedCatalog={syncedCatalog}
            showCapabilities
          />
        )
      })
    }

    render()

    const contextInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Context window"]'
    )
    expect(contextInput?.placeholder).toBe('1000000')
    expect(container.textContent).toContain('Synced (Minimal / Low / Medium / High / XHigh)')

    const expandButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Model capabilities"]'
    )
    expect(expandButton).toBeTruthy()
    act(() => expandButton!.click())

    expect(container.textContent).toContain('Synced from provider')
    const maxOutputInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Maximum output tokens"]'
    )
    expect(maxOutputInput?.placeholder).toBe('128000')

    const imageSwitch = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Image input"]'
    )
    const videoSwitch = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Video input"]'
    )
    const audioSwitch = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Audio input"]'
    )
    expect(imageSwitch?.getAttribute('aria-checked')).toBe('true')
    expect(videoSwitch?.getAttribute('aria-checked')).toBe('true')
    expect(audioSwitch?.getAttribute('aria-checked')).toBe('false')

    act(() => audioSwitch!.click())
    expect(rows[0].supportsAudioInput).toBe(true)
    expect(container.textContent).toContain('Manually overridden')
    expect(providerModelsFromForm(rows)).toEqual([
      { id: 'openai/gpt-5.4', supportsAudioInput: true }
    ])

    const resetButton = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.includes('Reset to synced')
    )
    expect(resetButton).toBeTruthy()
    act(() => resetButton!.click())

    expect(rows[0].supportsAudioInput).toBeUndefined()
    expect(container.textContent).toContain('Synced from provider')
    expect(providerModelsFromForm(rows)).toEqual([{ id: 'openai/gpt-5.4' }])
  })

  it('merges refreshed catalog rows without overwriting explicit overrides', () => {
    const existing: ProviderModelFormRow[] = [
      {
        ...providerModelFormRow({ id: 'openai/gpt-5.4', contextWindow: 512_000 }),
        rowId: 'r1'
      },
      {
        ...providerModelFormRow({ id: 'removed/synced' }),
        rowId: 'r2'
      },
      {
        ...providerModelFormRow({ id: 'manual/custom' }),
        rowId: 'r3'
      }
    ]
    const merged = mergeLocalModels(
      existing,
      [
        { id: 'openai/gpt-5.4', contextWindow: 1_000_000 },
        { id: 'new/model', contextWindow: 256_000 }
      ],
      [{ id: 'openai/gpt-5.4' }, { id: 'removed/synced' }]
    )
    expect(merged.map(({ id, contextWindow }) => ({ id, contextWindow }))).toEqual([
      { id: 'openai/gpt-5.4', contextWindow: '512000' },
      { id: 'manual/custom', contextWindow: '' },
      { id: 'new/model', contextWindow: '' }
    ])
  })
})
