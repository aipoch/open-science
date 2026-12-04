/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { OpenScienceClient } from '../packages/open-science/index.mjs'

const versions = ['1.4.1', '1.4.2', '1.4.1']
const receipts = []
let fixture
let firstRoot

export async function verifyAbaProject({ endpoint, auth, configRoot, version }) {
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
  const projects = await client.listProjects()
  const matches = projects.filter((project) => project.id === fixture.id)
  assert.equal(matches.length, 1)
  const { id, name, description } = matches[0]
  assert.deepEqual({ id, name, description }, fixture)
  receipts.push({
    phase: ['baseline', 'upgrade', 'rollback'][phase],
    version,
    configRoot,
    id,
    name,
    description
  })
  await writeFile('project-readback.json', JSON.stringify(receipts, null, 2) + '\n')
}
