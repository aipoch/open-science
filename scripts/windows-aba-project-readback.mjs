/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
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
  const backendRequire = createRequire(
    join(installDirectory, 'resources', 'backend', 'package.json')
  )
  const sharp = backendRequire('sharp')
  const pixel = Buffer.from([8, 24, 150])
  const png = await sharp(pixel, { raw: { width: 1, height: 1, channels: 3 } })
    .png()
    .toBuffer()
  assert.deepEqual(await sharp(png).removeAlpha().toColourspace('srgb').raw().toBuffer(), pixel)
  const projects = await client.listProjects()
  const matches = projects.filter((project) => project.id === fixture.id)
  assert.equal(matches.length, 1)
  const { id, name, description } = matches[0]
  assert.deepEqual({ id, name, description }, fixture)
  receipts.push({
    phase: ['baseline', 'upgrade', 'rollback'][phase],
    version,
    configRoot,
    decoderVersion: sharp.versions.sharp,
    id,
    name,
    description
  })
  await writeFile('project-readback.json', JSON.stringify(receipts, null, 2) + '\n')
}
