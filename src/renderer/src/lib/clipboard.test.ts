// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { copyText } from './clipboard'

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.replaceChildren()
  Reflect.deleteProperty(document, 'execCommand')
})

it.each([true, false])(
  'restores dialog focus after the clipboard fallback returns %s',
  async (copied) => {
    vi.stubGlobal('navigator', {})
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    const button = document.createElement('button')
    dialog.append(button)
    document.body.append(dialog)
    button.focus()
    document.execCommand = vi.fn((command) => {
      expect(command).toBe('copy')
      expect(dialog.querySelector('textarea')?.value).toBe('https://example.org/paper')
      return copied
    })
    const result = copyText('https://example.org/paper')
    if (copied) await expect(result).resolves.toBeUndefined()
    else await expect(result).rejects.toThrow('Copy unavailable')
    expect(document.execCommand).toHaveBeenCalledOnce()
    expect(dialog.querySelector('textarea')).toBeNull()
    expect(document.activeElement).toBe(button)
  }
)
