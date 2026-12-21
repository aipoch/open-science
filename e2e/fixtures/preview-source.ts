import type { Locator } from '@playwright/test'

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
