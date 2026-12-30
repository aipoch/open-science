import { researchFilmResources } from './resources.js'
import type { ResearchVideoStep } from './progress.js'
import type { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, readdir, mkdtemp, readFile, writeFile, rm, mkdir, copyFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Worker, type WorkerOptions } from 'node:worker_threads'
import { availableParallelism, totalmem } from 'node:os'
import type { VideoSpec } from './timeline.js'
import { assertEnglishVideoSpec, usesPackagedSignoff } from './narration-language.js'
import { kokoroLanguage, type KokoroVoice } from '@aipoch/speech/contracts'
import type { SpeechSynthesizer } from '@aipoch/speech'
import type { RemoteSpeechConfig } from './remote-speech.js'
import {
  SCENE_VIDEO_ALIGNMENT_ENGINE,
  buildSceneVideoPlayer,
  parseSceneVideoTour,
  prepareSceneVideoNarration
} from './scene-video.js'
import { createRemoteSpeechSynthesizer } from './remote-speech.js'
import {
  forkSpeechProcess,
  ownSpeechProcess,
  ResearchVideoSpeechCleanupError
} from './speech-client.js'

export { ResearchVideoSpeechCleanupError } from './speech-client.js'

export type NarrationInput =
  | {
      modelDirectory: string
      speech?: undefined
      localVoice?: KokoroVoice
    }
  | { modelDirectory?: string; speech: RemoteSpeechConfig; localVoice?: never }

export type ResearchVideoGenerationInput = NarrationInput & {
  languagePlan?: VideoSpec['languagePlan']
  mode?: 'research-explanation' | 'operation-replay' | 'scene-video'
  retainNarration?: boolean
  speechConcurrency?: 1 | 2
  specPath: string
  provenance?: Record<string, unknown>
  engineDirectory: string
  outputDirectory: string
}
export type ResearchVideoGenerationResult = {
  playerPath: string
  sourcePath: string
  duration: number
  preparationMs: number
}
export type ResearchVideoWorkerInput = Omit<ResearchVideoGenerationInput, 'speech'> & {
  temporaryDirectory: string
  speechIdentity?: string
}
export type ResearchVideoSpeechInput = {
  kind: 'speech'
  alignWords?: boolean
  modelDirectory: string
  runtimeDirectory: string
  threads: number
  speed?: number
  voice?: KokoroVoice
}
export type ResearchVideoSpeechResult = {
  kind: 'speech-result'
  lane: number
  audio: Awaited<ReturnType<SpeechSynthesizer['synthesize']>>
}
export type ResearchVideoSpeechDuration = {
  kind: 'speech-duration'
  lane: number
  duration: number
}
export type ResearchVideoWorkerMessage =
  | { kind: 'synthesize' | 'measure-duration'; lane: number; text: string }
  | ResearchVideoSpeechResult
  | ResearchVideoSpeechDuration
  | { kind: 'result'; result: ResearchVideoGenerationResult }
  | { kind: 'error'; message: string; code?: string }
  | { kind: 'phase'; phase: 'voice' | 'build' }
  | { kind: 'progress'; progress: ResearchVideoStep }

/** Worker identity survives the boundary without adding research content to diagnostic logs. */
export class ResearchVideoWorkerError extends Error {
  constructor(
    error: unknown,
    readonly workerRole: 'generation' | 'speech',
    readonly lane?: number,
    readonly exitCode?: number
  ) {
    super(error instanceof Error ? error.message : String(error), { cause: error })
  }
}

export type ResearchVideoGenerate = (
  input: ResearchVideoGenerationInput,
  signal: AbortSignal,
  onProgress?: (progress: ResearchVideoStep) => void
) => Promise<ResearchVideoGenerationResult>

export class ResearchVideoBuildCleanupError extends Error {
  constructor(readonly exited: Promise<void>) {
    super('Film build worker did not confirm shutdown. Wait for it to exit before trying again.')
  }
}

const GENERATION_IDLE_TIMEOUT_MS = 8 * 60_000

/** The caller owns source authorization and Artifact publication; this owner only generates files. */
export const createResearchVideoGenerator = (options: {
  temporaryRoot: string
  createWorker?: (options: WorkerOptions) => Worker
  createSpeechProcess?: () => ChildProcess
  /**
   * Transport for remote narration. Remote synthesis runs in this process (no speech worker
   * is forked for it), so a host can inject its proxy-aware fetch here and keep outbound
   * requests behind the host's network policy. Defaults to the platform fetch.
   */
  remoteFetch?: typeof fetch
}): ResearchVideoGenerate & { assertReady: () => void } => {
  const { temporaryRoot } = options
  const createWorker =
    options.createWorker ??
    ((options: WorkerOptions) => new Worker(researchFilmResources().workerPath, options))
  let active = false
  let pendingExit: ResearchVideoSpeechCleanupError | ResearchVideoBuildCleanupError | undefined
  const assertReady = (): void => {
    if (pendingExit) throw pendingExit
    if (active) throw new Error('Another research explanation is being generated.')
  }
  const generate = async (
    input: ResearchVideoGenerationInput,
    signal: AbortSignal,
    onProgress?: (progress: ResearchVideoStep) => void
  ): Promise<ResearchVideoGenerationResult> => {
    signal.throwIfAborted()
    const spoken = input.languagePlan?.spoken ?? 'en'
    const expected = input.speech
      ? (input.speech.language ?? 'en')
      : kokoroLanguage(input.localVoice ?? 'af_heart')
    if (spoken !== expected || (input.speech && input.localVoice))
      throw new Error('Narration language does not match the speech target.')
    // Remote synthesis runs in this (host-owned) process so the injected transport governs
    // every request; fail fast on a malformed config before allocating scratch space.
    // remoteAbort fires when the caller aborts OR when this generation settles, so an
    // in-flight request can never outlive the generation that started it.
    const remoteAbort = new AbortController()
    const remoteInFlight = new Set<Promise<unknown>>()
    const remote = input.speech
      ? createRemoteSpeechSynthesizer(input.speech, {
          fetch: options.remoteFetch,
          signal: remoteAbort.signal
        })
      : undefined
    // The host PID in the name lets a later host reap scratch abandoned by a crash while never
    // touching scratch whose owner is still running (`research-video-<pid>-XXXXXX`).
    const temporaryDirectory = await mkdtemp(join(temporaryRoot, `research-video-${process.pid}-`))
    // Register cancellation only after setup can no longer throw: a failed synthesizer
    // validation or scratch allocation must never leave a listener (and the generation
    // state it captures) attached to the caller's reused signal.
    const forwardAbort = (): void => remoteAbort.abort(signal.reason)
    if (signal.aborted) remoteAbort.abort(signal.reason)
    else signal.addEventListener('abort', forwardAbort, { once: true })
    let worker: Worker | undefined
    let stopping = false
    let speech: ReturnType<typeof ownSpeechProcess> | undefined
    const speechConcurrency =
      input.localVoice === 'zm_009'
        ? 1
        : (input.speechConcurrency ??
          (availableParallelism() >= 4 && totalmem() >= 16 * 1024 ** 3 ? 2 : 1))
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let removeAbortListener = (): void => {}
    const buildExit = Promise.withResolvers<void>()
    const stopBuild = async (): Promise<void> => {
      if (!worker) return
      // Node resolves terminate() only after the worker exits. Keep the exit listener in
      // case requesting termination fails and the worker eventually exits on its own.
      void worker.terminate().then(
        () => buildExit.resolve(),
        () => {}
      )
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          buildExit.promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new ResearchVideoBuildCleanupError(buildExit.promise)),
              5000
            )
          })
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    const removeScratch = (): Promise<void> =>
      rm(temporaryDirectory, { recursive: true, force: true, maxRetries: 3 })
    const cleanup = async (): Promise<void> => {
      // Abort in-flight remote requests first, then wait for them to settle: a cancelled
      // generation must stop talking to the endpoint before the next one may start.
      signal.removeEventListener('abort', forwardAbort)
      remoteAbort.abort(
        new Error('Film generation finished before the remote speech request completed.')
      )
      await Promise.allSettled([...remoteInFlight])
      const [build, narration] = await Promise.allSettled([stopBuild(), speech?.stop()])
      const narrationError: unknown = narration.status === 'rejected' ? narration.reason : undefined
      const buildError: unknown = build.status === 'rejected' ? build.reason : undefined
      const exit =
        buildError instanceof ResearchVideoBuildCleanupError
          ? new ResearchVideoBuildCleanupError(
              Promise.all([
                buildError.exited,
                narrationError instanceof ResearchVideoSpeechCleanupError
                  ? narrationError.exited
                  : undefined
              ]).then(() => {})
            )
          : narrationError instanceof ResearchVideoSpeechCleanupError
            ? narrationError
            : undefined
      if (exit) {
        if (buildError instanceof ResearchVideoBuildCleanupError) worker?.unref()
        pendingExit = exit
        void exit.exited.then(() => {
          pendingExit = undefined
          void removeScratch().catch(() => {})
        })
        throw exit
      }
      if (narrationError) throw narrationError
      if (buildError) throw buildError
      await removeScratch()
    }
    try {
      signal.throwIfAborted()
      worker = createWorker({
        execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: 1024 },
        workerData: {
          specPath: input.specPath,
          languagePlan: input.languagePlan,
          mode: input.mode,
          engineDirectory: input.engineDirectory,
          provenance: input.provenance,
          retainNarration: input.retainNarration,
          ...(remote
            ? { speechIdentity: remote.identity }
            : { modelDirectory: input.modelDirectory, localVoice: input.localVoice }),
          speechConcurrency,
          outputDirectory: join(temporaryDirectory, 'output'),
          temporaryDirectory
        } satisfies ResearchVideoWorkerInput
      })
      const result = await new Promise<ResearchVideoGenerationResult>((resolve, reject) => {
        const armIdleDeadline = (phase: string): void => {
          clearTimeout(idleTimer)
          idleTimer = setTimeout(() => {
            const error = Object.assign(new Error(`Film ${phase} timed out without progress.`), {
              code: 'ETIMEDOUT'
            })
            reject(new ResearchVideoWorkerError(error, 'generation'))
          }, GENERATION_IDLE_TIMEOUT_MS)
        }
        const abort = (): void => reject(signal.reason)
        const exit = (code: number): void =>
          reject(
            new ResearchVideoWorkerError(
              new Error('Research video worker stopped before completion'),
              'generation',
              undefined,
              code
            )
          )
        const error = (failure: Error): void =>
          reject(new ResearchVideoWorkerError(failure, 'generation'))
        const message = (value: ResearchVideoWorkerMessage): void => {
          if (stopping || signal.aborted) return
          if (value.kind === 'synthesize' || value.kind === 'measure-duration') {
            try {
              if (
                !Number.isInteger(value.lane) ||
                value.lane < 0 ||
                value.lane >= speechConcurrency
              )
                throw new Error('Invalid speech worker lane')
              armIdleDeadline('narration preparation')
              if (remote) {
                const pending = (async () => {
                  if (value.kind === 'measure-duration' && remote.measureDuration) {
                    const duration = await remote.measureDuration(value.text)
                    if (stopping || signal.aborted) return
                    armIdleDeadline('narration preparation')
                    worker!.postMessage({ kind: 'speech-duration', lane: value.lane, duration })
                    return
                  }
                  const audio = await remote.synthesize(value.text)
                  if (stopping || signal.aborted) return
                  armIdleDeadline('narration preparation')
                  if (value.kind === 'measure-duration')
                    worker!.postMessage({
                      kind: 'speech-duration',
                      lane: value.lane,
                      duration: audio.samples.length / audio.sampleRate
                    })
                  else
                    worker!.postMessage({ kind: 'speech-result', lane: value.lane, audio }, [
                      audio.samples.buffer as ArrayBuffer
                    ])
                })().catch((error) => {
                  if (!stopping) reject(new ResearchVideoWorkerError(error, 'speech', value.lane))
                })
                // Cleanup awaits this set after aborting, so no request outlives the run.
                remoteInFlight.add(pending)
                void pending.finally(() => remoteInFlight.delete(pending))
                return
              }
              if (!input.modelDirectory) throw new Error('Missing local narration model')
              speech ??= ownSpeechProcess(
                (options.createSpeechProcess ?? forkSpeechProcess)(),
                (reply) => {
                  if (stopping || signal.aborted) return
                  armIdleDeadline('narration preparation')
                  if (reply.kind === 'speech-result')
                    worker!.postMessage(reply, [reply.audio.samples.buffer as ArrayBuffer])
                  else worker!.postMessage(reply)
                },
                (error, lane, exitCode) =>
                  reject(new ResearchVideoWorkerError(error, 'speech', lane, exitCode))
              )
              speech.send({
                ...value,
                input: {
                  kind: 'speech',
                  ...(input.mode === 'scene-video' && spoken === 'en' && { alignWords: true }),
                  modelDirectory: input.modelDirectory,
                  runtimeDirectory: join(temporaryDirectory, `runtime-${value.lane}`),
                  threads: Math.max(
                    1,
                    Math.floor(Math.min(4, availableParallelism()) / speechConcurrency)
                  ),
                  voice: input.localVoice
                }
              })
            } catch (error) {
              reject(error)
            }
          } else if (value.kind === 'result') resolve(value.result)
          else if (value.kind === 'error')
            reject(
              new ResearchVideoWorkerError(
                Object.assign(new Error(value.message), { code: value.code }),
                'generation'
              )
            )
          else if (value.kind === 'phase' || value.kind === 'progress') {
            try {
              const progress = value.kind === 'phase' ? { phase: value.phase } : value.progress
              armIdleDeadline(progress.phase)
              // Narration no longer owns work once the build starts.
              if (progress.phase === 'build') void speech?.stop().catch(reject)
              onProgress?.(progress)
            } catch (error) {
              reject(error)
            }
          }
        }
        armIdleDeadline('preparation')
        worker!.on('message', message)
        worker!.once('error', error)
        worker!.once('exit', (code) => {
          buildExit.resolve()
          exit(code)
        })
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
        removeAbortListener = () => signal.removeEventListener('abort', abort)
      })
      clearTimeout(idleTimer)
      // Confirm narration exit before copying output into the caller's persistent job.
      await speech?.stop()
      signal.throwIfAborted()
      await mkdir(input.outputDirectory, { recursive: false })
      try {
        const playerPath = join(input.outputDirectory, 'player.html')
        const sourcePath = join(input.outputDirectory, 'sources.zip')
        await copyFile(result.playerPath, playerPath, 1)
        signal.throwIfAborted()
        await copyFile(result.sourcePath, sourcePath, 1)
        signal.throwIfAborted()
        return { ...result, playerPath, sourcePath }
      } catch (error) {
        await rm(input.outputDirectory, { recursive: true, force: true })
        throw error
      }
    } finally {
      stopping = true
      clearTimeout(idleTimer)
      removeAbortListener()
      await cleanup()
    }
  }

  const run: ResearchVideoGenerate = async (input, signal, onProgress) => {
    assertReady()
    active = true
    try {
      return await generate(input, signal, onProgress)
    } finally {
      active = false
    }
  }
  return Object.assign(run, { assertReady })
}

async function narrationCheckpoint(
  speech: string,
  inputKey: string,
  retain: boolean
): Promise<{ ready: boolean; save(): Promise<void> }> {
  // Check the bytes once before using a previous run's speech/timing files.
  const marker = join(speech, 'complete.json')
  const voiceDirectory = join(speech, 'voice')
  const signature = async (): Promise<string> => {
    const hash = createHash('sha256').update(inputKey)
    if (!(await lstat(voiceDirectory)).isDirectory()) throw new Error('Invalid narration directory')
    const names = await readdir(voiceDirectory)
    if (names.length > 256) throw new Error('Too many narration files')
    let bytes = 0
    for (const name of names.sort()) {
      const path = join(voiceDirectory, name)
      const stat = await lstat(path)
      bytes += stat.size
      if (!stat.isFile() || bytes > 200 * 1024 * 1024)
        throw new Error('Invalid narration checkpoint')
      hash.update(JSON.stringify([name, stat.size])).update(await readFile(path))
    }
    return hash.digest('hex')
  }
  let ready = false
  if (retain) {
    const stat = await lstat(speech).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e
    })
    if (stat?.isDirectory()) {
      try {
        const receipt = await lstat(marker)
        ready =
          receipt.isFile() &&
          receipt.size === 64 &&
          (await readFile(marker, 'utf8')) === (await signature())
      } catch {
        /* An interrupted or incomplete cache is rebuilt below. */
      }
    }
    if (!ready) {
      await rm(speech, { recursive: true, force: true })
      await mkdir(speech, { mode: 0o700 })
    }
  }
  return {
    ready,
    async save() {
      if (retain) await writeFile(marker, await signature(), { flag: 'wx', mode: 0o600 })
    }
  }
}

export async function generateResearchVideoInWorker(
  input: ResearchVideoWorkerInput,
  progress: (progress: ResearchVideoStep) => void,
  synthesizers: SpeechSynthesizer[]
): Promise<ResearchVideoGenerationResult> {
  const { prepareVideoNarration, mixFilmNarration } = await import('./narration.js')
  const { buildResearchVideoPlayer, readFilmVoiceTimings } = await import('./build-player.js')
  const { freezeResearchVideoSource } = await import('./freeze-source.js')
  if (input.mode === 'scene-video') {
    const tour = parseSceneVideoTour(
      JSON.parse(await readFile(input.specPath, 'utf8')),
      undefined,
      input.languagePlan,
      { localKokoro: !input.speechIdentity }
    )
    progress({ phase: 'loading' })
    const speech = join(dirname(input.specPath), 'speech')
    const inputKey = JSON.stringify([
      SCENE_VIDEO_ALIGNMENT_ENGINE,
      input.provenance?.modelRevision,
      synthesizers[0].identity,
      ...(input.languagePlan ? [input.languagePlan.spoken] : []),
      {
        ...tour,
        narration: tour.narration.map((cue) => ({
          ...cue,
          captionLinesZh: undefined,
          auxCaptionLines: undefined
        }))
      }
    ])
    const cache = await narrationCheckpoint(speech, inputKey, !!input.retainNarration)
    const voice = join(speech, 'voice')
    const mixPath = join(voice, 'mix.wav')
    const timingPath = join(voice, 'timing.json')
    let narration: Awaited<ReturnType<typeof prepareSceneVideoNarration>>
    if (cache.ready) {
      const [mix, timing] = await Promise.all([readFile(mixPath), readFile(timingPath, 'utf8')])
      narration = { ...JSON.parse(timing), mix }
    } else {
      narration = await prepareSceneVideoNarration({
        languagePlan: input.languagePlan,
        tour,
        synthesizer: synthesizers[0],
        outputDirectory: join(input.temporaryDirectory, 'scene-voice'),
        signal: new AbortController().signal,
        onProgress: progress
      })
      if (input.retainNarration) {
        await mkdir(voice)
        await writeFile(mixPath, narration.mix, { flag: 'wx' })
        await writeFile(
          timingPath,
          JSON.stringify({
            clock: narration.clock,
            captions: narration.captions,
            captionCueIndices: narration.captionCueIndices,
            segments: narration.segments
          }),
          { flag: 'wx' }
        )
        await cache.save()
      }
    }
    progress({ phase: 'build' })
    return buildSceneVideoPlayer({
      tourPath: input.specPath,
      scenePath: join(dirname(input.specPath), 'scene.html'),
      session: JSON.parse(await readFile(join(dirname(input.specPath), 'session.json'), 'utf8')),
      mix: narration.mix,
      clock: narration.clock,
      captions: narration.captions,
      captionCueIndices: narration.captionCueIndices,
      segments: narration.segments,
      languagePlan: input.languagePlan,
      outputDirectory: input.outputDirectory,
      signal: new AbortController().signal
    })
  }
  const replay = input.mode === 'operation-replay'
  const { freezeReplaySource, buildReplayPlayer } = await import('./replay-player.js')
  const { replayNarrationSpec, REPLAY_RUNTIME_VERSION } = await import('./replay-case.js')
  const sourceDirectory = join(input.temporaryDirectory, 'source')
  const freezeSignal = new AbortController().signal
  const specPath = replay
    ? await freezeReplaySource(input.specPath, sourceDirectory, freezeSignal, input.languagePlan)
    : await freezeResearchVideoSource(
        input.specPath,
        sourceDirectory,
        freezeSignal,
        typeof input.provenance?.sessionAppSha256 === 'string'
          ? input.provenance.sessionAppSha256
          : undefined,
        input.languagePlan
      )
  const spec = JSON.parse(await readFile(specPath, 'utf8'))
  const narrationSpec: VideoSpec = replay
    ? replayNarrationSpec(spec, input.languagePlan)
    : { ...spec, languagePlan: input.languagePlan }
  progress({ phase: 'loading' })
  const speech = input.retainNarration
    ? join(dirname(input.specPath), 'speech')
    : input.temporaryDirectory
  const voiceDirectory = join(speech, 'voice')
  const mixPath = join(input.temporaryDirectory, 'mix.wav')
  const inputKey = createHash('sha256')
    .update(
      JSON.stringify([
        'line-audio-v1',
        ...(input.languagePlan ? [input.languagePlan.spoken] : []),
        replay ? REPLAY_RUNTIME_VERSION : 1,
        input.provenance?.modelRevision,
        synthesizers[0].identity,
        narrationSpec.scenes.map((scene, i) => [
          scene.id,
          scene.lines.map((line, j) => [
            line.caption,
            line.say || line.caption,
            // Never reuse the previous silent placeholder for a localized end card.
            ...(usesPackagedSignoff(narrationSpec, i, j) ? ['closing-voice-v1'] : [])
          ])
        ])
      ])
    )
    .digest('hex')
  const cache = await narrationCheckpoint(speech, inputKey, !!input.retainNarration)
  let mix: Buffer
  if (cache.ready) {
    // Translations are deliberately excluded from the audio key. Validate the current draft.
    assertEnglishVideoSpec(narrationSpec, input.languagePlan, {
      localKokoro: !input.speechIdentity
    })
    progress({ phase: 'mixing' })
    mix = await mixFilmNarration(
      narrationSpec,
      await readFilmVoiceTimings(voiceDirectory, narrationSpec),
      voiceDirectory,
      freezeSignal
    )
  } else {
    const narration = await prepareVideoNarration({
      spec: narrationSpec,
      synthesizer: synthesizers[0],
      additionalSynthesizer: synthesizers[1],
      onProgress: progress,
      outputDirectory: voiceDirectory,
      signal: new AbortController().signal,
      localKokoro: !input.speechIdentity
    })
    mix = narration.mix
    await cache.save()
  }
  await writeFile(mixPath, mix, { flag: 'wx' })
  progress({ phase: 'build' })
  return (replay ? buildReplayPlayer : buildResearchVideoPlayer)({
    ...input,
    specPath,
    voiceDirectory,
    mixPath
  })
}
