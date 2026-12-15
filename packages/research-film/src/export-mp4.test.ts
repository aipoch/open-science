import { ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { assertVideoEncoderReady, exportResearchVideoMp4 } from './export-mp4.js'

// The input probe and final MP4 verification are separate subprocesses.
async function writeProbe(root: string, onOutput = '', inputChannels = 1): Promise<string> {
  const path = join(root, 'probe')
  await writeFile(
    path,
    `#!${process.execPath}
if (process.argv.includes('-select_streams')) {
  console.log(JSON.stringify({ streams: [{ channels: ${inputChannels} }] }));
} else {
  ${onOutput}
}`,
    { mode: 0o700 }
  )
  return path
}

describe('research video export', () => {
  it('rejects invalid media before launching a renderer or encoder', async () => {
    await expect(
      exportResearchVideoMp4({
        renderer: { capture: async () => new Uint8Array() },
        audioPath: 'unused',
        outputPath: 'unused',
        encoderPath: 'unused',
        probePath: 'unused',
        width: 1279,
        height: 720,
        duration: 3,
        signal: new AbortController().signal
      })
    ).rejects.toThrow('dimensions')
  })
  it.skipIf(process.platform === 'win32')(
    'removes partial output when the encoder cannot start',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'video-export-'))
      try {
        await expect(
          exportResearchVideoMp4({
            renderer: {
              capture: async () => {
                await new Promise((r) => setTimeout(r, 10))
                return new Uint8Array()
              }
            },
            audioPath: 'unused',
            outputPath: join(root, 'output.mp4'),
            encoderPath: join(root, 'missing-encoder'),
            probePath: await writeProbe(root),
            width: 1280,
            height: 720,
            duration: 0.1,
            signal: new AbortController().signal
          })
        ).rejects.toThrow(/missing-encoder/)
        expect(await readdir(root)).toEqual(['probe'])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  )

  it.skipIf(process.platform === 'win32').each([
    { input: 1, output: 1 },
    { input: 2, output: 2 },
    { input: 2, output: 1 }
  ])(
    'validates $input-channel audio against a $output-channel export',
    async ({ input, output }) => {
      const root = await mkdtemp(join(tmpdir(), 'film-audio-'))
      try {
        const encoderPath = join(root, 'encoder')
        const outputPath = join(root, 'output.mp4')
        const argsPath = join(root, 'args.json')
        await writeFile(
          encoderPath,
          `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify(process.argv.slice(2)));
process.stdin.resume();
process.stdin.on('end', () => fs.writeFileSync(process.argv.at(-1), 'video'));`,
          { mode: 0o700 }
        )
        const metadata = {
          streams: [
            { codec_type: 'video', codec_name: 'h264', width: 2, height: 2 },
            { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: output }
          ],
          format: { duration: '1' }
        }
        const result = exportResearchVideoMp4({
          renderer: { capture: async () => Buffer.from('frame') },
          audioPath: 'input.wav',
          encoderPath,
          outputPath,
          probePath: await writeProbe(
            root,
            `console.log(${JSON.stringify(JSON.stringify(metadata))})`,
            input
          ),
          width: 2,
          height: 2,
          duration: 1,
          signal: new AbortController().signal
        })
        if (input === output) {
          await result
          expect(await readFile(outputPath, 'utf8')).toBe('video')
        } else {
          await expect(result).rejects.toThrow(/media contract/)
          expect(await readdir(root)).not.toContain('output.mp4')
        }
        const args: string[] = JSON.parse(await readFile(argsPath, 'utf8'))
        expect(args).not.toContain('-ac')
        expect(args.slice(args.indexOf('-b:a'), args.indexOf('-b:a') + 2)).toEqual([
          '-b:a',
          input === 1 ? '64k' : '128k'
        ])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  )

  it.skipIf(process.platform === 'win32').each(['input probe', 'encoder', 'output probe'] as const)(
    'fences retries and retains scratch until a delayed %s exit',
    async (stage) => {
      const root = await mkdtemp(join(tmpdir(), 'film-encoder-late-exit-'))
      const encoderPath = join(root, 'encoder')
      const probePath = join(root, 'probe')
      const stuckPath = stage === 'encoder' ? encoderPath : probePath
      const ready = join(root, 'ready')
      const controller = new AbortController()
      const kill = ChildProcess.prototype.kill
      const observed = new Set<ChildProcess>()
      // Simulate an accepted force kill with no corresponding exit event.
      const spy = vi.spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (
        this: ChildProcess,
        signal
      ) {
        if (this.spawnfile !== stuckPath) return kill.call(this, signal)
        observed.add(this)
        return signal === 'SIGKILL'
      })
      let task: Promise<unknown> | undefined
      const settled = vi.fn()
      try {
        if (stage !== 'encoder') {
          await writeFile(
            encoderPath,
            `#!${process.execPath}
process.stdin.resume();
process.stdin.on('end', () => require('node:fs').writeFileSync(process.argv.at(-1), 'video'));`,
            { mode: 0o700 }
          )
        }
        const hang = `require('node:fs').writeFileSync(${JSON.stringify(ready)}, 'ready');
setTimeout(() => {}, 4000);`
        await writeProbe(root, hang)
        if (stage !== 'output probe') {
          await writeFile(stuckPath, `#!${process.execPath}\n${hang}`, { mode: 0o700 })
        }
        const options = {
          renderer: { capture: async () => Buffer.from('frame') },
          audioPath: 'unused',
          outputPath: join(root, 'output.mp4'),
          encoderPath,
          probePath,
          width: 2,
          height: 2,
          duration: 1 / 30
        }
        task = exportResearchVideoMp4({ ...options, signal: controller.signal }).then(
          settled,
          settled
        )
        // Process startup can exceed one second under parallel encode/test load.
        await vi.waitFor(() => readFile(ready), { timeout: 5000 })
        vi.useFakeTimers()
        controller.abort()
        await vi.advanceTimersByTimeAsync(5000)
        expect(settled).toHaveBeenCalledWith(
          expect.objectContaining({ message: expect.stringMatching(/did not confirm shutdown/i) })
        )
        expect((await readdir(root)).some((name) => name.startsWith('.research-video-'))).toBe(true)
        await expect(
          exportResearchVideoMp4({ ...options, signal: new AbortController().signal })
        ).rejects.toThrow(/did not confirm shutdown/i)
        expect(observed.size).toBe(1)
        const child = observed.values().next().value
        if (child) kill.call(child, 'SIGKILL')
        vi.useRealTimers()
        await vi.waitFor(async () =>
          expect(await readdir(root)).toEqual(['encoder', 'probe', 'ready'])
        )
        expect(() => assertVideoEncoderReady()).not.toThrow()
      } finally {
        vi.useRealTimers()
        spy.mockRestore()
        controller.abort()
        const child = observed.values().next().value
        if (child && child.exitCode === null && child.signalCode === null) {
          kill.call(child, 'SIGKILL')
        }
        await task
        await rm(root, { recursive: true, force: true })
      }
    }
  )

  it.skipIf(process.platform === 'win32')(
    'cancels a backpressured encode and joins the encoder before returning',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'video-export-backpressure-'))
      const controller = new AbortController()
      const encoderPath = join(root, 'encoder')
      const pidPath = join(root, 'encoder.pid')
      const fallbackPath = join(root, 'encoder-fallback')
      const captured = Promise.withResolvers<void>()
      const outputPath = join(root, 'output.mp4')
      let result: Promise<unknown> | undefined
      try {
        await writeFile(
          encoderPath,
          `#!${process.execPath}\nconst fs = require('node:fs');\nprocess.on('SIGTERM', () => {});\nfs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));\nsetTimeout(() => fs.writeFileSync(${JSON.stringify(fallbackPath)}, 'timed out'), 8000);`,
          { mode: 0o700 }
        )
        result = exportResearchVideoMp4({
          renderer: {
            capture: async () => {
              captured.resolve()
              return Buffer.alloc(8 * 1024 * 1024)
            }
          },
          audioPath: 'unused',
          outputPath,
          encoderPath,
          probePath: await writeProbe(root),
          width: 2,
          height: 2,
          duration: 1 / 30,
          signal: controller.signal
        }).catch((error: unknown) => error)
        const pid = await Promise.race([
          vi.waitFor(async () => Number(await readFile(pidPath, 'utf8')), { timeout: 5000 }),
          result.then((error) => {
            throw error ?? new Error('Encoder exited before signalling readiness')
          })
        ])
        await captured.promise
        controller.abort()
        expect(await result).toMatchObject({ code: 'ABORT_ERR' })
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
        expect(await readdir(root)).not.toContain('encoder-fallback')
        expect(await readdir(root)).not.toContain('output.mp4')
      } finally {
        controller.abort()
        await result
        await rm(root, { recursive: true, force: true })
      }
    }
  )

  it.skipIf(process.platform === 'win32').each(['cancel', 'timeout'] as const)(
    'joins a stuck verifier on %s',
    async (reason) => {
      const root = await mkdtemp(join(tmpdir(), 'video-export-probe-'))
      const controller = new AbortController()
      const encoderPath = join(root, 'encoder')
      const probePath = join(root, 'probe')
      const pidPath = join(root, 'probe.pid')
      const outputPath = join(root, 'output.mp4')
      try {
        await writeFile(
          encoderPath,
          `#!${process.execPath}\nprocess.stdin.resume();\nprocess.stdin.on('end', () => require('node:fs').writeFileSync(process.argv.at(-1), 'video'));`,
          { mode: 0o700 }
        )
        await writeProbe(
          root,
          `process.on('SIGTERM', () => {});\nrequire('node:fs').writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));\nsetTimeout(() => process.exit(0), 1500);`
        )
        const result = exportResearchVideoMp4({
          renderer: { capture: async () => Buffer.from('frame') },
          audioPath: 'unused',
          outputPath,
          encoderPath,
          probePath,
          width: 2,
          height: 2,
          duration: 1 / 30,
          signal: controller.signal,
          onPhase: (phase) => {
            if (phase === 'verifying' && reason === 'timeout') vi.useFakeTimers()
          }
        }).catch((error: unknown) => error)
        // The real encoder and probe must both start before exercising cancellation.
        const pid = await Promise.race([
          vi.waitFor(
            async () => {
              const pid = Number(await readFile(pidPath, 'utf8'))
              expect(pid).toBeGreaterThan(0)
              return pid
            },
            { timeout: 5000 }
          ),
          result.then((error) => {
            throw error ?? new Error('Verifier exited before signalling readiness')
          })
        ])
        if (reason === 'cancel') {
          controller.abort()
          expect(await result).toMatchObject({ code: 'ABORT_ERR' })
        } else {
          await vi.advanceTimersByTimeAsync(120_000)
          expect(await result).toMatchObject({
            message: expect.stringMatching(/verification timed out/i)
          })
        }
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
        expect(await readdir(root)).not.toContain('output.mp4')
      } finally {
        vi.useRealTimers()
        controller.abort()
        await rm(root, { recursive: true, force: true })
      }
    },
    10_000
  )
})
