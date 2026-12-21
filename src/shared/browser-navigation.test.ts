import { expect, it } from 'vitest'
import { replayableAddress, type BrowserDocument } from './browser-navigation'
const page = (url: string): BrowserDocument => ({ kind: 'web', url, method: 'GET' })

it('never restores capabilities, callbacks, forms or attachments as GET navigation', () => {
  for (const url of [
    'blob:https://a.org/id',
    'data:text/html,hi',
    'file:///private',
    'open-science-preview://id',
    'https://a:b@a.org/',
    'https://a.org/oauth/callback',
    'https://a.org/login?code=secret',
    'https://a.org/#access_token=secret',
    'https://a.org/a?X-Amz-Signature=secret',
    'https://a.org/?%74oken=foo',
    'http://127.0.0.1:43120/preview/abc/content'
  ]) {
    expect(replayableAddress(page(url))).toBeUndefined()
  }
  expect(replayableAddress({ kind: 'web', url: 'https://a.org/', method: 'POST' })).toBeUndefined()
  expect(replayableAddress(page('https://a.org/paper?q=trial#figure'))).toBe(
    'https://a.org/paper?q=trial#figure'
  )
})
