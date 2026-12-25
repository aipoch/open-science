import type { Locator, Page } from '@playwright/test'

export const sourceScroll = (code: Locator, distance = 0): Promise<number> =>
  code.evaluate((node, amount) => {
    for (let p: HTMLElement | null = node as HTMLElement; p; p = p.parentElement) {
      if (p.scrollHeight > p.clientHeight && /auto|scroll/.test(getComputedStyle(p).overflowY)) {
        if (amount) p.scrollTop = amount
        return p.scrollTop
      }
    }
    throw Error('Missing source scroller')
  }, distance)

export const browserSurface = (page: Page): Locator =>
  page.locator('webview:visible,[data-hosted-browser][data-ready=true]:visible')

export const guestPage = (page: Page): Page | undefined =>
  page
    .context()
    .pages()
    .find((p) => p.url().startsWith('open-science-preview://app-'))

// Exercise the real host hit target in both engines, including scroll and focus.
export const clickBrowserRow =
  (surface: Locator, x: number) =>
  (y: number): Promise<void> =>
    surface.click({ position: { x, y } })
