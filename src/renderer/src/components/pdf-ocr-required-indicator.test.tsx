// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createInitialSettingsState, useSettingsStore } from '@/stores/settings-store'
import { TooltipProvider } from './ui/tooltip'
import { PdfOcrRequiredIndicator } from './pdf-ocr-required-indicator'

afterEach(() => {
  cleanup()
  useSettingsStore.setState(createInitialSettingsState())
  delete (window as unknown as { api?: unknown }).api
})

it('shows the OCR warning only while the component is unavailable and opens Model settings', async () => {
  const openSettingsToPanel = vi.fn()
  useSettingsStore.setState({ openSettingsToPanel })
  window.api = {
    localModels: {
      getSnapshot: vi.fn().mockResolvedValue({ availability: 'notInstalled' })
    }
  } as never

  render(
    <TooltipProvider>
      <PdfOcrRequiredIndicator required />
    </TooltipProvider>
  )

  const button = await waitFor(() => screen.getByRole('button'))
  expect(button.getAttribute('aria-label')).toContain('Install OCR component')
  fireEvent.click(button)
  expect(openSettingsToPanel).toHaveBeenCalledExactlyOnceWith('model')
})

it('does not render after OCR is ready', async () => {
  window.api = {
    localModels: {
      getSnapshot: vi.fn().mockResolvedValue({ availability: 'ready' })
    }
  } as never

  render(
    <TooltipProvider>
      <PdfOcrRequiredIndicator required />
    </TooltipProvider>
  )

  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(screen.queryByRole('button')).toBeNull()
})
