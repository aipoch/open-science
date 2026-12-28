import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'

import { ResponsesReasoningReplayStore } from './responses-reasoning-replay-store'
import { ResponsesToChatCompletionsBridge } from './responses-to-chat-completions-bridge'

type Json = Record<string, unknown>

// Drive the real loopback HTTP boundary; only the external provider is controlled.
const replayTarget = { baseUrl: 'https://provider.example/v1', model: 'deepseek-flash' }

const createReplayHarness = async (
  replies: Array<{ id?: string; message: Json; beforeReply?: () => Promise<void> }>,
  options: ConstructorParameters<typeof ResponsesToChatCompletionsBridge>[2] = {}
): Promise<{
  bridge: ResponsesToChatCompletionsBridge
  requests: Array<{ messages: Json[] }>
  post: (input: unknown, scope?: string | null) => Promise<Json[]>
}> => {
  const requests: Array<{ messages: Json[] }> = []
  const bridge = new ResponsesToChatCompletionsBridge(
    replayTarget,
    async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)))
      const reply = replies[requests.length - 1]
      await reply?.beforeReply?.()
      return Response.json({
        id: reply?.id,
        choices: [{ message: reply?.message ?? { role: 'assistant', content: 'done' } }]
      })
    },
    options
  )
  const connection = await bridge.start()
  return {
    bridge,
    requests,
    post: async (input, scope = 'session-a') => {
      const response = await fetch(`${connection.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          input,
          ...(scope ? { prompt_cache_key: scope } : {}),
          stream: false
        })
      })
      const body = await response.json()
      expect(response.status, JSON.stringify(body)).toBe(200)
      return body.output
    }
  }
}

const missingReasoning =
  'The `reasoning_content` in the thinking mode must be passed back to the API.'

describe('thinking-mode history through the Responses bridge', () => {
  it.each([
    { stream: false, content: '', callsTool: true },
    { stream: true, content: '', callsTool: true },
    { stream: false, content: 'I will inspect the Python and R environments.', callsTool: true },
    { stream: true, content: 'I will inspect the Python and R environments.', callsTool: true },
    { stream: false, content: 'Python is available.', callsTool: false },
    { stream: true, content: 'Python is available.', callsTool: false }
  ])(
    'replays reasoning with assistant text and tool calls (stream=$stream, content="$content")',
    async ({ stream, content, callsTool }) => {
      const reasoning = 'Inspect the available runtimes before answering.'
      const toolCall = {
        id: 'call-runtime',
        type: 'function',
        function: { name: 'list_notebook_runtimes', arguments: '{}' }
      }
      const requests: Array<{ messages: Array<Record<string, unknown>> }> = []
      const bridge = new ResponsesToChatCompletionsBridge(
        { baseUrl: 'https://provider.example/v1', model: 'deepseek-flash' },
        async (_url, init) => {
          const request = JSON.parse(String(init?.body))
          requests.push(request)
          if (requests.length > 1) {
            const assistants = request.messages.filter(
              (message: Record<string, unknown>) => message.role === 'assistant'
            )
            if (assistants.some((message: Record<string, unknown>) => !message.reasoning_content)) {
              return Response.json({ error: { message: missingReasoning } }, { status: 400 })
            }
            return Response.json({
              id: 'chat-next',
              choices: [{ message: { role: 'assistant', content: 'Python is available.' } }]
            })
          }
          if (!stream) {
            return Response.json({
              id: 'chat-runtime',
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content,
                    reasoning_content: reasoning,
                    ...(callsTool ? { tool_calls: [toolCall] } : {})
                  }
                }
              ]
            })
          }
          const chunk = (delta: unknown, finishReason: string | null = null): string =>
            `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`
          return new Response(
            chunk({ reasoning_content: reasoning }) +
              chunk({ content }) +
              (callsTool ? chunk({ tool_calls: [{ ...toolCall, index: 0 }] }) : '') +
              chunk({}, callsTool ? 'tool_calls' : 'stop') +
              'data: [DONE]\n\n',
            { headers: { 'content-type': 'text/event-stream' } }
          )
        }
      )
      const connection = await bridge.start()
      const post = (input: unknown, wantsStream: boolean): Promise<Response> =>
        fetch(`${connection.baseUrl}/responses`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            model: 'catalog-model',
            prompt_cache_key: 'runtime-session',
            input,
            tools: [
              { type: 'function', name: 'list_notebook_runtimes', parameters: { type: 'object' } }
            ],
            stream: wantsStream
          })
        })
      try {
        const user = {
          type: 'message',
          role: 'user',
          content: 'Inspect my Python and R environments.'
        }
        const first = await post([user], stream)
        expect(first.status).toBe(200)
        const firstBody = await first.text()
        const output = stream
          ? JSON.parse(
              firstBody
                .split('\n')
                .find(
                  (line) =>
                    line.startsWith('data: ') && line.includes('"type":"response.completed"')
                )!
                .slice(6)
            ).response.output
          : JSON.parse(firstBody).output
        const second = await post(
          [
            user,
            ...output,
            callsTool
              ? { type: 'function_call_output', call_id: toolCall.id, output: 'Python ready' }
              : { type: 'message', role: 'user', content: 'What about R?' }
          ],
          false
        )
        const secondBody = await second.text()
        if (callsTool)
          expect(
            requests[1].messages.find((message) => message.tool_calls)?.reasoning_content
          ).toBe(reasoning)
        expect(second.status, secondBody).toBe(200)
        expect(requests[1].messages.filter((message) => message.role === 'assistant')).toEqual([
          {
            role: 'assistant',
            ...(content ? { content: [{ type: 'text', text: content }] } : {}),
            reasoning_content: reasoning,
            ...(callsTool ? { tool_calls: [toolCall] } : {})
          }
        ])
      } finally {
        await bridge.close()
      }
    }
  )

  it('preserves four parallel calls, a failed R result, and later text-only reasoning', async () => {
    const tools = [
      'list_notebook_runtimes',
      'notebook_execute',
      'notebook_execute',
      'bash_execute'
    ].map((name, index) => ({
      id: `call-${index}`,
      type: 'function',
      function: { name, arguments: '{}' }
    }))
    const firstMessage = {
      role: 'assistant',
      content: 'Inspect Python and R.',
      reasoning_content: 'Inspect first.',
      tool_calls: tools
    }
    const secondMessage = {
      role: 'assistant',
      content: 'Python works; R failed.',
      reasoning_content: 'Explain the failed R startup.'
    }
    const h = await createReplayHarness([
      { id: 'first', message: firstMessage },
      { id: 'second', message: secondMessage }
    ])
    try {
      const user = { type: 'message', role: 'user', content: 'Inspect my runtimes.' }
      const first = await h.post([user])
      const results = tools.map((tool, index) => ({
        type: 'function_call_output',
        call_id: tool.id,
        output: index === 2 ? '{"status":"failed","error":"R startup failed"}' : 'ok'
      }))
      const second = await h.post([user, ...first, ...results])
      await h.post([
        user,
        ...first,
        ...results,
        ...second,
        { type: 'message', role: 'user', content: 'What can I try next?' }
      ])
      const assistants = h.requests[2].messages.filter((message) => message.role === 'assistant')
      expect(assistants).toEqual([
        { ...firstMessage, content: [{ type: 'text', text: firstMessage.content }] },
        { ...secondMessage, content: [{ type: 'text', text: secondMessage.content }] }
      ])
      expect(h.requests[1].messages.filter((message) => message.role === 'tool')).toEqual(
        results.map((result) => ({
          role: 'tool',
          tool_call_id: result.call_id,
          content: result.output
        }))
      )
    } finally {
      await h.bridge.close()
    }
  })

  it('keeps equal reasoning from distinct replies separate, including missing upstream IDs', async () => {
    const message = { role: 'assistant', content: 'Checking.', reasoning_content: 'Think.' }
    const toolCall = {
      id: 'tool',
      type: 'function',
      function: { name: 'inspect', arguments: '{}' }
    }
    const h = await createReplayHarness([
      { message },
      { message: { ...message, tool_calls: [toolCall] } }
    ])
    try {
      const first = await h.post('first')
      const second = await h.post(first)
      expect(first[0].id).not.toBe(second[0].id)
      // The same reply's tools may precede its text in Responses output. Neither ordering nor
      // identical text makes the earlier, distinct reply part of this tool-calling message.
      await h.post([...first, ...second.toReversed()])
      expect(h.requests[2].messages).toEqual([
        { ...message, content: [{ type: 'text', text: message.content }] },
        { ...message, content: [{ type: 'text', text: message.content }], tool_calls: [toolCall] }
      ])
    } finally {
      await h.bridge.close()
    }
  })

  it('isolates reused text IDs by Session and prunes items removed from the active history', async () => {
    const h = await createReplayHarness([
      { id: 'reused', message: { role: 'assistant', content: 'A', reasoning_content: 'Reason A' } },
      { id: 'reused', message: { role: 'assistant', content: 'B', reasoning_content: 'Reason B' } }
    ])
    try {
      const a = await h.post('first', 'session-a')
      const b = await h.post('first', 'session-b')
      await h.post(a, 'session-a')
      await h.post(b, 'session-b')
      expect(h.requests[2].messages[0].reasoning_content).toBe('Reason A')
      expect(h.requests[3].messages[0].reasoning_content).toBe('Reason B')
      await h.post('new branch', 'session-a')
      await h.post(a, 'session-a')
      expect(h.requests[5].messages[0]).not.toHaveProperty('reasoning_content')
    } finally {
      await h.bridge.close()
    }
  })

  it.each([{ reasoningCacheMaxEntries: 1 }, { reasoningCacheMaxCharacters: 3 }])(
    'bounds text reasoning with the existing cache quota (%j)',
    async (options) => {
      const h = await createReplayHarness(
        [
          { id: 'a', message: { role: 'assistant', content: 'A', reasoning_content: 'aaa' } },
          { id: 'b', message: { role: 'assistant', content: 'B', reasoning_content: 'bbb' } }
        ],
        options
      )
      try {
        const a = await h.post('first', 'session-a')
        const b = await h.post('first', 'session-b')
        await h.post(a, 'session-a')
        await h.post(b, 'session-b')
        expect(h.requests[2].messages[0]).not.toHaveProperty('reasoning_content')
        expect(h.requests[3].messages[0].reasoning_content).toBe('bbb')
      } finally {
        await h.bridge.close()
      }
    }
  )

  it('never replays text reasoning without a Session scope or after a provider switch', async () => {
    const h = await createReplayHarness([
      {
        id: 'unscoped',
        message: { role: 'assistant', content: 'A', reasoning_content: 'private' }
      },
      {
        id: 'scoped',
        message: { role: 'assistant', content: 'B', reasoning_content: 'scoped thought' }
      }
    ])
    try {
      const unscoped = await h.post('first', null)
      const scoped = await h.post('first')
      await h.post(unscoped, null)
      expect(h.requests[2].messages[0]).not.toHaveProperty('reasoning_content')
      h.bridge.setTarget({ baseUrl: 'https://other.example/v1', model: 'other' })
      await h.post(scoped)
      expect(h.requests[3].messages[0]).not.toHaveProperty('reasoning_content')
    } finally {
      await h.bridge.close()
    }
  })

  it.each([true, false])(
    'restores a completed bridge session after restart (thinking=%s)',
    async (thinking) => {
      const dataRoot = await mkdtemp(join(tmpdir(), 'responses-replay-'))
      const owner = { projectId: 'project', sessionId: 'app-session' }
      const body = { type: 'message', role: 'user', content: 'Read the image.' }
      const calls = ['call-one', 'call-two'].map((id) => ({
        id,
        type: 'function',
        function: { name: 'view_image', arguments: '{}' }
      }))
      const reasoning = 'Read both images before answering.'
      const first = await createReplayHarness(
        [
          {
            message: {
              role: 'assistant',
              content: 'Reading the images.',
              ...(thinking ? { reasoning_content: reasoning, tool_calls: calls } : {})
            }
          }
        ],
        { reasoningReplayStore: new ResponsesReasoningReplayStore(dataRoot) }
      )
      let second: Awaited<ReturnType<typeof createReplayHarness>> | undefined
      try {
        first.bridge.registerMcpSession('session-a', [], [], owner)
        const output = await first.post([body])
        expect(first.bridge.canResumeReasoning('session-a', owner)).toBe(true)
        await first.bridge.close()

        second = await createReplayHarness([], {
          reasoningReplayStore: new ResponsesReasoningReplayStore(dataRoot)
        })
        expect(
          second.bridge.canResumeReasoning('session-a', { ...owner, projectId: 'other' })
        ).toBe(false)
        expect(second.bridge.canResumeReasoning('session-a', owner)).toBe(true)
        second.bridge.registerMcpSession('session-a', [], [], owner)
        await second.post([
          body,
          ...output.toReversed(),
          ...(thinking
            ? calls.map(({ id }) => ({
                type: 'function_call_output',
                call_id: id,
                output: 'Image read.'
              }))
            : []),
          { type: 'message', role: 'user', content: 'What was in the image?' }
        ])
        expect(
          second.requests[0].messages.filter((message) => message.role === 'assistant')
        ).toEqual([
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'Reading the images.' }],
            ...(thinking ? { reasoning_content: reasoning, tool_calls: calls.toReversed() } : {})
          }
        ])

        second.bridge.setTarget({ ...replayTarget, model: 'other' })
        expect(second.bridge.canResumeReasoning('session-a', owner)).toBe(false)
        second.bridge.setTarget(replayTarget)
        expect(second.bridge.canResumeReasoning('session-a', owner)).toBe(false)
        await second.post([body, ...output])
        expect(second.bridge.canResumeReasoning('session-a', owner)).toBe(false)
      } finally {
        await Promise.all([first.bridge.close(), second?.bridge.close()])
        await rm(dataRoot, { recursive: true, force: true })
      }
    }
  )

  it('rejects a checkpoint when a concurrent turn evicts its reasoning history', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'responses-replay-'))
    const owner = { projectId: 'project', sessionId: 'app-session' }
    const input = { type: 'message', role: 'user', content: 'Read the image.' }
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const reasoningReply = {
      role: 'assistant',
      content: 'The image is blue.',
      reasoning_content: 'Read the image pixels.'
    }
    const h = await createReplayHarness(
      [
        { message: reasoningReply },
        {
          message: { role: 'assistant', content: 'The image is still blue.' },
          beforeReply: async () => {
            started.resolve()
            await release.promise
          }
        },
        { message: reasoningReply }
      ],
      {
        reasoningCacheMaxEntries: 1,
        reasoningReplayStore: new ResponsesReasoningReplayStore(dataRoot)
      }
    )
    try {
      h.bridge.registerMcpSession('session-a', [], [], owner)
      h.bridge.registerMcpSession('session-b', [], [], { ...owner, sessionId: 'other-session' })
      const output = await h.post([input])
      expect(h.bridge.canResumeReasoning('session-a', owner)).toBe(true)
      const continuation = h.post([input, ...output, input])
      await Promise.race([started.promise, continuation])
      try {
        expect(h.requests[1].messages.find(({ role }) => role === 'assistant')).toHaveProperty(
          'reasoning_content',
          reasoningReply.reasoning_content
        )
        await h.post([input], 'session-b')
      } finally {
        release.resolve()
        await continuation
      }
      expect(h.bridge.canResumeReasoning('session-a', owner)).toBe(false)
    } finally {
      await h.bridge.close()
      await rm(dataRoot, { recursive: true, force: true })
    }
  })

  it('rejects interrupted, evicted, corrupt and deleted checkpoints', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'responses-replay-'))
    const store = new ResponsesReasoningReplayStore(dataRoot)
    const owner = { projectId: 'project', sessionId: 'app-session' }
    try {
      store.begin('original', owner, 'target')?.complete([
        {
          itemIds: Array.from({ length: 4096 }, (_, i) => `["function_call","call-${i}"]`),
          text: 'Reasoning'
        }
      ])
      expect(store.canResume('original', owner, 'target')).toBe(true)
      store.begin('recent', owner, 'target')?.complete([])
      expect(store.canResume('original', owner, 'target')).toBe(false)

      const interrupted = store.begin('recent', owner, 'target')
      expect(interrupted?.previous).toEqual([])
      expect(new ResponsesReasoningReplayStore(dataRoot).canResume('recent', owner, 'target')).toBe(
        false
      )
      store.deleteSession(owner.projectId, owner.sessionId)
      interrupted?.complete([])
      expect(store.canResume('recent', owner, 'target')).toBe(false)

      store.begin('recent', owner, 'target')?.complete([])
      const db = new DatabaseSync(join(dataRoot, 'codex-bridge-cache', 'reasoning.sqlite'))
      try {
        db.exec("UPDATE reasoning_checkpoint_v1 SET snapshot = 'corrupt'")
      } finally {
        db.close()
      }
      expect(store.canResume('recent', owner, 'target')).toBe(false)
      store.begin('recent', owner, 'target')?.complete([])
      store.deleteProject(owner.projectId)
      expect(store.canResume('recent', owner, 'target')).toBe(false)
    } finally {
      await rm(dataRoot, { recursive: true, force: true })
    }
  })
})
