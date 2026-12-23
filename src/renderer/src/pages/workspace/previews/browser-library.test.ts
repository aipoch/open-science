// @vitest-environment jsdom
import { maintenanceEvent, notifyMaintenance, subscribeMaintenance } from './browser-maintenance'
import { beforeEach, expect, it } from 'vitest'
import { createBrowserTab } from '../../../../../shared/browser-navigation'
import {
  browserLocation,
  recordVisit,
  subscribeBrowserLibrary,
  onlinePlace,
  readBrowserLibrary,
  updateBrowserLibrary,
  rememberClosed,
  readBrowserSession,
  saveBrowserSession,
  filePlace,
  openPlace
} from './browser-library'

const url = 'https://research.example/paper'
it('validates the encoded address before sending a navigation command', () => {
  expect(browserLocation(url + '界'.repeat(1000))).toBeUndefined()
  expect(browserLocation(url + 'a'.repeat(8192 - url.length))).toBeDefined()
})

const tab = (
  method: 'GET' | 'POST' | 'unknown',
  href = url
): import('@/stores/preview-workbench-contract').PreviewSourceItem & {
  browser: ReturnType<typeof createBrowserTab>
} => {
  const browser = createBrowserTab('tab', { kind: 'web', url, method: 'GET' })
  browser.current = { document: { kind: 'web', url: href, method }, title: 'Study' }
  return {
    type: 'source' as const,
    sessionId: 's',
    id: 'tab',
    projectId: 'p',
    title: 'Study',
    url,
    browser
  }
}
beforeEach(() => localStorage.clear())
it('stores only committed and verified GET pages, in this project and device', () => {
  expect(onlinePlace(url, 'Study', 'p', 'POST')).toBeUndefined()
  expect(onlinePlace(url, 'Study', 'p', 'unknown')).toBeUndefined()
  expect(onlinePlace(url, 'Study', 'p', 'GET')?.url).toBe(url)
  for (const item of [
    tab('POST'),
    tab('unknown'),
    tab('GET', url + '?access_token=private'),
    tab('GET', url + '/callback'),
    tab('GET', url + '/download'),
    { ...tab('GET'), browser: undefined }
  ]) {
    saveBrowserSession('p', [item], item.id)
    rememberClosed(item)
    expect(readBrowserSession('p').items).toEqual([])
    expect(readBrowserLibrary().closed).toEqual([])
  }
  saveBrowserSession('p', [tab('GET')], 'tab')
  expect(readBrowserSession('p').items).toMatchObject([{ id: 'tab', url, restored: true }])
  expect(readBrowserSession('other').items).toEqual([])
  updateBrowserLibrary((s) => ({ ...s, restore: false }))
  expect(readBrowserSession('p').items).toEqual([])
})
it('keeps a reopenable file version without a lease, independent from visit history', () => {
  const item = {
    type: 'file' as const,
    format: 'html' as const,
    id: 'lesson',
    source: 'upload' as const,
    path: 'course.html',
    name: 'course.html',
    title: 'Lesson',
    projectId: 'p',
    sessionId: 's',
    managedFileId: 'a',
    selectedVersionId: 'old'
  }
  const file = filePlace(item, 'a'.repeat(64))!
  expect(file).toBeDefined()
  updateBrowserLibrary((s) => ({ ...s, bookmarks: [file], history: [file] }))
  rememberClosed(item)
  updateBrowserLibrary((s) => ({ ...s, history: [] }))
  const library = readBrowserLibrary()
  expect(library.bookmarks).toHaveLength(1)
  expect(openPlace(library.closed[0], 'p')).toMatchObject({
    selectedVersionId: 'old',
    managedFileId: 'a'
  })
  expect(openPlace(library.closed[0], 'other')).toBeUndefined()
  expect(JSON.stringify(library)).not.toContain('open-science-preview:')
})
it('keeps addresses out of session identifiers and drops snapshots when restoration is disabled', () => {
  const first = { ...tab('GET'), id: 'source:https://host.invalid/login?token=private' }
  saveBrowserSession('p', [first], first.id)
  const restored = readBrowserSession('p')
  expect(JSON.stringify(restored)).not.toContain('private')
  expect(restored.items).toHaveLength(1)
  expect(restored.activeItemId).toBe(restored.items[0].id)
  updateBrowserLibrary((s) => ({ ...s, restore: false }))
  updateBrowserLibrary((s) => ({ ...s, restore: true }))
  expect(readBrowserSession('p').items).toHaveLength(0)
})
it('does not keep the path of a visit in the site-data registry or mix projects in suggestions', () => {
  const place = onlinePlace(url, 'Study', 'p', 'GET')!
  recordVisit(place)
  updateBrowserLibrary((s) => ({ ...s, history: [] }))
  expect(readBrowserLibrary().sites[0].url).toBe('https://research.example/')
  expect(JSON.stringify(readBrowserLibrary())).not.toContain('/paper')
})

it('syncs the download mode once across tabs and ignores unrelated storage writes', () => {
  const calls: string[] = []
  const previous = window.api
  window.api = {
    sourcePreview: {
      data: async ({ mode }: { mode: string }) => {
        calls.push(mode)
        return { tabs: [] }
      }
    }
  } as unknown as Window['api']
  const subscriptions = [1, 2, 3].map(() => subscribeBrowserLibrary(() => {}))
  try {
    window.dispatchEvent(new StorageEvent('storage', { key: 'other' }))
    updateBrowserLibrary((s) => ({ ...s, history: [] }))
    updateBrowserLibrary((s) => ({ ...s, download: 'save' }))
    expect(calls).toEqual(['ask', 'save'])
  } finally {
    subscriptions.forEach((stop) => stop())
    window.api = previous
  }
})

it('keeps a login-only site manageable without persisting the callback or title', () => {
  recordVisit(undefined, 'https://paper.test/login?token=secret')
  const library = readBrowserLibrary()
  expect(library.sites.map((s) => s.url)).toEqual(['https://paper.test/'])
  expect(library.history).toEqual([])
  expect(JSON.stringify(library)).not.toContain('secret')
})

it('keeps matching attachment paths in separate imported sessions across visits and reopen', () => {
  const attachment = (sessionId: string) =>
    ({
      type: 'file',
      format: 'html',
      source: 'packageAttachment',
      id: 'p:' + sessionId,
      projectId: 'p',
      sessionId,
      path: 'att_intro:' + 'b'.repeat(64),
      name: 'intro.html',
      title: 'Study'
    }) as const
  const first = filePlace(attachment('a'), 'a'.repeat(64))!
  recordVisit(first)
  updateBrowserLibrary((s) => ({ ...s, bookmarks: [first] }))
  rememberClosed(attachment('a'))
  recordVisit(filePlace(attachment('b'), 'b'.repeat(64)))
  rememberClosed(attachment('b'))
  const { applications, bookmarks, closed, history } = readBrowserLibrary()
  expect(bookmarks[0].file?.sessionId).toBe('a')
  for (const rows of [applications, closed, history])
    expect(rows.map((p) => openPlace(p, 'p')?.sessionId)).toEqual(['b', 'a'])
})

it('delivers one maintenance update per window and detaches subscribers', async () => {
  const events: string[] = []
  const other = new BroadcastChannel(maintenanceEvent)
  const received: string[] = []
  other.onmessage = ({ data }) => {
    received.push(data)
    other.postMessage('ack')
  }
  try {
    const acknowledged = Promise.withResolvers<void>()
    const stop = subscribeMaintenance((id) => {
      events.push(id)
      if (id === 'ack') acknowledged.resolve()
    })
    notifyMaintenance('app')
    await acknowledged.promise
    stop()
    notifyMaintenance('other')
    expect(events).toEqual(['app', 'ack'])
    expect(received).toEqual(['app'])
  } finally {
    other.close()
  }
})
