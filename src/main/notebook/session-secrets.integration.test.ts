import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createNotebookMcpServer } from './mcp-server'
import { configureTestRuntimeMetadata } from '../../../test/runtime-metadata'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, it, vi } from 'vitest'
import {
  DEFAULT_ENV_VERSION,
  DEFAULT_R_ENV,
  rBin,
  rScriptBin,
  DEFAULT_PY_ENV,
  envPrefix,
  pythonBin,
  writeReadyMarker
} from '@aipoch/environment'
import { SessionSecretVault, SessionSecretRequestBroker } from '../session-secrets'
import { NotebookLocalRpcServer } from './local-rpc-server'
import { NotebookRuntimeService } from './runtime-service'
import { getRuntimeRoot } from './repository'
import { healthyNotebookMemoryPolicy } from './memory-policy.test-support'
import { NotebookKernelExecutor } from './kernel-executor'
import { NotebookShellProcessAdapter } from './shell-process'

configureTestRuntimeMetadata()
it.skipIf(process.platform === 'win32')(
  'authorizes only the bound turn and masks foreground kernel and shell results before persistence',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-grants-'))
    const scope = { projectId: 'default-project', sessionId: 'session-1' }
    const envVar = 'DEMO_API_TOKEN'
    const secret = 'q+/Z'
    const variants = [secret, encodeURIComponent(secret), Buffer.from(secret).toString('base64')]
    const broker = new SessionSecretRequestBroker(
      new SessionSecretVault(root, {
        isEncryptionAvailable: () => false,
        encryptString: () => {
          throw Error()
        },
        decryptString: () => {
          throw Error()
        }
      }),
      () => true,
      () => {}
    )
    const runtime = getRuntimeRoot(root)
    const interpreter = pythonBin(envPrefix(runtime, DEFAULT_PY_ENV))
    await mkdir(dirname(interpreter), { recursive: true })
    await symlink(
      execFileSync('python3', ['-c', 'import sys;print(sys.executable)'], {
        encoding: 'utf8'
      }).trim(),
      interpreter
    )
    writeReadyMarker(runtime, DEFAULT_ENV_VERSION, 'ready')
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: scope.projectId,
      shellProcess: new NotebookShellProcessAdapter(process.platform),
      executorFactory: () =>
        new NotebookKernelExecutor({
          pythonLoopPath: join(__dirname, '../../../resources/notebook/python_loop.py'),
          replLoopPath: join(__dirname, '../../../resources/notebook/repl_loop.js')
        })
    })
    const rpc = new NotebookLocalRpcServer(service, { sessionSecrets: broker, transport: 'tcp' })
    let hits = 0
    const endpoint = createServer((req, res) => {
      if (req.headers['x-test'] === secret) hits++
      res.end('ok')
    })
    endpoint.listen(0, '127.0.0.1')
    await once(endpoint, 'listening')
    const address = endpoint.address()
    const url = 'http://127.0.0.1:' + (typeof address === 'object' && address?.port)
    try {
      const conn = await rpc.issueSessionConnection(
        scope.sessionId,
        scope.projectId,
        'root',
        true,
        service.createExecutionIntent(scope)
      )
      rpc.setArtifactTurnBinding(scope.sessionId, {
        ownerExecutionId: 'turn',
        projectId: scope.projectId,
        provenanceContext: {
          rootFrameId: 'root',
          agentFrameId: 'root',
          messageBranchId: 'branch',
          runtimeSegmentId: 'runtime',
          promptMessageId: 'prompt'
        }
      })
      const server = createNotebookMcpServer({ ...conn, ...scope, workspaceCwd: root })
      const client = new Client({ name: 'notebook-test', version: '1.0.0' })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      try {
        const pending = client.callTool({
          name: 'request_session_secret',
          arguments: {
            envVar,
            purpose: 'Test the local endpoint',
            hostHint: 'x'.repeat(254),
            reason: 'missing'
          }
        })
        await vi.waitFor(() => expect(broker.replayPending().pending).toHaveLength(1))
        const request = broker.replayPending().pending[0]
        expect(request).toMatchObject({
          ...scope,
          sourceMessageId: 'prompt'
        })
        expect(request.hostHint).toBeUndefined()
        broker.command({ action: 'respond', id: request.id, value: secret })
        const response = await pending
        expect(JSON.stringify(response)).not.toContain(secret)
        expect(response.content).toEqual([
          { type: 'text', text: JSON.stringify({ status: 'granted', envVar }, null, 2) }
        ])

        const execute = async (name: string, args: Record<string, unknown>): Promise<string[]> => {
          const reply = await client.callTool({ name, arguments: args })
          const serialized = JSON.stringify(reply)
          for (const variant of variants) expect(serialized).not.toContain(variant)
          return (reply.content as { text: string }[]).map((block) => block.text)
        }
        const code = 'import os\nprint(os.getenv("DEMO_API_TOKEN", "absent"))'
        const missing = await execute('notebook_execute', { language: 'python', code })
        expect(missing[0]).toContain('absent')
        expect(missing[1]).toContain('requiredEnvVars')
        expect(missing[1]).toContain(envVar)
        const unrelated = await execute('repl_execute', {
          code: 'console.log("XDEMO_API_TOKEN DEMO_API_TOKEN_MORE")'
        })
        expect(unrelated).toHaveLength(1)
        const typo = await execute('repl_execute', {
          code: 'console.log("not dispatched")',
          requiredEnvVars: ['TYPO_KEY']
        })
        expect(typo[0]).toContain('requiredEnvVars')
        expect(typo.join('')).not.toContain(envVar)
        expect(typo[0]).not.toContain('not dispatched')
        const failed = await execute('bash_execute', { command: 'false' })
        expect(JSON.parse(failed[0]).exitCode).toBe(1)
        expect(failed).toHaveLength(1)
        const background = await execute('notebook_execute', {
          code,
          background: true,
          requiredEnvVars: [envVar]
        })
        expect(background.join('')).not.toContain(envVar)
        expect(background.join('')).toContain('foreground')
        const suggestion = await execute('request_session_secret', {
          envVar: 'ANOTHER_TOKEN',
          reason: 'missing',
          purpose: 'Another request'
        })
        expect(JSON.parse(suggestion[0])).toMatchObject({
          status: 'existing-credentials',
          availableEnvVars: [{ envVar }]
        })
        const requiredEnvVars = [envVar]
        const cases: [string, Record<string, string>][] = [
          [
            'repl_execute',
            {
              code: `const value = process.env.DEMO_API_TOKEN; await fetch("${url}", { headers: { "X-Test": value } }); console.log(value, encodeURIComponent(value))`
            }
          ],
          [
            'notebook_execute',
            {
              language: 'python',
              code: `import base64, urllib.request, os\nvalue = os.environ["DEMO_API_TOKEN"]\nos.environ["OMP_NUM_THREADS"] = value\nurllib.request.urlopen(urllib.request.Request("${url}",headers={"X-Test":value})).read()\nprint(value)`
            }
          ],
          [
            'bash_execute',
            {
              command: `curl -sS -H "X-Test: $DEMO_API_TOKEN" "${url}" && printf '%s' "$DEMO_API_TOKEN"`
            }
          ]
        ]
        for (const [method, args] of cases) {
          const result = await execute(method, { ...args, requiredEnvVars })
          expect(JSON.stringify(result)).toContain('[redacted]')
        }
        expect(hits).toBe(3)
        expect(
          JSON.stringify(
            await execute('notebook_execute', {
              language: 'python',
              code: 'raise ValueError(base64.b64encode(value.encode()).decode())'
            })
          )
        ).toContain('[redacted]')
        expect(
          JSON.stringify(await execute('repl_execute', { code: 'console.log(value)' }))
        ).toContain('[redacted]')
        broker.command({ ...scope, action: 'revoke', envVar })
        for (const [method, args] of [
          ['repl_execute', { code: 'console.log(process.env.DEMO_API_TOKEN ?? "gone")' }],
          [
            'notebook_execute',
            { language: 'python', code: 'print(os.getenv("DEMO_API_TOKEN","gone"))' }
          ],
          ['bash_execute', { command: 'printf "%s" "${DEMO_API_TOKEN-gone}"' }]
        ] as const)
          expect(JSON.stringify(await execute(method, args))).toContain('gone')
      } finally {
        await client.close()
        await server.close()
      }
      const files = (await readdir(root, { recursive: true })).filter((x) => x.endsWith('.json'))
      expect(files.some((file) => file.endsWith('run.json'))).toBe(true)
      let checkedSnapshot = false
      for (const file of files) {
        const record = await readFile(join(root, file), 'utf8')
        for (const variant of variants) expect(record).not.toContain(variant)
        expect(record).not.toContain('Granted session variables')
        expect(record).not.toContain('credentialNotice')
        if (record.includes('"OMP_NUM_THREADS"') && record.includes('[redacted]'))
          checkedSnapshot = true
        if (file.endsWith('run.json')) expect(record).toContain('[redacted]')
      }
      expect(checkedSnapshot).toBe(true)
    } finally {
      endpoint.closeAllConnections()
      endpoint.close()
      await rpc.close()
      await service.shutdownSession(scope.sessionId)
      broker.dispose()
      await rm(root, { force: true, recursive: true, maxRetries: 5 })
    }
  },
  60000
)

it.skipIf(!process.env.OPEN_SCIENCE_TEST_R_ENV)(
  'restores the R environment on an error and masks captured values',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-grants-r-'))
    const scope = { projectId: 'project', sessionId: 'session' }
    const envVar = 'DEMO_API_TOKEN'
    const secret = 'Demo_8Zx+31/Example'
    const broker = new SessionSecretRequestBroker(
      new SessionSecretVault(root, {
        isEncryptionAvailable: () => false,
        encryptString: () => {
          throw Error()
        },
        decryptString: () => {
          throw Error()
        }
      }),
      () => true,
      () => {}
    )
    const runtimeRoot = join(root, 'runtime')
    const prefix = envPrefix(runtimeRoot, DEFAULT_R_ENV)
    const executor = new NotebookKernelExecutor({
      rLoopPath: join(__dirname, '../../../resources/notebook/r_loop.R')
    })
    try {
      for (const bin of [rBin, rScriptBin]) {
        await mkdir(dirname(bin(prefix)), { recursive: true })
        await symlink(bin(process.env.OPEN_SCIENCE_TEST_R_ENV!), bin(prefix))
      }
      const request = {
        ...scope,
        cwd: root,
        dataRoot: root,
        notebookSessionRoot: root,
        runtimeRoot,
        language: 'r' as const
      }
      const pending = broker.request(
        scope,
        'user',
        { envVar, purpose: 'Test R', reason: 'missing' },
        new AbortController().signal
      )
      broker.command({ action: 'respond', id: broker.replayPending().pending[0].id, value: secret })
      await pending
      const output = await executor.execute({
        ...request,
        resolveSessionEnv: broker.select(scope, [envVar]),
        code: 'stop(Sys.getenv("DEMO_API_TOKEN"))'
      })
      expect(output.traceback).toContain('[redacted]')
      expect(JSON.stringify(output)).not.toContain(secret)
      const next = await executor.execute({
        ...request,
        code: 'cat(Sys.getenv("DEMO_API_TOKEN", unset="gone"))'
      })
      expect(next.stdout).toBe('gone')
    } finally {
      broker.dispose()
      await executor.shutdown()
      await rm(root, { recursive: true, force: true, maxRetries: 5 })
    }
  },
  30000
)
