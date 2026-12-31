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

it('shows the OCR warning only while the component is unavailable and opens local OCR settings', async () => {
  const openSettingsToLocalOcr = vi.fn()
  useSettingsStore.setState({ openSettingsToLocalOcr })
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
  expect(button.getAttribute('aria-label')).toContain('Install the local OCR component')
  fireEvent.click(button)
  expect(openSettingsToLocalOcr).toHaveBeenCalledExactlyOnceWith()
})

it('offers a visible install action without requiring a tooltip', async () => {
  const openSettingsToLocalOcr = vi.fn()
  useSettingsStore.setState({ openSettingsToLocalOcr })
  window.api = {
    localModels: {
      getSnapshot: vi.fn().mockResolvedValue({ availability: 'notInstalled' })
    }
  } as never

  render(<PdfOcrRequiredIndicator required display="notice" />)

  const install = await waitFor(() => screen.getByRole('button', { name: 'Install now' }))
  expect(screen.getByText('OCR required')).toBeTruthy()
  const notice = screen.getByRole('status')
  expect(notice.getAttribute('data-slot')).toBe('pdf-ocr-required-notice')
  expect(notice.className).toContain('px-3')
  expect(notice.closest('[data-alert-level]')?.className).toContain('w-full')
  fireEvent.click(install)
  expect(openSettingsToLocalOcr).toHaveBeenCalledExactlyOnceWith()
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
