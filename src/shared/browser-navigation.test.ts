import { applicationOrigin, applicationPartition } from './source-preview'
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
    'https://a.org/?%2574oken=foo',
    'https://a.org/?q=Bearer%20abcdef123',
    'https://a.org/?next=%2Fpage%3Fapi_key%3Dhidden',
    'https://a.org/#/redirect?sessionId=123',
    'https://a.org/download',
    'http://127.0.0.1:43120/preview/abc/content'
  ]) {
    expect(replayableAddress(page(url))).toBeUndefined()
  }
  expect(replayableAddress({ kind: 'web', url: 'https://a.org/', method: 'POST' })).toBeUndefined()
  expect(
    replayableAddress({ kind: 'web', url: 'https://a.org/', method: 'unknown' })
  ).toBeUndefined()
})

it('keeps scientific queries and section fragments replayable', () => {
  for (const part of [
    '?q=tokenization',
    '?q=gene+signature',
    '#session-2',
    '?q=trial#figure',
    '?q=50%25'
  ]) {
    const url = 'https://a.org/paper' + part
    expect(replayableAddress(page(url))).toBe(url)
  }
})

it('fits Windows IndexedDB files under a real Electron profile without sharing app partitions', () => {
  const id = 'f'.repeat(64)
  const partition = applicationPartition(id, 'win32')
  const origin = applicationOrigin(id, 'win32')
  const directory = partition.slice('persist:'.length)
  const database = origin.replace('://', '_') + '_0.indexeddb.leveldb'
  // Length of the affected Windows Electron profile on the acceptance machine.
  const path = 'x'.repeat(82) + '/Partitions/' + directory + '/IndexedDB/' + database
  expect((path + '/MANIFEST-000001').length).toBeLessThan(260)
  expect(partition).not.toBe(applicationPartition(id.slice(0, -1) + 'e', 'win32'))
  expect(applicationPartition(id, 'darwin')).toBe('persist:open-science-app-' + id)
  expect(applicationOrigin(id, 'linux')).toBe('open-science-preview://app-' + id)
})
