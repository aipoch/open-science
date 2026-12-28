/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { expect, it, vi } from 'vitest'
import {
  createOpencodeFramework,
  opencodeConfigDir,
  opencodeStorageDir
} from '../agent-framework/opencode'
import {
  desktopTicketField,
  OpenCodeCatalogMismatch
} from '../agent-framework/opencode-desktop-plugin'
import {
  notebookRouteEndpointEnv,
  notebookRouteTokenEnv
} from '../agent-framework/opencode-notebook-plugin'
import { AgentMcpHttpHost } from './mcp-http-host'
import { AcpOpenCodeNotebook, type OpenCodeNotebookScope } from './opencode-session-tools'
import { OpenCodeDesktopTools } from './opencode-desktop-tools'
import { modelFacingAppMcpToolName } from '../agent-framework/app-mcp-names'
import { notebookRpcToolsForEnvironment } from '../notebook/mcp-server'

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>())
}))

it('checks each shared Session mount against the plugin catalog without native MCP registration', async () => {
  const host = new AgentMcpHttpHost()
  const { endpoint, token } = await host.ensureStarted()
  const catalog = notebookRpcToolsForEnvironment({ memoryTools: true, wslSetupTools: true }).map(
    ({ name }) => modelFacingAppMcpToolName('opencode', 'open-science-notebook', name)
  )
  const requests: string[] = []
  const api = createServer((req, res) => {
    requests.push(req.method + ' ' + req.url)
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(
        JSON.stringify(
          req.method === 'GET' ? catalog : { 'open-science-notebook': { status: 'connected' } }
        )
      )
  })
  await new Promise<void>((ok) => api.listen(0, '127.0.0.1', ok))
  try {
    const usage = {
      baseUrl: 'http://127.0.0.1:' + (api.address() as AddressInfo).port,
      authorization: 'Basic fixture'
    }
    const managedTools = new OpenCodeDesktopTools(
      endpoint + '/opencode/desktop',
      'Bearer ' + token,
      usage
    )
    const scopes = new Map<string, OpenCodeNotebookScope>()
    const connection = {} as OpenCodeNotebookScope['connection']
    for (const id of ['A', 'B', 'dedicated']) {
      host.registerNotebook(id, {
        endpoint,
        token,
        projectId: 'project',
        sessionId: id,
        workspaceCwd: '/same',
        wslSetupTools: id === 'B'
      })
      scopes.set(id, {
        api: usage,
        connection,
        revision: 1,
        session: {} as OpenCodeNotebookScope['session'],
        servers: [
          {
            name: 'open-science-notebook',
            type: 'http',
            url: host.urlFor('notebook', id),
            headers: [{ name: 'authorization', value: 'Bearer ' + token }]
          }
        ],
        managedTools: id === 'dedicated' ? undefined : managedTools
      })
    }
    const verifier = new AcpOpenCodeNotebook((id) => scopes.get(id))
    const verify = (id: string, mountFrom = id) =>
      verifier.verify({
        providerSessionId: id,
        cwd: '/same',
        providerRefreshed: false,
        mcpServers: scopes.get(mountFrom)!.servers
      })
    await Promise.all([verify('A'), verify('B')])
    await expect(verify('A', 'B')).rejects.toThrow()
    catalog.splice(catalog.indexOf('open_science_notebook_wsl_setup_diagnostics'), 1)
    await expect(verify('B')).rejects.toThrow()
    await verify('A')
    const old = scopes.get('A')!.servers[0]
    host.registerNotebook('A', {
      endpoint,
      token,
      projectId: 'project',
      sessionId: 'A',
      workspaceCwd: '/same'
    })
    await verifier.verify({
      providerSessionId: 'A',
      cwd: '/same',
      providerRefreshed: false,
      mcpServers: [
        {
          ...old,
          type: 'http',
          url: host.urlFor('notebook', 'A'),
          headers: [{ name: 'authorization', value: 'Bearer ' + token }]
        }
      ]
    })
    await expect(verify('A')).rejects.toThrow()
    expect(requests).toEqual(Array(6).fill('GET /experimental/tool/ids?directory=%2Fsame'))
    await verify('dedicated')
    expect(requests.at(-1)).toBe('POST /mcp?directory=%2Fsame')
  } finally {
    await host.close()
    api.closeAllConnections()
    await new Promise<void>((ok) => api.close(() => ok()))
  }
})

it.each([false, true])('binds native reads to one live turn, dedicated=%s', async (dedicated) => {
  const host = new AgentMcpHttpHost()
  const root = await mkdtemp(join(tmpdir(), 'desktop-read-'))
  try {
    const cwd = join(root, 'workspace')
    const other = join(root, 'sibling')
    await Promise.all([mkdir(cwd), mkdir(other)])
    await writeFile(join(cwd, 'local'), 'local')
    await writeFile(join(other, 'external'), 'external')
    await symlink(other, join(cwd, 'link'), 'junction')
    const backend = await host.enableDesktopTools(
      {
        framework: createOpencodeFramework(),
        executablePath: 'fixture',
        env: { OPENCODE_CONFIG_CONTENT: '{"permission":{"read":"allow","bash":"deny"}}' },
        opencodeDesktopPlugin: join(root, 'desktop.mjs'),
        opencodeUsageApi: { baseUrl: 'http://localhost', authorization: 'fixture' }
      },
      dedicated
    )
    expect(JSON.parse(backend.env.OPENCODE_CONFIG_CONTENT).permission).toEqual({
      read: 'ask',
      bash: 'deny'
    })
    const gateway = host.openCodeReadGateway!
    expect(Boolean(host.desktopTools)).toBe(!dedicated)
    expect(Boolean(host.openCodeNotebookRoute)).toBe(!dedicated)
    const abort = new AbortController()
    const pdf = 'inputs/测试 paper-123.pdf'
    const otherInputs = ['csv', 'txt', 'json', 'md', 'png', 'xlsx', 'docx', 'bin'].map(
      (ext) => 'inputs/data.' + ext
    )
    otherInputs.push('inputs/README', 'inputs/measurements.custom-format')
    const privateRoot = join(root, 'protected')
    await mkdir(privateRoot)
    await writeFile(join(privateRoot, 'secret'), 'private')
    await symlink(privateRoot, join(cwd, 'private-link'), 'junction')
    const scope = { cwd, paths: [], protectedRoots: [privateRoot] }
    const owner = { sessionId: 'A' }
    gateway.bind('A', [], abort.signal, { ...scope, provider: owner, paths: [pdf, ...otherInputs] })
    gateway.bind('B', [], new AbortController().signal, scope)
    const prepare = async (sessionID: string, filePath: string, callID = 'same') =>
      await fetch(gateway.endpoint + '/prepare', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + gateway.token, 'content-type': 'application/json' },
        body: JSON.stringify({ tool: 'read', sessionID, callID, filePath })
      })
    const unavailable = async (sessionID: string, path: string, id: string): Promise<void> => {
      const result = await prepare(sessionID, path, id)
      expect(result.status).toBe(422)
      expect(await result.json()).toEqual({ error: 'read-unavailable' })
      expect(await gateway.takeRead(sessionID, id, cwd, [])).toBeUndefined()
      expect((await prepare(sessionID, 'local', id)).status).toBe(403)
    }
    expect((await prepare('unknown', 'local')).status).toBe(403)
    for (const path of [
      'absent',
      'local/child',
      join(cwd, 'absent'),
      join(privateRoot, 'secret'),
      join(privateRoot, 'missing'),
      join('private-link', 'secret')
    ])
      await unavailable('A', path, 'unavailable-' + path)
    await writeFile(join(cwd, 'removed'), 'temporary')
    expect((await prepare('A', 'removed', 'before-delete')).status).toBe(204)
    await unlink(join(cwd, 'removed'))
    expect(await gateway.takeRead('A', 'before-delete', cwd, [])).toBeUndefined()
    await unavailable('A', 'removed', 'after-delete')
    for (const path of otherInputs) {
      const redirected = await prepare('A', path, path)
      expect(redirected.status).toBe(422)
      expect(await redirected.json()).toEqual({ error: 'notebook-input' })
      expect(await gateway.takeRead('A', path, cwd, [])).toBeUndefined()
      expect((await prepare('A', join(cwd, path), 'absolute-' + path)).status).toBe(422)
      await unavailable('B', path, path)
    }
    await writeFile(join(cwd, 'other.csv'), 'ordinary')
    expect((await prepare('A', 'other.csv', 'native-csv')).status).toBe(204)
    expect(await gateway.takeRead('A', 'native-csv', cwd, [])).toMatchObject({
      local: true,
      path: await fs.realpath(join(cwd, 'other.csv'))
    })
    expect((await prepare('A', 'other.csv', 'pending-csv')).status).toBe(204)
    expect((await prepare('A', 'other.csv', 'awaiting-csv')).status).toBe(204)
    const awaiting = await gateway.takeRead('A', 'awaiting-csv', cwd, [])
    expect(await awaiting?.isCurrent()).toBe(true)
    gateway.appendNotebookInputs(owner, ['unrelated.csv'])
    expect(await awaiting?.isCurrent()).toBe(true)
    gateway.appendNotebookInputs(owner, ['other.csv'])
    expect(await gateway.takeRead('A', 'pending-csv', cwd, [])).toBeUndefined()
    expect(await awaiting?.isCurrent()).toBe(false)
    await unavailable('A', 'inputs/other.csv', 'unregistered')
    const provider = { sessionId: 'late' }
    const release = gateway.bind('late', [], abort.signal, { ...scope, provider })
    release()
    gateway.appendNotebookInputs(provider, ['inputs/late.csv'])
    gateway.bind('late', [], abort.signal, { ...scope, provider: { ...provider } })
    await unavailable('late', 'inputs/late.csv', 'other-owner')
    gateway.bind('late', [], abort.signal, { ...scope, provider })
    expect(await (await prepare('late', 'inputs/late.csv', 'restored')).json()).toEqual({
      error: 'notebook-input'
    })
    expect(await gateway.takeRead('late', 'restored', cwd, [])).toBeUndefined()
    gateway.bind('late', [], abort.signal, { ...scope, provider })
    await unavailable('late', 'inputs/late.csv', 'consumed')
    const followUp = 'inputs/later.csv'
    await unavailable('A', followUp, 'before-follow-up')
    gateway.appendNotebookInputs(owner, [followUp])
    expect((await prepare('A', followUp, 'after-follow-up')).status).toBe(422)
    await unavailable('B', followUp, 'different-session')
    const denied = await prepare('A', pdf, 'relative')
    expect(denied.status).toBe(422)
    expect(await denied.json()).toEqual({ error: 'notebook-input' })
    const absoluteDenied = await prepare('A', join(cwd, pdf), 'absolute')
    expect(absoluteDenied.status).toBe(422)
    expect(await absoluteDenied.json()).toEqual({ error: 'notebook-input' })
    const caseStatus = process.platform === 'win32' || process.platform === 'darwin' ? 422 : 204
    for (const [id, path] of [
      ['mixed-case', 'INPUTS/测试 Paper-123.PDF'],
      ['absolute-case', join(cwd, pdf).toUpperCase()],
      ['backslash-case', 'INPUTS\\测试 Paper-123.PDF']
    ]) {
      const response = await prepare('A', path, id)
      expect(response.status).toBe(422)
      expect(await response.json()).toEqual({
        error: caseStatus === 422 ? 'notebook-input' : 'read-unavailable'
      })
      expect(await gateway.takeRead('A', id, cwd, [])).toBeUndefined()
    }
    if (process.platform !== 'win32') {
      const literal = pdf.replaceAll('/', '\\')
      await writeFile(join(cwd, literal), 'native file')
      expect((await prepare('A', literal, 'literal')).status).toBe(204)
      expect(await gateway.takeRead('A', 'literal', cwd, [])).toMatchObject({
        local: true,
        path: await fs.realpath(join(cwd, literal))
      })
      expect((await prepare('A', pdf, 'registered')).status).toBe(422)
    }
    const variant = 'inputs/测试 PAPER-123.PDF'
    await mkdir(join(cwd, 'inputs'))
    await writeFile(join(cwd, variant), 'separate native file')
    const sameFile = await fs.stat(join(cwd, pdf)).catch(() => undefined)
    expect((await prepare('A', variant, 'real-volume')).status).toBe(sameFile ? caseStatus : 204)
    // Model a case-sensitive directory even on a default macOS or Windows volume.
    const nativeStat = fs.stat
    const lookup = vi.spyOn(fs, 'stat').mockImplementation(async (path, options) => {
      if (path === join(cwd, pdf)) throw Object.assign(new Error('Missing'), { code: 'ENOENT' })
      return nativeStat(path, options)
    })
    try {
      expect((await prepare('A', variant, 'distinct')).status).toBe(204)
      expect(await gateway.takeRead('A', 'distinct', cwd, [])).toMatchObject({ local: true })
    } finally {
      lookup.mockRestore()
    }
    await unavailable('A', '../' + pdf, 'outside')
    await unavailable('A', 'other/' + pdf, 'different-directory')
    expect(await gateway.takeRead('A', 'relative', cwd, [])).toBeUndefined()
    expect(await gateway.takeRead('A', 'absolute', cwd, [])).toBeUndefined()
    // A real file may exist under this name on a case-insensitive volume.
    if (sameFile) expect((await prepare('B', pdf, 'other-session')).status).toBe(204)
    else await unavailable('B', pdf, 'other-session')
    await unavailable('A', 'inputs/other.pdf', 'other-file')
    const protectedAlias = join(root, 'private')
    await symlink(other, protectedAlias, 'junction')
    const protectedRoots = [join(root, 'not-created'), protectedAlias, join(cwd, 'local')]
    await writeFile(join(other, '..config'), 'private')
    const publicFolder = join(root, 'public')
    await mkdir(publicFolder)
    await writeFile(join(publicFolder, 'allowed'), 'public')
    await symlink(publicFolder, join(other, 'back'), 'junction')
    for (const target of [
      'local',
      join('link', 'external'),
      other,
      join(other, 'external'),
      join(other, '..config'),
      join(protectedAlias, 'back', 'allowed')
    ]) {
      expect((await prepare('A', target, target)).status).toBe(204)
      expect(await gateway.takeRead('A', target, cwd, protectedRoots)).toBeUndefined()
      expect(await gateway.takeRead('A', target, cwd, [])).toBeUndefined()
    }
    await writeFile(join(cwd, 'external'), 'safe')
    expect((await prepare('A', 'external', 'retarget')).status).toBe(204)
    const retarget = await gateway.takeRead('A', 'retarget', cwd, protectedRoots)
    expect(await retarget?.isCurrent()).toBe(true)
    await unlink(protectedAlias)
    await symlink(cwd, protectedAlias, 'junction')
    expect(await retarget?.isCurrent()).toBe(false)
    expect((await prepare('A', 'local')).status).toBe(204)
    expect((await prepare('B', join('link', 'external'))).status).toBe(204)
    expect(await gateway.takeRead('A', 'same', cwd, [])).toMatchObject({ local: true })
    expect(await gateway.takeRead('A', 'same', cwd, [])).toBeUndefined()
    expect((await prepare('A', 'local')).status).toBe(403)
    const read = await gateway.takeRead('B', 'same', cwd, [])
    expect(read).toMatchObject({ local: false, path: await realpath(join(other, 'external')) })
    expect(await read?.isCurrent()).toBe(true)
    await unlink(join(cwd, 'link'))
    await symlink(cwd, join(cwd, 'link'), 'junction')
    await writeFile(join(cwd, 'external'), 'replacement')
    expect(await read?.isCurrent()).toBe(false)
    expect((await prepare('B', 'local', 'pending')).status).toBe(204)
    const pending = await gateway.takeRead('B', 'pending', cwd, [])
    gateway.bind('B', [], new AbortController().signal, scope)
    expect(await pending?.isCurrent()).toBe(false)
    expect((await prepare('A', 'local', 'later')).status).toBe(204)
    abort.abort()
    expect(await gateway.takeRead('A', 'later', cwd, [])).toBeUndefined()
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('allows only each OpenCode process to read its admitted managed Skill packages', async () => {
  const sharedHost = new AgentMcpHttpHost()
  const dedicatedHost = new AgentMcpHttpHost()
  const root = await mkdtemp(join(tmpdir(), 'desktop-skill-read-'))
  try {
    const cwd = join(root, 'workspace')
    const configRoot = join(root, 'config-root')
    await Promise.all([mkdir(cwd), mkdir(join(root, 'physical-config-root'))])
    await symlink(join(root, 'physical-config-root'), configRoot, 'junction')
    const storage = opencodeStorageDir(configRoot)
    const config = opencodeConfigDir(configRoot)
    const skills = join(config, 'skills')
    const sharedSkill = join(skills, 'os-enabled')
    const dedicatedSkill = join(skills, 'os-enabled-other')
    const launch = {
      framework: createOpencodeFramework(),
      executablePath: 'fixture',
      env: { OPENCODE_CONFIG_CONTENT: '{}' },
      opencodeDesktopPlugin: join(root, 'desktop.mjs'),
      opencodeUsageApi: { baseUrl: 'http://localhost', authorization: 'fixture' }
    }
    await sharedHost.enableDesktopTools({
      ...launch,
      opencodeSkillReads: { protectedRoot: storage, packageRoots: [sharedSkill] }
    })
    await dedicatedHost.enableDesktopTools(
      {
        ...launch,
        opencodeSkillReads: { protectedRoot: storage, packageRoots: [dedicatedSkill] }
      },
      true
    )
    const shared = sharedHost.openCodeReadGateway!
    const dedicated = dedicatedHost.openCodeReadGateway!
    for (const gateway of [shared, dedicated]) {
      gateway.bind('same-native-session', [], new AbortController().signal, {
        cwd,
        paths: [],
        protectedRoots: [storage]
      })
    }
    let callNumber = 0
    const read = async (gateway: OpenCodeDesktopTools, filePath: string, roots = [storage]) => {
      const callID = String(++callNumber)
      const sessionID = 'same-native-session'
      const response = await fetch(gateway.endpoint + '/prepare', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + gateway.token, 'content-type': 'application/json' },
        body: JSON.stringify({ tool: 'read', sessionID, callID, filePath })
      })
      if (response.status === 422) {
        expect(await response.json()).toEqual({ error: 'read-unavailable' })
        expect(await gateway.takeRead(sessionID, callID, cwd, [])).toBeUndefined()
        return undefined
      }
      expect(response.status).toBe(204)
      return gateway.takeRead(sessionID, callID, cwd, roots)
    }

    for (const name of ['references', 'scripts', 'assets', 'templates', 'custom/nested']) {
      await mkdir(join(sharedSkill, name), { recursive: true })
    }
    for (const name of [
      'SKILL.md',
      'root-resource.txt',
      'references/doc.md',
      'scripts/run.py',
      'assets/a.svg',
      'templates/template.txt',
      'custom/nested/file'
    ]) {
      const file = join(sharedSkill, name)
      await writeFile(file, 'fixture')
      const resource = await read(shared, file)
      expect(resource).toMatchObject({ local: false, path: await realpath(file) })
      expect(await resource?.isCurrent()).toBe(true)
    }
    const sharedDocument = join(sharedSkill, 'SKILL.md')
    if (process.platform === 'win32') {
      const differentCase = join(skills, 'OS-ENABLED', 'skill.md')
      expect(await read(shared, differentCase)).toMatchObject({
        local: false,
        path: await realpath(sharedDocument)
      })
    }
    const dedicatedDocument = join(dedicatedSkill, 'SKILL.md')
    await mkdir(dedicatedSkill)
    await writeFile(dedicatedDocument, 'dedicated')
    expect(await read(dedicated, dedicatedDocument)).toMatchObject({
      local: false,
      path: await realpath(dedicatedDocument)
    })
    expect(await read(dedicated, sharedDocument)).toBeUndefined()

    const credentials = join(storage, 'data', 'opencode', 'auth.json')
    const configFile = join(config, 'opencode.json')
    await mkdir(join(storage, 'data', 'opencode'), { recursive: true })
    await Promise.all([
      writeFile(credentials, '{}'),
      writeFile(configFile, '{}'),
      writeFile(join(cwd, 'external'), 'external'),
      symlink(dedicatedSkill, join(sharedSkill, 'escape'), 'junction'),
      symlink(cwd, join(sharedSkill, 'outside'), 'junction'),
      symlink(sharedSkill, join(cwd, 'alias'), 'junction')
    ])
    for (const file of [
      skills,
      dedicatedDocument,
      configFile,
      credentials,
      join(sharedSkill, 'escape', 'SKILL.md'),
      join(sharedSkill, 'outside', 'external'),
      join(cwd, 'alias', 'SKILL.md'),
      [sharedSkill, '..', 'os-enabled-other', 'SKILL.md'].join(sep),
      [sharedSkill, 'references', '..', 'SKILL.md'].join(sep)
    ]) {
      expect(await read(shared, file)).toBeUndefined()
    }
    const assets = join(sharedSkill, 'assets')
    expect(await read(shared, join(assets, 'a.svg'), [storage, assets])).toBeUndefined()
    expect(await read(shared, sharedDocument, [storage, storage])).toBeUndefined()

    const reference = join(sharedSkill, 'references', 'doc.md')
    const beforeRefresh = await read(shared, reference)
    expect(await beforeRefresh?.isCurrent()).toBe(true)
    await rename(reference, join(sharedSkill, 'old.md'))
    await writeFile(reference, 'new projection')
    expect(await beforeRefresh?.isCurrent()).toBe(false)
    expect(await (await read(shared, reference))?.isCurrent()).toBe(true)

    const pending = await read(shared, sharedDocument)
    expect(await pending?.isCurrent()).toBe(true)
    const originalSkill = join(skills, 'original')
    await rename(sharedSkill, originalSkill)
    await symlink(dedicatedSkill, sharedSkill, 'junction')
    expect(await pending?.isCurrent()).toBe(false)
    expect(await read(shared, sharedDocument)).toBeUndefined()
    await unlink(sharedSkill)
    await rename(originalSkill, sharedSkill)

    const redirectedStorage = join(root, 'redirected-storage')
    await rename(storage, redirectedStorage)
    await symlink(redirectedStorage, storage, 'junction')
    expect(await read(shared, sharedDocument)).toBeUndefined()
  } finally {
    await Promise.all([sharedHost.close(), dedicatedHost.close()])
    await rm(root, { recursive: true, force: true })
  }
})

it('registers one shared catalog per directory and forwards admitted calls to their own Session', async () => {
  const host = new AgentMcpHttpHost()
  const pluginRoot = await mkdtemp(join(tmpdir(), 'open-science-desktop-tools-'))
  const registrations: string[] = []
  const api = createServer((req, res) => {
    registrations.push(req.url!)
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ open_science_web: { status: 'connected' } }))
  })
  await new Promise<void>((ok) => api.listen(0, '127.0.0.1', ok))
  const client = new Client({ name: 'fixture', version: '1' })
  try {
    const enabled = await host.enableDesktopTools({
      framework: createOpencodeFramework(),
      executablePath: 'fixture',
      env: { OPENCODE_CONFIG_CONTENT: '{}' },
      opencodeDesktopPlugin: join(pluginRoot, 'desktop.mjs'),
      opencodeConfigFiles: [],
      opencodeUsageApi: {
        baseUrl: 'http://127.0.0.1:' + (api.address() as AddressInfo).port,
        authorization: 'Basic fixture'
      }
    })
    expect(host.openCodeNotebookRoute).toBeDefined()
    expect(enabled.env[notebookRouteEndpointEnv]).toContain('/opencode/notebook')
    expect(enabled.env[notebookRouteTokenEnv]).toBe(host.openCodeNotebookRoute?.connection.token)
    expect(enabled.opencodeConfigFiles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: expect.stringMatching(/notebook\.mjs$/) })
      ])
    )
    const gateway = host.desktopTools!
    const { token } = await host.ensureStarted()
    const handlers = ['A', 'B'].map((label) =>
      vi.fn(async () => {
        throw new Error(label)
      })
    )
    const [a, b] = handlers.map((fetchPage, i) => {
      host.registerWeb('session-' + i, { fetchPage })
      return {
        type: 'http' as const,
        name: i === 0 ? 'open-science-web' : 'open_science_web',
        url: host.urlFor('web', 'session-' + i),
        headers: [{ name: 'Authorization', value: 'Bearer ' + token }]
      }
    })
    await Promise.all([gateway.admit('/same', [a]), gateway.admit('/same', [b])])
    expect(registrations).toHaveLength(1)
    await expect(
      gateway.admit('/same', [{ ...a, name: 'open_science_notebook' }])
    ).rejects.toBeInstanceOf(OpenCodeCatalogMismatch)
    await expect(gateway.admit('/same', [])).rejects.toBeInstanceOf(OpenCodeCatalogMismatch)
    await expect(
      gateway.admit('/same', [{ ...a, url: 'https://example.invalid/' }])
    ).rejects.toBeInstanceOf(OpenCodeCatalogMismatch)
    const abortA = new AbortController()
    gateway.bind('A', [a], abortA.signal)
    gateway.bind('B', [b], new AbortController().signal)
    const headers = { authorization: 'Bearer ' + gateway.token }
    await client.connect(
      new StreamableHTTPClientTransport(new URL(gateway.endpoint + '/open_science_web'), {
        requestInit: { headers }
      })
    )
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['web_fetch'])
    const args = { url: 'https://example.org/' }
    const prepare = (sessionID: string, callID: string) =>
      fetch(gateway.endpoint + '/prepare', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionID,
          callID,
          tool: 'open_science_web_web_fetch',
          digest: createHash('sha256').update(JSON.stringify(args)).digest('hex')
        })
      })
    const ticket = async (session: string, id: string) =>
      (await (await prepare(session, id)).json()).ticket as string
    const call = (value: string, url = args.url) =>
      client.callTool({ name: 'web_fetch', arguments: { url, [desktopTicketField]: value } })
    const first = await ticket('A', 'one')
    await call(first)
    expect(handlers[0]).toHaveBeenCalledOnce()
    expect(handlers[1]).not.toHaveBeenCalled()
    await expect(call(first)).rejects.toThrow()
    const stale = await ticket('A', 'two')
    abortA.abort()
    await expect(call(stale)).rejects.toThrow()
    expect((await prepare('A', 'after')).status).toBe(403)
    await expect(call(await ticket('B', 'swap'), 'https://example.net/')).rejects.toThrow()
    expect(handlers[1]).not.toHaveBeenCalled()
    await call(await ticket('B', 'one'))
    expect(handlers[1]).toHaveBeenCalledOnce()
  } finally {
    await client.close()
    await host.close()
    api.closeAllConnections()
    await new Promise<void>((ok) => api.close(() => ok()))
    await rm(pluginRoot, { recursive: true, force: true })
  }
})
