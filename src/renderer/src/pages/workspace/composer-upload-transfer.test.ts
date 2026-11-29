// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../../shared/web-caller-location'
import type { UploadedAttachment } from '../../../../shared/uploads'
import { stageComposerFile, type UploadStagingApi } from './composer-upload-transfer'

const attachment: UploadedAttachment = {
  id: 'upload-1',
  sessionId: '.pending',
  name: 'dataset.csv',
  originalName: 'dataset.csv',
  path: '/uploads/dataset.csv',
  mimeType: 'text/csv',
  size: 10
}

const createApi = (overrides: Partial<UploadStagingApi> = {}): UploadStagingApi => ({
  stageLocalFile: vi.fn().mockResolvedValue(null),
  beginTransfer: vi.fn(async (request) => ({
    transferId: request.transferId,
    name: request.name,
    receivedBytes: 0,
    totalBytes: request.size
  })),
  appendTransfer: vi.fn(async (request) => ({
    transferId: request.transferId,
    name: 'dataset.csv',
    receivedBytes: request.offset + request.chunk.byteLength,
    totalBytes: 10
  })),
  getTransferStatus: vi.fn().mockResolvedValue(null),
  finishTransfer: vi.fn().mockResolvedValue(attachment),
  abortTransfer: vi.fn().mockResolvedValue(undefined),
  deleteUpload: vi.fn().mockResolvedValue(undefined),
  onTransferProgress: vi.fn(() => vi.fn()),
  ...overrides
})

describe('stageComposerFile', () => {
  it('prefers the desktop native-path adapter without reading File bytes', async () => {
    const file = new File(['0123456789'], 'dataset.csv', { type: 'text/csv' })
    const arrayBuffer = vi.spyOn(file, 'arrayBuffer')
    const api = createApi({ stageLocalFile: vi.fn().mockResolvedValue(attachment) })

    await expect(
      stageComposerFile(file, api, { transferId: 'transfer-1', name: file.name })
    ).resolves.toEqual(attachment)

    expect(api.stageLocalFile).toHaveBeenCalledWith(file, {
      transferId: 'transfer-1',
      name: 'dataset.csv',
      mimeType: 'text/csv',
      size: 10
    })
    expect(arrayBuffer).not.toHaveBeenCalled()
    expect(api.beginTransfer).not.toHaveBeenCalled()
  })

  afterEach(() => document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE))

  it.each([
    ['remote', [0, 512 * 1024, 512 * 1024 + 1]],
    ['local', [0, 512 * 1024 + 1]]
  ] as const)('acknowledges file chunks on %s Web', async (location, expectedProgress) => {
    document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, location)
    const file = new File([new Uint8Array(512 * 1024 + 1)], 'dataset.csv')
    const api = createApi({ stageLocalFile: undefined, onTransferProgress: undefined })
    const received: number[] = []

    await stageComposerFile(file, api, {
      transferId: 'transfer-2',
      name: file.name,
      onProgress: (progress) => received.push(progress.receivedBytes)
    })

    expect(received).toEqual(expectedProgress)
    expect(api.finishTransfer).toHaveBeenCalledWith({ transferId: 'transfer-2' })
  })

  it('reports the append failure when a disconnected host also rejects cleanup', async () => {
    const file = new File(['data'], 'dataset.csv')
    const failure = new Error('Append timed out')
    const api = createApi({
      appendTransfer: vi.fn().mockRejectedValue(failure),
      getTransferStatus: vi.fn().mockResolvedValue({ receivedBytes: 0 }),
      abortTransfer: vi.fn().mockRejectedValue(new Error('Host disconnected'))
    })

    await expect(
      stageComposerFile(file, api, { transferId: 'lost', name: file.name })
    ).rejects.toBe(failure)
    expect(api.appendTransfer).toHaveBeenCalledTimes(3)
    expect(api.abortTransfer).toHaveBeenCalledWith({ transferId: 'lost' })
    expect(api.finishTransfer).not.toHaveBeenCalled()
  })

  it('deletes a finalized upload when cancellation wins the finish race', async () => {
    const file = new File(['0123456789'], 'dataset.csv', { type: 'text/csv' })
    const controller = new AbortController()
    let resolveFinish: ((value: UploadedAttachment) => void) | undefined
    const finish = new Promise<UploadedAttachment>((resolve) => {
      resolveFinish = resolve
    })
    const api = createApi({ finishTransfer: vi.fn(() => finish) })

    const staging = stageComposerFile(file, api, {
      transferId: 'transfer-cancelled-during-finish',
      name: file.name,
      signal: controller.signal
    })

    await vi.waitFor(() => expect(api.finishTransfer).toHaveBeenCalledOnce())
    controller.abort()
    resolveFinish?.(attachment)

    await expect(staging).rejects.toMatchObject({ name: 'AbortError' })
    expect(api.deleteUpload).toHaveBeenCalledWith({ path: attachment.path })
    expect(api.abortTransfer).toHaveBeenCalledWith({
      transferId: 'transfer-cancelled-during-finish'
    })
  })
})
