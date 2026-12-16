import { configureTestRuntimeMetadata } from '../../../test/runtime-metadata'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { UserSkillRepository, type BundledSkill } from '@aipoch/skills'
import { CodeBuddySkillAuthoring } from '../skills/codebuddy-skill-authoring'
import { NotebookLocalRpcServer } from './local-rpc-server'
import { NotebookRunRepository } from './repository'
import { healthyNotebookMemoryPolicy } from './memory-policy.test-support'
import { NotebookRuntimeService } from './runtime-service'

let storageRoot: string | undefined

afterEach(async () => {
  if (storageRoot) await rm(storageRoot, { recursive: true, force: true })
  storageRoot = undefined
})

const makeService = async (): Promise<NotebookRuntimeService> => {
  storageRoot = await mkdtemp(join(tmpdir(), 'os-rpc-skills-'))
  return new NotebookRuntimeService({
    memoryPolicy: healthyNotebookMemoryPolicy(),
    configRoot: storageRoot,
    dataRoot: storageRoot,
    projectId: 'project-a',
    repository: new NotebookRunRepository(storageRoot),
    executorFactory: () => ({
      execute: async () => ({
        status: 'completed',
        stdout: '',
        stderr: '',
        traceback: '',
        cwdAfter: storageRoot!,
        outputs: [],
        workingFiles: []
      }),
      shutdown: async () => ({ reaped: true })
    })
  })
}

describe('notebook RPC skillsCall route', () => {
  it('requires a session-bound control token', async () => {
    const dispatch = vi.fn(async () => [])
    const server = new NotebookLocalRpcServer(await makeService(), {
      transport: 'tcp',
      token: 'master',
      skillsService: { dispatch }
    })
    const connection = await server.ensureStarted()
    try {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: { authorization: 'Bearer master', 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'skillsCall', params: { op: 'list' } })
      })
      expect(response.status).toBe(401)
      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      await server.close()
    }
  })

  it('forwards sanitized params with server-owned session context', async () => {
    const dispatch = vi.fn(async () => ({ status: 'deleted' }))
    const server = new NotebookLocalRpcServer(await makeService(), {
      transport: 'tcp',
      skillsService: { dispatch }
    })
    const connection = await server.issueControlConnection(
      'trusted-session',
      'project-a',
      'root-frame-trusted-session'
    )
    try {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          method: 'skillsCall',
          params: {
            op: 'delete',
            name: 'demo',
            session_id: 'forged-session',
            projectId: 'forged-project'
          }
        })
      })
      expect(response.status).toBe(200)
      expect(dispatch).toHaveBeenCalledWith(
        { op: 'delete', params: { name: 'demo' } },
        { sessionId: 'trusted-session' }
      )
    } finally {
      connection.release()
      await server.close()
    }
  })

  it('does not expose host.skills when the owning framework disables it', async () => {
    const dispatch = vi.fn(async () => [])
    const server = new NotebookLocalRpcServer(await makeService(), {
      transport: 'tcp',
      skillsService: { dispatch },
      isHostSkillsAvailable: () => false
    })
    const connection = await server.issueControlConnection(
      'codebuddy-session',
      'project-a',
      'root-frame-codebuddy-session'
    )
    try {
      const capabilities = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ method: 'capabilitiesCall', params: {} })
      })
      await expect(capabilities.json()).resolves.toMatchObject({ result: { skills: false } })

      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ method: 'skillsCall', params: { op: 'list' } })
      })
      expect(response.status).toBe(403)
      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      connection.release()
      await server.close()
    }
  })
  it('binds new Skill publication to the confirmed foreground invocation and private draft', async () => {
    const runtime = await makeService()
    const users = new UserSkillRepository(storageRoot!)
    const creator: BundledSkill = {
      id: 'skill-creator',
      name: 'skill-creator',
      displayName: 'Skill Creator',
      description: 'Create Skills.',
      source: 'featured',
      updatedAt: '2026-08-09',
      sourceDir: join(process.cwd(), 'resources/skills/skill-creator')
    }
    let publish = false
    let release!: () => void
    const refresh = vi.fn()
    const authoring = new CodeBuddySkillAuthoring({
      storageRoot: storageRoot!,
      refresh,
      catalog: {
        list: async () => [creator, ...(await users.list())],
        withSkillRead: (id, read) =>
          id === creator.id ? read(creator) : users.withSkillReadLock(id, read),
        publishPersonalDirectory: async (name, path, overwrite) => {
          await new Promise<void>((resolve) => {
            release = resolve
          })
          return users.publishPersonalDirectory(name, path, overwrite)
        },
        deletePublished: (id) => users.delete(id)
      }
    })
    const key = {}
    const server = new NotebookLocalRpcServer(runtime, {
      transport: 'tcp',
      isHostSkillsAvailable: () => false,
      resolveSkillAuthoring: (_session, prompt, active) =>
        prompt === 'prompt' ? authoring.bind({ draft: key, publish }, active) : undefined
    })
    const connection = await server.issueControlConnection('owner', 'project-a', 'root-frame-owner')
    const begin = (
      executionMode: 'foreground' | 'background'
    ): ReturnType<typeof connection.beginControlInvocation> =>
      connection.beginControlInvocation({
        executionMode,
        originatingTurnId: 'prompt',
        turnId: 'turn',
        controlInvocationGeneration: 1,
        toolInvocationId: 'tool'
      })
    const call = async (
      nonce: string,
      op: string,
      params: Record<string, unknown> = {}
    ): Promise<{ status: number; result?: unknown }> => {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json',
          'x-open-science-control-invocation': nonce
        },
        body: JSON.stringify({
          method: op === 'caps' ? 'capabilitiesCall' : 'skillsCall',
          params: { op, ...params }
        })
      })
      return { ...((await response.json()) as object), status: response.status }
    }
    try {
      const background = begin('background')
      expect((await call(background.nonce, 'list')).status).toBe(403)
      background()
      const end = begin('foreground')
      const { nonce } = end
      expect(await call(nonce, 'caps')).toMatchObject({ result: { skills: true } })
      expect(await call(nonce, 'read', { name: 'skill-creator' })).toMatchObject({
        result: { origin: 'featured' }
      })
      const name = 'sample-creation'
      const content =
        '---\nname: sample-creation\ndescription: Test creation.\n---\nReview the input.'
      expect(await call(nonce, 'edit', { name, path: 'SKILL.md', content })).toMatchObject({
        result: { status: 'edited' }
      })
      expect(
        (await call(nonce, 'edit', { name: 'other', path: 'SKILL.md', content })).status
      ).not.toBe(200)
      expect(await call(nonce, 'validate', { name })).toMatchObject({ result: { valid: true } })
      expect((await call(nonce, 'publish', { name, overwrite: true })).status).not.toBe(200)
      expect((await call(nonce, 'publish', { name })).status).not.toBe(200)
      expect(await users.list()).toHaveLength(0)
      end()
      expect((await call(nonce, 'publish', { name })).status).toBe(403)
      const next = begin('foreground')
      publish = true
      expect((await call(next.nonce, 'edit', { name, content })).status).not.toBe(200)
      expect((await call(next.nonce, 'publish', { name, overwrite: true })).status).not.toBe(200)
      const publishing = call(next.nonce, 'publish', { name })
      await vi.waitFor(() => expect(release).toBeDefined())
      const queued = authoring
        .bind({ draft: key, publish: false }, () => true)
        .dispatch({ op: 'edit', params: { name, content, path: 'SKILL.md' } })
      const rejected = expect(queued).rejects.toThrow('already been published')
      release()
      await rejected
      expect(await publishing).toMatchObject({
        result: { id: 'personal-sample-creation' }
      })
      expect(await call(next.nonce, 'read', { name })).toMatchObject({
        result: { content, origin: 'personal' }
      })
      expect((await call(next.nonce, 'read', { name: 'other' })).status).not.toBe(200)
      expect(await call(next.nonce, 'read', { name: 'personal-sample-creation' })).toMatchObject({
        result: { content }
      })
      expect(refresh).toHaveBeenCalledOnce()
      const abandoned = authoring.bind({ draft: {}, publish: false }, () => true)
      await abandoned.dispatch({ op: 'edit', params: { name, path: 'SKILL.md', content } })
      await authoring.shutdown()
      expect(await readdir(join(storageRoot!, 'skill-authoring'))).toEqual([])
      expect(await users.list()).toHaveLength(1)
      await expect(abandoned.dispatch({ op: 'list', params: {} })).rejects.toThrow('expired')
      next()
    } finally {
      connection.release()
      await server.close()
    }
  })
})
configureTestRuntimeMetadata()
