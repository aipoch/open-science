import { PDFDocument, rgb } from 'pdf-lib'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  HostViewImageService,
  type HostViewImageBackend,
  type HostViewImageBackendCaptureOptions,
  type HostViewImageCaller
} from './host-view-image-service'
import { NotebookLocalRpcServer } from './local-rpc-server'
import {
  buildNotebookToolContent,
  compactNotebookExecutionResult,
  type NotebookRpcConnection
} from './mcp-server'

const backend = (supportsImageInput: boolean): HostViewImageBackend => ({
  frameworkId: 'open-science-agent',
  backendId: 'open-science-agent:provider',
  modelRoute: 'open-science-agent',
  model: supportsImageInput ? 'visual' : 'text-only',
  supportsImageInput
})

const image = {
  data: Buffer.from('private image').toString('base64'),
  mimeType: 'image/png' as const,
  originalSize: { width: 20, height: 10 },
  outputSize: { width: 20, height: 10 }
}

const deferred = (): { promise: Promise<void>; resolve(): void } => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const call = (
  connection: NotebookRpcConnection,
  invocationNonce: string,
  method: string,
  params = {},
  signal?: AbortSignal
): Promise<Response> =>
  fetch(connection.endpoint, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${connection.token}`,
      'content-type': 'application/json',
      'x-open-science-control-invocation': invocationNonce
    },
    body: JSON.stringify({ method, params }),
    signal
  })

let root: string | undefined
let server: NotebookLocalRpcServer | undefined
afterEach(async () => {
  await server?.close()
  server = undefined
  if (root) await rm(root, { recursive: true, force: true })
  root = undefined
})

const workspace = async (): Promise<string> => {
  root = await mkdtemp(join(tmpdir(), 'view-image-rpc-'))
  await writeFile(join(root, 'plot.png'), 'image')
  return root
}

describe('host.viewImage caller and request ownership', () => {
  it.each(['native', 'relay', 'none'] as const)(
    'reads one registered PDF page with native, relayed or unavailable vision: %s',
    async (route) => {
      const native = route === 'native'
      const cwd = await workspace()
      await mkdir(join(cwd, 'inputs'))
      const pdf = await PDFDocument.create()
      pdf.addPage([100, 100]).drawText('FIRST')
      const second = pdf.addPage([100, 100])
      second.drawRectangle({ x: 0, y: 0, width: 100, height: 100, color: rgb(0, 0, 1) })
      second.drawText('SECOND', { color: rgb(1, 1, 1) })
      pdf
        .addPage([100, 100])
        .drawRectangle({ x: 0, y: 0, width: 100, height: 100, color: rgb(1, 0, 0) })
      const pdfPath = join(cwd, 'immutable.pdf')
      await writeFile(pdfPath, await pdf.save())
      const openRetainedInput = vi.fn(async (_project: string, _session: string, path: string) => {
        if (path !== 'inputs/report.pdf') throw new Error('not registered')
        const bytes = await readFile(pdfPath)
        return {
          path: pdfPath,
          size: bytes.length,
          readRange: async (start: number, end: number) => bytes.subarray(start, end),
          verifyUnchanged: async () => {},
          close: async () => {}
        }
      })
      const relay = vi.fn(
        async ({ images }: { images: readonly { data: string }[] }) =>
          `relayed ${images.length} selected page`
      )
      const view = new HostViewImageService({
        catalog: { readHostArtifactCatalog: async () => [] },
        managedFileVersions: { openVersion: vi.fn() },
        captureBackend: () => backend(native),
        captureVisionRelay: () => route === 'relay',
        prepareVisionEvidence: relay
      })
      server = new NotebookLocalRpcServer({ shutdown: vi.fn() } as never, {
        transport: 'tcp',
        hostViewImage: view,
        inputRegistry: { openRetainedInput, getTurnInputs: () => [] } as never
      })
      server.setArtifactTurnBinding('session-1', {
        projectId: 'project-1',
        ownerExecutionId: 'execution-1',
        artifactRunId: 'artifact-run-1',
        provenanceContext: {
          rootFrameId: 'root',
          agentFrameId: 'root',
          messageBranchId: 'branch',
          runtimeSegmentId: 'segment',
          promptMessageId: 'prompt-2'
        }
      })
      const control = await server.issueControlConnection(
        'session-1',
        'project-1',
        'root',
        undefined,
        cwd
      )
      const invocation = control.beginControlInvocation({
        turnId: 'turn-2',
        controlInvocationGeneration: 1,
        toolInvocationId: 'run-1'
      })
      const response = await call(control, invocation.nonce, 'readPdfPageCall', {
        path: 'inputs/report.pdf',
        page: 2,
        includeImage: true
      })
      const body = await response.json()
      expect(response.status, JSON.stringify(body)).toBe(200)
      expect(body.result).toMatchObject({
        page: 2,
        pageCount: 3,
        text: 'SECOND',
        image:
          route === 'none' ? 'Visual inspection is unavailable for this page or model.' : 'attached'
      })
      expect(JSON.stringify(body)).not.toContain('FIRST')
      const absolute = await call(control, invocation.nonce, 'readPdfPageCall', {
        path: join(cwd, 'inputs', 'report.pdf'),
        page: 2
      })
      expect(absolute.status).toBe(200)
      expect((await absolute.json()).result.text).toBe('SECOND')
      const other = join(cwd, '..', 'other-session')
      for (const path of [
        join(other, 'inputs', 'report.pdf'),
        [cwd, 'other', '..', 'inputs', 'report.pdf'].join(sep)
      ]) {
        const invalid = await call(control, invocation.nonce, 'readPdfPageCall', {
          path,
          page: 2
        })
        expect(invalid.status).not.toBe(200)
      }
      const scan = await call(control, invocation.nonce, 'readPdfPageCall', {
        path: 'inputs/report.pdf',
        page: 3,
        includeImage: true
      })
      expect((await scan.json()).result).toMatchObject({
        page: 3,
        text: '',
        image:
          route === 'none' ? 'Visual inspection is unavailable for this page or model.' : 'attached'
      })
      const rejected = await call(control, invocation.nonce, 'readPdfPageCall', {
        path: 'inputs/forged.pdf',
        page: 1
      })
      expect(rejected.status).not.toBe(200)
      const evidence = await control.completeControlInvocation('run-1')
      if (route === 'none') expect(evidence).toEqual([])
      else {
        if (native)
          expect(evidence).toMatchObject([{ mimeType: 'image/jpeg' }, { mimeType: 'image/jpeg' }])
        else expect(evidence).toEqual([{ evidence: 'relayed 2 selected page' }])
        expect(relay).toHaveBeenCalledTimes(native ? 0 : 1)
        const payload = native ? evidence[0] : relay.mock.calls[0][0].images[0]
        if (typeof payload?.data !== 'string') throw new Error('Expected page image')
        const { createCanvas, loadImage } = await import('@napi-rs/canvas')
        const decoded = await loadImage(Buffer.from(payload.data, 'base64'))
        const canvas = createCanvas(decoded.width, decoded.height)
        const ctx = canvas.getContext('2d')
        ctx.drawImage(decoded, 0, 0)
        const [red, , blue] = ctx.getImageData(5, 5, 1, 1).data
        expect(blue).toBeGreaterThan(240)
        expect(red).toBeLessThan(15)
      }
      control.release()
    }
  )

  it('does not publish a PDF result when its invocation ends during lease close', async () => {
    const cwd = await workspace()
    const pdf = await PDFDocument.create()
    pdf.addPage([100, 100]).drawText('LATE')
    const bytes = await pdf.save()
    const reading = deferred()
    const resume = deferred()
    const recordInputRead = vi.fn()
    const openRetainedInput = vi.fn(async () => ({
      input: { inputFileVersionId: 'pdf-version' },
      path: join(cwd, 'unneeded.pdf'),
      size: bytes.length,
      readRange: async () => bytes,
      verifyUnchanged: async () => {},
      close: async () => {
        reading.resolve()
        await resume.promise
      }
    }))
    server = new NotebookLocalRpcServer({ shutdown: vi.fn() } as never, {
      transport: 'tcp',
      inputRegistry: { openRetainedInput } as never
    })
    const control = await server.issueControlConnection(
      'session-1',
      'project-1',
      'root',
      undefined,
      cwd
    )
    const invocation = control.beginControlInvocation(
      { turnId: 'turn', controlInvocationGeneration: 1, toolInvocationId: 'run' },
      undefined,
      undefined,
      recordInputRead
    )
    const pending = call(control, invocation.nonce, 'readPdfPageCall', {
      path: 'inputs/report.pdf',
      page: 1
    })
    await reading.promise
    await control.completeControlInvocation('run')
    resume.resolve()
    expect((await pending).status).not.toBe(200)
    expect(recordInputRead).not.toHaveBeenCalled()
    expect(
      (
        await call(control, invocation.nonce, 'readPdfPageCall', {
          path: 'inputs/report.pdf',
          page: 1
        })
      ).status
    ).toBe(403)
    control.release()
  })

  it('binds pending-image readback to the trusted current prompt and invalidates it on branch replacement', async () => {
    const stage = vi.fn(async (_source, _options, context) => {
      if (context.producerScope) context.producerScope.assertActive()
      return { attached: true }
    })
    server = new NotebookLocalRpcServer({ shutdown: vi.fn() } as never, {
      transport: 'tcp',
      hostViewImage: { stage, discard: vi.fn(), shutdown: vi.fn() } as never
    })
    const binding = {
      projectId: 'project-1',
      ownerExecutionId: 'execution-1',
      artifactRunId: 'artifact-run-1',
      provenanceContext: {
        rootFrameId: 'root',
        agentFrameId: 'root',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'segment-1',
        promptMessageId: 'prompt-1'
      }
    }
    server.setArtifactTurnBinding('session-1', binding)
    const control = await server.issueControlConnection('session-1', 'project-1', 'root')
    const invocation = control.beginControlInvocation({
      turnId: 'turn-1',
      controlInvocationGeneration: 1,
      toolInvocationId: 'run-1',
      originatingUserMessageId: 'prompt-1'
    })
    expect(
      (
        await call(control, invocation.nonce, 'viewImageCall', {
          source: { versionId: 'generated-version' }
        })
      ).status
    ).toBe(200)
    const scope = stage.mock.calls[0][2].producerScope
    expect(scope).toMatchObject({ artifactRunId: 'artifact-run-1', messageBranchId: 'branch-1' })
    server.setArtifactTurnBinding('session-1', {
      ...binding,
      ownerExecutionId: 'execution-2',
      provenanceContext: {
        ...binding.provenanceContext,
        messageBranchId: 'branch-2',
        promptMessageId: 'prompt-2'
      }
    })
    expect(() => scope.assertActive()).toThrow('no longer active')
    const next = control.beginControlInvocation({
      turnId: 'turn-2',
      controlInvocationGeneration: 2,
      toolInvocationId: 'run-2',
      originatingUserMessageId: 'prompt-2'
    })
    expect(
      (
        await call(control, invocation.nonce, 'viewImageCall', {
          source: { versionId: 'generated-version' }
        })
      ).status
    ).toBe(200)
    expect(stage.mock.calls[1][2]).toMatchObject({
      controlInvocationId: 'run-1',
      producerScope: undefined
    })
    expect(
      (
        await call(control, next.nonce, 'viewImageCall', {
          source: { versionId: 'generated-version' }
        })
      ).status
    ).toBe(200)
    expect(stage.mock.calls[2][2]).toMatchObject({
      controlInvocationId: 'run-2',
      producerScope: { messageBranchId: 'branch-2', promptMessageId: 'prompt-2' }
    })
    expect(
      (
        await call(control, invocation.nonce, 'viewImageCall', {
          source: { versionId: 'generated-version' },
          promptMessageId: 'prompt-2'
        })
      ).status
    ).toBe(400)
    control.release()
  })

  it.each([false, true])(
    'uses the child Attempt model when parent image support is %s',
    async (parentVisual) => {
      const cwd = await workspace()
      let writable = true
      const prepareVisionEvidence = vi.fn(async () => 'Image evidence from the child Vision relay')
      const hostViewImage = new HostViewImageService({
        catalog: { readHostArtifactCatalog: async () => [] },
        managedFileVersions: { openVersion: vi.fn() },
        captureBackend: (caller, options) =>
          caller.role === 'delegate'
            ? server!.captureDelegatedViewImageBackend(caller, options)
            : backend(parentVisual),
        captureVisionRelay: () => parentVisual,
        prepareVisionEvidence,
        prepareImage: async () => image
      })
      server = new NotebookLocalRpcServer({ shutdown: vi.fn() } as never, {
        transport: 'tcp',
        hostViewImage
      })
      const scope = {
        projectId: 'project-1',
        sessionId: 'session-1',
        rootFrameId: 'root-frame',
        agentFrameId: 'child-frame',
        attemptId: 'attempt-1',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'segment-1',
        promptMessageId: 'prompt-1',
        workspaceCwd: cwd,
        viewImageBackend: backend(!parentVisual),
        isAttemptWritable: () => writable
      }
      const child = await server.issueDelegatedNotebookConnection(scope)
      const control = await server.issueControlConnection(
        scope.sessionId,
        scope.projectId,
        scope.agentFrameId,
        { role: 'delegate', attemptId: scope.attemptId },
        cwd
      )
      let invocation = control.beginControlInvocation({
        turnId: 'turn-1',
        controlInvocationGeneration: 1,
        toolInvocationId: 'run-1'
      })
      await expect(
        call(control, invocation.nonce, 'capabilitiesCall').then((r) => r.json())
      ).resolves.toMatchObject({
        result: { viewImage: true }
      })
      await expect(
        call(control, invocation.nonce, 'viewImageCall', { source: { path: 'plot.png' } })
      ).resolves.toMatchObject({ status: 200 })
      const viewImages = await control.completeControlInvocation('run-1')
      expect(viewImages).toEqual(
        parentVisual
          ? [{ evidence: 'Image evidence from the child Vision relay' }]
          : [{ data: image.data, mimeType: image.mimeType }]
      )
      expect(prepareVisionEvidence).toHaveBeenCalledTimes(parentVisual ? 1 : 0)
      const content = buildNotebookToolContent(
        { status: 'completed', stdout: 'computed 42', viewImages },
        {
          includeViewImages: true,
          mapResult: compactNotebookExecutionResult
        }
      )
      expect(content[1].type).toBe(parentVisual ? 'text' : 'image')
      if (parentVisual) expect(JSON.stringify(content)).not.toContain(image.data)

      for (const patch of [
        { projectId: 'wrong-project' },
        { sessionId: 'wrong-session' },
        { agentFrameId: 'wrong-frame' },
        { attemptId: 'wrong-attempt' },
        { role: 'main' as const }
      ]) {
        await expect(
          server.captureDelegatedViewImageBackend({ ...scope, role: 'delegate', ...patch })
        ).resolves.toBeUndefined()
      }
      await expect(
        call(control, invocation.nonce, 'viewImageCall', {
          source: { path: 'plot.png' },
          attemptId: 'forged-attempt'
        })
      ).resolves.toMatchObject({ status: 400 })

      // A settled Attempt loses access even before explicit capability revocation.
      invocation = control.beginControlInvocation({
        turnId: 'turn-2',
        controlInvocationGeneration: 2,
        toolInvocationId: 'run-2'
      })
      await expect(
        call(control, invocation.nonce, 'viewImageCall', { source: { path: 'plot.png' } })
      ).resolves.toMatchObject({ status: 200 })
      writable = false
      await expect(control.completeControlInvocation('run-2')).resolves.toEqual([])
      await expect(
        call(control, invocation.nonce, 'capabilitiesCall').then((r) => r.json())
      ).resolves.toMatchObject({
        result: { viewImage: false }
      })

      writable = true
      invocation = control.beginControlInvocation({
        turnId: 'turn-3',
        controlInvocationGeneration: 3,
        toolInvocationId: 'run-3'
      })
      await expect(
        call(control, invocation.nonce, 'viewImageCall', { source: { path: 'plot.png' } })
      ).resolves.toMatchObject({ status: 200 })
      const previousBackend = await server.captureDelegatedViewImageBackend({
        ...scope,
        role: 'delegate'
      })
      await child.revoke()
      const successor = await server.issueDelegatedNotebookConnection(scope)
      const nextBackend = await server.captureDelegatedViewImageBackend({
        ...scope,
        role: 'delegate'
      })
      expect(nextBackend?.generationToken).not.toBe(previousBackend?.generationToken)
      await expect(control.completeControlInvocation('run-3')).resolves.toEqual([])
      await successor.revoke()
      control.release()
    }
  )

  it('rejects a replaced child capability after an awaited durable authorization', async () => {
    const checking = deferred()
    const finishCheck = deferred()
    server = new NotebookLocalRpcServer({ shutdown: vi.fn() } as never, { transport: 'tcp' })
    const scope = {
      projectId: 'project-1',
      sessionId: 'session-1',
      rootFrameId: 'root-frame',
      agentFrameId: 'child-frame',
      attemptId: 'attempt-1',
      messageBranchId: 'branch-1',
      runtimeSegmentId: 'segment-1',
      promptMessageId: 'prompt-1',
      workspaceCwd: '/workspace',
      viewImageBackend: backend(true),
      isAttemptWritable: async () => {
        checking.resolve()
        await finishCheck.promise
        return true
      }
    }
    const child = await server.issueDelegatedNotebookConnection(scope)
    const captured = server.captureDelegatedViewImageBackend(
      { ...scope, role: 'delegate' },
      { requireWritableAttempt: true }
    )
    await checking.promise
    await child.revoke()
    const successor = await server.issueDelegatedNotebookConnection(scope)
    finishCheck.resolve()
    await expect(captured).resolves.toBeUndefined()
    await expect(
      server.captureDelegatedViewImageBackend(
        { ...scope, role: 'delegate' },
        { requireWritableAttempt: true }
      )
    ).resolves.toMatchObject(backend(true))
    await successor.revoke()
  })

  it.each([false, true])(
    'authorizes four child images at RPC and publication boundaries (native: %s)',
    async (native) => {
      const cwd = await workspace()
      const isAttemptWritable = vi.fn(async () => true)
      const captureBackend = vi.fn(
        (caller: HostViewImageCaller, options?: HostViewImageBackendCaptureOptions) =>
          server!.captureDelegatedViewImageBackend(caller, options)
      )
      const hostViewImage = new HostViewImageService({
        catalog: { readHostArtifactCatalog: async () => [] },
        managedFileVersions: { openVersion: vi.fn() },
        captureBackend,
        captureVisionRelay: () => true,
        prepareVisionEvidence: async ({ images }) => `Inspected ${images.length} images`,
        prepareImage: async () => image
      })
      server = new NotebookLocalRpcServer({ shutdown: vi.fn() } as never, {
        transport: 'tcp',
        hostViewImage
      })
      const scope = {
        projectId: 'project-1',
        sessionId: 'session-1',
        rootFrameId: 'root-frame',
        agentFrameId: 'child-frame',
        attemptId: 'attempt-1',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'segment-1',
        promptMessageId: 'prompt-1',
        workspaceCwd: cwd,
        viewImageBackend: backend(native),
        isAttemptWritable
      }
      const child = await server.issueDelegatedNotebookConnection(scope)
      const control = await server.issueControlConnection(
        scope.sessionId,
        scope.projectId,
        scope.agentFrameId,
        { role: 'delegate', attemptId: scope.attemptId },
        cwd
      )
      control.beginControlInvocation({
        turnId: 'turn-without-images',
        controlInvocationGeneration: 0,
        toolInvocationId: 'run-without-images'
      })
      await expect(control.completeControlInvocation('run-without-images')).resolves.toEqual([])
      expect(isAttemptWritable).not.toHaveBeenCalled()
      const invocation = control.beginControlInvocation({
        turnId: 'turn-1',
        controlInvocationGeneration: 1,
        toolInvocationId: 'run-1'
      })
      await expect(
        call(control, invocation.nonce, 'capabilitiesCall').then((r) => r.json())
      ).resolves.toMatchObject({
        result: { viewImage: true }
      })
      expect(isAttemptWritable).toHaveBeenCalledOnce()
      isAttemptWritable.mockClear()
      for (let index = 0; index < 4; index += 1) {
        await expect(
          call(control, invocation.nonce, 'viewImageCall', { source: { path: 'plot.png' } })
        ).resolves.toMatchObject({ status: 200 })
      }
      expect(isAttemptWritable).toHaveBeenCalledTimes(4)
      await expect(control.completeControlInvocation('run-1')).resolves.toEqual(
        native
          ? Array.from({ length: 4 }, () => ({ data: image.data, mimeType: image.mimeType }))
          : [{ evidence: 'Inspected 4 images' }]
      )
      const expectedAuthorizationReads = native ? 5 : 6
      expect(isAttemptWritable).toHaveBeenCalledTimes(expectedAuthorizationReads)
      // The service remains free to recheck identity around every asynchronous image operation.
      expect(captureBackend.mock.calls.length).toBeGreaterThan(6)
      await server.captureDelegatedViewImageBackend({ ...scope, role: 'delegate' })
      expect(isAttemptWritable).toHaveBeenCalledTimes(expectedAuthorizationReads)
      await child.revoke()
      control.release()
    }
  )

  it.each(['checking-availability', 'preparing-relay', 'inspecting-images'] as const)(
    'drops child image access when the Attempt settles while %s',
    async (phase) => {
      const cwd = await workspace()
      const relaying = deferred()
      const finishRelay = deferred()
      let writable = true
      let completing = false
      const isAttemptWritable = vi.fn(async () => writable)
      const waitForSettlement = async (): Promise<void> => {
        relaying.resolve()
        await finishRelay.promise
      }
      const prepareVisionEvidence = vi.fn(async () => {
        if (phase === 'inspecting-images') await waitForSettlement()
        return 'Late private image evidence'
      })
      const hostViewImage = new HostViewImageService({
        catalog: { readHostArtifactCatalog: async () => [] },
        managedFileVersions: { openVersion: vi.fn() },
        captureBackend: (caller, options) =>
          server!.captureDelegatedViewImageBackend(caller, options),
        captureVisionRelay: async () => {
          if (completing && phase !== 'inspecting-images') await waitForSettlement()
          return true
        },
        prepareVisionEvidence,
        prepareImage: async () => image
      })
      server = new NotebookLocalRpcServer({ shutdown: vi.fn() } as never, {
        transport: 'tcp',
        hostViewImage
      })
      const scope = {
        projectId: 'project-1',
        sessionId: 'session-1',
        rootFrameId: 'root-frame',
        agentFrameId: 'child-frame',
        attemptId: 'attempt-1',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'segment-1',
        promptMessageId: 'prompt-1',
        workspaceCwd: cwd,
        viewImageBackend: backend(false),
        isAttemptWritable
      }
      const child = await server.issueDelegatedNotebookConnection(scope)
      const control = await server.issueControlConnection(
        scope.sessionId,
        scope.projectId,
        scope.agentFrameId,
        { role: 'delegate', attemptId: scope.attemptId },
        cwd
      )
      const invocation = control.beginControlInvocation({
        turnId: 'turn-1',
        controlInvocationGeneration: 1,
        toolInvocationId: 'run-1'
      })
      if (phase !== 'checking-availability') {
        await expect(
          call(control, invocation.nonce, 'viewImageCall', { source: { path: 'plot.png' } })
        ).resolves.toMatchObject({ status: 200 })
      }
      completing = true
      const completion =
        phase === 'checking-availability'
          ? call(control, invocation.nonce, 'capabilitiesCall').then((response) => response.json())
          : control.completeControlInvocation('run-1')
      await relaying.promise
      writable = false
      finishRelay.resolve()
      if (phase === 'checking-availability') {
        await expect(completion).resolves.toMatchObject({ result: { viewImage: false } })
        expect(isAttemptWritable).toHaveBeenCalledOnce()
      } else {
        await expect(completion).resolves.toEqual([])
        expect(isAttemptWritable).toHaveBeenCalledTimes(phase === 'preparing-relay' ? 2 : 3)
      }
      expect(prepareVisionEvidence).toHaveBeenCalledTimes(phase === 'inspecting-images' ? 1 : 0)
      await expect(
        call(control, invocation.nonce, 'viewImageCall', { source: { path: 'plot.png' } })
      ).resolves.toMatchObject({ status: 500 })
      await child.revoke()
      control.release()
    }
  )

  it.each([false, true])(
    'keeps completed output and the first image after a real second RPC disconnect (native: %s)',
    async (native) => {
      const cwd = await workspace()
      const preparingSecond = deferred()
      const serverSawDisconnect = deferred()
      const finishSecond = deferred()
      let prepareCount = 0
      const hostViewImage = new HostViewImageService({
        catalog: { readHostArtifactCatalog: async () => [] },
        managedFileVersions: { openVersion: vi.fn() },
        captureBackend: () => backend(native),
        captureVisionRelay: () => true,
        prepareVisionEvidence: async ({ images }) => `Inspected ${images.length} image`,
        prepareImage: async (_path, _options, signal) => {
          if (++prepareCount === 2) {
            preparingSecond.resolve()
            signal!.addEventListener('abort', serverSawDisconnect.resolve, { once: true })
            await finishSecond.promise
          }
          return image
        }
      })
      server = new NotebookLocalRpcServer({} as never, { transport: 'tcp', hostViewImage })
      const control = await server.issueControlConnection(
        'session-1',
        'project-1',
        'root-frame',
        { role: 'main' },
        cwd
      )
      const invocation = control.beginControlInvocation({
        turnId: 'turn-1',
        controlInvocationGeneration: 1,
        toolInvocationId: 'run-1'
      })
      await expect(
        call(control, invocation.nonce, 'viewImageCall', { source: { path: 'plot.png' } })
      ).resolves.toMatchObject({ status: 200 })
      const disconnect = new AbortController()
      const second = call(
        control,
        invocation.nonce,
        'viewImageCall',
        { source: { path: 'plot.png' } },
        disconnect.signal
      )
      const rejected = expect(second).rejects.toMatchObject({ name: 'AbortError' })
      await preparingSecond.promise
      disconnect.abort()
      await rejected
      await serverSawDisconnect.promise
      const viewImages = await control
        .completeControlInvocation('run-1')
        .finally(finishSecond.resolve)
      const content = buildNotebookToolContent(
        { status: 'completed', stdout: 'computed 42 after catching RPC failure', viewImages },
        {
          includeViewImages: true,
          mapResult: compactNotebookExecutionResult
        }
      )
      expect(content).toEqual([
        { type: 'text', text: expect.stringContaining('computed 42 after catching RPC failure') },
        native
          ? { type: 'image', data: image.data, mimeType: image.mimeType }
          : { type: 'text', text: 'Inspected 1 image' }
      ])
      control.release()
    }
  )
})
