/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { OpenScienceClient } from '../packages/open-science/index.mjs'

const versions = ['1.4.1', '1.4.2', '1.4.1']
const receipts = []
let fixture
let firstRoot

export async function verifyAbaProject({ endpoint, auth, configRoot, installDirectory, version }) {
  const phase = receipts.length
  assert.equal(version, versions[phase], 'Unexpected installed version or additional probe')
  const client = new OpenScienceClient({
    baseUrl: endpoint,
    token: new URLSearchParams(auth).get('token')
  })
  if (phase === 0) {
    firstRoot = configRoot
    const name = 'Windows ABA ' + randomUUID()
    const description = 'Same project across upgrade and rollback ' + randomUUID()
    const project = await client.createProject({ name, description })
    assert.ok(typeof project.id === 'string' && project.id.length > 0)
    fixture = { id: project.id, name, description }
  }
  assert.equal(configRoot.toLowerCase(), firstRoot.toLowerCase())
  // Windows keeps a native DLL mapped until its host exits. Finish the probe before updating.
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [fileURLToPath(new URL('./windows-aba-decode-image.mjs', import.meta.url)), installDirectory],
    { timeout: 30000, windowsHide: true }
  )
  const projects = await client.listProjects()
  const matches = projects.filter((project) => project.id === fixture.id)
  assert.equal(matches.length, 1)
  const { id, name, description } = matches[0]
  assert.deepEqual({ id, name, description }, fixture)
  receipts.push({
    phase: ['baseline', 'upgrade', 'rollback'][phase],
    version,
    configRoot,
    decoderVersion: stdout.trim(),
    id,
    name,
    description
  })
  await writeFile('project-readback.json', JSON.stringify(receipts, null, 2) + '\n')
}
