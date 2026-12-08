import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { createRequire } from 'node:module'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import {
  createResearchVideoGenerator,
  createResearchFilmAuthor,
  generateResearchFilm,
  prepareFilmSessionApp
} from '@aipoch/research-film'
import { researchFilmResources } from '@aipoch/research-film/resources'
import { ResearchVideoPlaybackClock } from '@aipoch/research-film/contracts'

const require = createRequire(import.meta.url)
assert.equal(typeof require('@aipoch/research-film').generateResearchFilm, 'function')
assert.equal(typeof ResearchVideoPlaybackClock, 'function')
const root = await mkdtemp(join(tmpdir(), 'research-film-consumer-'))
let worker
try {
  const resources = researchFilmResources()
  assert.match(await readFile(join(resources.replayDirectory, 'generic.js'), 'utf8'), /__seek/)
  assert.match(await readFile(join(resources.replayDirectory, 'generic.css'), 'utf8'), /1920px/)
  assert.match(
    await readFile(join(resources.replayDirectory, 'player.js'), 'utf8'),
    /__replayState/
  )
  assert.match(
    await readFile(join(resources.replayDirectory, 'player.css'), 'utf8'),
    /body\.preview/
  )
  assert.match(await readFile(join(resources.authoringDirectory, 'KIT.md'), 'utf8'), /k\.ctx/)
  assert.match(await readFile(join(resources.authoringDirectory, 'SCRIPT.md'), 'utf8'), /Rubric/)
  assert.match(await readFile(join(resources.stageDirectory, 'index.html'), 'utf8'), /html/)
  // An empty ZIP still loads the installed module worker and its compiler dependencies.
  const emptyZip = new Uint8Array(22)
  emptyZip.set([0x50, 0x4b, 0x05, 0x06])
  assert.equal(
    await prepareFilmSessionApp(emptyZip, 'empty.zip', AbortSignal.timeout(10_000)),
    undefined
  )
  const source = {
    sessionTitle: 'Evidence',
    project: 'test',
    messages: [
      { i: 0, id: 'm', role: 'assistant', md: 'Evidence remains uncertain.', artifactIds: [] }
    ],
    provenance: { projectId: 'p', sessionId: 's', sourceClaimsIndependentlyVerified: false }
  }
  const spec = {
    version: 1,
    case: 'evidence',
    title: 'Evidence',
    session: 'session.json',
    scenes: [
      {
        id: 'hook',
        role: 'hook',
        msg: 0,
        lines: [
          { caption: 'Is the evidence clear?' },
          { caption: 'An Open-Science agent checks the result.' }
        ],
        panels: [
          {
            type: 'title',
            text: 'Is the **evidence**|clear?',
            context: { label: 'Session', text: 'Evidence remains uncertain.' },
            note: 'Checked in Open-Science'
          },
          { type: 'animation', script: 'anims/hook.js', use: ['anims/evidence.js'], size: 'band' }
        ]
      },
      {
        id: 'result',
        role: 'result',
        msg: 0,
        lines: [{ caption: 'The result remains uncertain.' }],
        panels: [
          { type: 'animation', script: 'anims/result.js', use: ['anims/evidence.js'] },
          { type: 'quote', text: 'Evidence remains uncertain.', by: 'Session' }
        ]
      },
      {
        id: 'outro',
        role: 'outro',
        msg: 0,
        lines: [
          { caption: 'The evidence remains uncertain.' },
          {
            caption: 'AIPOCH Open-Science — the AI research workbench for reproducible science.',
            say: 'AIPOCH Open-Science. The AI research workbench for reproducible science.'
          }
        ],
        panels: [
          { type: 'report', rows: [{ state: 'open', title: 'Evidence remains uncertain' }] },
          { type: 'end_card', at: '1' }
        ]
      }
    ]
  }
  await writeFile(join(root, 'session.json'), JSON.stringify(source))
  const stages = []
  const author = createResearchFilmAuthor(async (_source, _prompt, payload) => {
    if (payload.narration)
      return JSON.stringify({
        spine: null,
        catch: null,
        thread: null,
        audioOnly: null,
        numbers: null,
        plainWords: null,
        lineCraft: null,
        clean: null,
        true: null
      })
    if (!payload.path) return JSON.stringify(spec)
    return payload.shared ? 'function evidence(k) { k.ctx.fillRect(0, 0, 20, 20) }' : 'evidence(k)'
  })
  // Exercise the real packaged generation worker and resource loader with deterministic speech.
  // Native model/download behavior is separately checked by the host and native acceptance run.
  const result = await generateResearchFilm({
    source,
    directory: root,
    author,
    modelDirectory: 'unused',
    modelRevision: 'test',
    engineDirectory: resources.stageDirectory,
    signal: AbortSignal.timeout(30_000),
    onProgress: (value) => stages.push(value.phase),
    generate: async (input) => {
      const scratch = join(root, 'scratch')
      await mkdir(scratch)
      worker = new Worker(resources.workerPath, {
        workerData: { ...input, speechConcurrency: 1, temporaryDirectory: scratch }
      })
      return new Promise((resolve, reject) => {
        worker.once('error', reject)
        worker.once('exit', (code) => reject(new Error('Worker exited before result: ' + code)))
        worker.on('message', (message) => {
          if (message.kind === 'synthesize') {
            const samples = new Float32Array(24000)
            worker.postMessage(
              { kind: 'speech-result', lane: message.lane, audio: { samples, sampleRate: 24000 } },
              [samples.buffer]
            )
          } else if (message.kind === 'measure-duration')
            worker.postMessage({ kind: 'speech-duration', lane: message.lane, duration: 1 })
          else if (message.kind === 'error') reject(new Error(message.message))
          else if (message.kind === 'result') resolve(message.result)
        })
      })
    }
  })
  assert.equal(result.title, 'Evidence')
  assert.equal(result.scriptScore, 9)
  assert.ok(result.duration > 0)
  assert.ok((await readFile(result.sourcePath)).length > 1000)
  assert.match(await readFile(result.playerPath, 'utf8'), /open-science-research-video/)
  assert.deepEqual(stages.slice(0, 2), ['writing', 'loading'])
  await worker.terminate()
  worker = undefined
  // Also run the public default worker factory, proving it resolves without Vite or host paths.
  const temporaryRoot = join(root, 'jobs')
  await mkdir(temporaryRoot)
  const generate = createResearchVideoGenerator({ temporaryRoot })
  await assert.rejects(
    generate(
      {
        specPath: join(root, 'missing.json'),
        modelDirectory: 'unused',
        engineDirectory: resources.stageDirectory,
        outputDirectory: join(root, 'failed-output')
      },
      AbortSignal.timeout(10_000)
    ),
    /ENOENT/
  )
  await assert.rejects(
    generate(
      {
        specPath: join(root, 'video.json'),
        modelDirectory: join(root, 'missing-model'),
        engineDirectory: resources.stageDirectory,
        outputDirectory: join(root, 'failed-narration')
      },
      AbortSignal.timeout(10_000)
    ),
    { workerRole: 'speech', message: /Install or update Research narration/ }
  )
  // Prove the packaged supervisor exits on parent-channel loss without a signal from the parent.
  const child = fork(resources.speechProcessPath, [], {
    execArgv: [],
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  })
  const exited = once(child, 'exit')
  const timeout = setTimeout(() => child.kill('SIGTERM'), 5000)
  try {
    const reply = once(child, 'message', { signal: AbortSignal.timeout(5000) })
    child.send({
      kind: 'synthesize',
      lane: 0,
      text: 'Evidence',
      input: {
        kind: 'speech',
        modelDirectory: join(root, 'missing-model'),
        runtimeDirectory: join(root, 'standalone-runtime'),
        threads: 1
      }
    })
    assert.match((await reply)[0].message, /Install or update Research narration/)
    child.disconnect()
    // On Windows the operating system can report the signal as an exit code.
    const [code, signal] = await exited
    assert.ok(signal === 'SIGKILL' || (process.platform === 'win32' && code !== 0 && !signal))
  } finally {
    clearTimeout(timeout)
    child.kill('SIGKILL')
    await exited.catch(() => {})
  }
  assert.deepEqual(await readdir(temporaryRoot), [])
} finally {
  await worker?.terminate()
  await rm(root, { recursive: true, force: true })
}
