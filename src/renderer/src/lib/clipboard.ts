// LAN clients on HTTP have no Clipboard API. Keep the fallback in the
// focused dialog and restore focus even when the browser refuses the copy.
export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      return await navigator.clipboard.writeText(text)
    } catch {
      /* Permission denied. Try the current document's copy command. */
    }
  }
  const focused = document.activeElement
  const area = document.createElement('textarea')
  area.value = text
  area.readOnly = true
  area.style.position = 'fixed'
  area.style.opacity = '0'
  const parent = focused?.closest('[role="dialog"]') ?? document.body
  parent.append(area)
  try {
    area.select()
    if (!document.execCommand?.('copy')) throw Error('Copy unavailable')
  } finally {
    area.remove()
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true })
  }
}
