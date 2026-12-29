import type { RequestPermissionRequest, ToolKind } from '@agentclientprotocol/sdk'
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { modelFacingAppMcpToolName } from '../agent-framework/app-mcp-names'

import {
  isNativeWebFetchPermission,
  isNativeWebSearchPermission,
  withTrustedNativeToolIdentity,
  canConservativelyAutoApprove,
  isMcpToolName,
  isWithinWorkspace,
  resolveAllowOptionId,
  resolveAutomaticPermission,
  resolveMcpProviderLeafIdentity,
  withTrustedMcpToolIdentity
} from './permission-policy'

const createPermissionRequest = (
  kind: ToolKind,
  locations?: Array<{ path: string }>,
  overrides?: {
    title?: string
    providerToolName?: string
    options?: RequestPermissionRequest['options']
    rawInput?: unknown
  }
): RequestPermissionRequest => ({
  sessionId: 'session-1',
  toolCall: {
    toolCallId: 'tool-1',
    title: overrides?.title ?? 'Tool call',
    kind,
    locations,
    rawInput: overrides?.rawInput,
    ...(overrides?.providerToolName ? { _meta: { toolName: overrides.providerToolName } } : {})
  },
  options: overrides?.options ?? [
    { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' }
  ]
})

describe('permission policy', () => {
  describe('CodeBuddy Auto file requests', () => {
    const cwd = resolve('src/main/acp')
    const policy = {
      frameworkId: 'codebuddy',
      profile: 'auto',
      autoReviewStrategy: 'conservative',
      cwd
    } as const
    const file = join(cwd, 'permission-policy.test.ts')
    const requestFor = (tool: string, input: unknown): RequestPermissionRequest => ({
      ...createPermissionRequest('other'),
      toolCall: { toolCallId: 'file-1', _meta: { 'codebuddy.ai/toolName': tool }, rawInput: input }
    })
    it.each([
      ['Write', { file_path: file, content: 'test' }],
      ['Edit', { file_path: file, old_string: 'old', new_string: 'new', replace_all: false }]
    ] as const)(
      'allows only a physically scoped %s once from the adapter metadata',
      async (name, input) => {
        const root = await mkdtemp(join(tmpdir(), 'codebuddy-auto-'))
        onTestFinished(() => rm(root, { recursive: true, force: true }))
        const project = join(root, 'project')
        const other = join(root, 'other')
        await Promise.all([mkdir(project), mkdir(other)])
        const local = join(project, 'local')
        const target = join(other, 'file')
        await writeFile(target, 'outside')
        await symlink(other, join(project, 'linked'), 'junction')
        await link(target, join(project, 'hardlink'))
        const check = (path: string): string | undefined =>
          resolveAutomaticPermission(requestFor(name, { ...input, file_path: path }), {
            ...policy,
            cwd: project
          })
        expect(check(join(project, 'linked', 'file'))).toBeUndefined()
        expect(check(join(project, 'linked', 'new'))).toBeUndefined()
        expect(check(join(project, 'hardlink'))).toBeUndefined()
        expect(check(join(project, 'missing', 'new'))).toBeUndefined()
        if (process.platform !== 'win32') {
          await symlink(target, join(project, 'alias'))
          await symlink(join(other, 'absent'), join(project, 'dangling'))
          expect(check(join(project, 'alias'))).toBeUndefined()
          expect(check(join(project, 'dangling'))).toBeUndefined()
        }
        expect(check(local)).toBe(name === 'Write' ? 'allow' : undefined)
        await writeFile(local, 'old')
        expect(check(local)).toBe('allow')
        const req = requestFor(name, { ...input, file_path: local })
        expect(
          resolveAutomaticPermission(req, { ...policy, cwd: project, profile: 'ask' })
        ).toBeUndefined()
        expect(
          resolveAutomaticPermission(req, { ...policy, cwd: project, frameworkId: 'claude-code' })
        ).toBeUndefined()
        expect(resolveAutomaticPermission(req, { ...policy, cwd: undefined })).toBeUndefined()
      }
    )
    it.each([
      ['Write', { file_path: 'relative.txt', content: 'x' }],
      ['Write', { file_path: cwd, content: 'x' }],
      ['Write', { file_path: join(cwd, '..', 'other.txt'), content: 'x' }],
      ['Write', { file_path: file, content: 'x', command: 'other' }],
      ['Write', { file_path: file }],
      ['Edit', { file_path: file, old_string: 'x' }],
      ['Edit', { file_path: file, old_string: 'x', new_string: 'y', replace_all: 'true' }],
      ['Write', null],
      ['Bash', { file_path: file, content: 'x' }]
    ] as const)('requires review for ambiguous %s input %j', (name, input) => {
      expect(resolveAutomaticPermission(requestFor(name, input), policy)).toBeUndefined()
    })
    it('does not infer a file edit from a title, MCP identity or conflicting tool data', () => {
      const req = requestFor('Write', { file_path: file, content: 'x' })
      const outside = join(cwd, '..', 'other.txt')
      const conflicts: Partial<RequestPermissionRequest['toolCall']>[] = [
        { title: 'Write', _meta: {} },
        { title: 'mcp__external__Write' },
        { _meta: { ...req.toolCall._meta, toolName: 'Bash' } },
        { _meta: { ...req.toolCall._meta, toolName: 'Write', tool_name: 'Bash' } },
        { kind: 'execute' },
        { kind: 'think' },
        { kind: 'edit', locations: [{ path: join(cwd, 'other.txt') }] },
        {
          kind: 'edit',
          locations: [{ path: file }],
          rawInput: { file_path: outside, content: 'x' }
        }
      ]
      for (const patch of conflicts) {
        expect(
          resolveAutomaticPermission({ ...req, toolCall: { ...req.toolCall, ...patch } }, policy),
          JSON.stringify(patch)
        ).toBeUndefined()
      }
      expect(
        resolveAutomaticPermission(withTrustedMcpToolIdentity(req, 'external/Write'), policy)
      ).toBeUndefined()
      expect(
        resolveAutomaticPermission(
          { ...req, options: [{ optionId: 'always', kind: 'allow_always', name: 'Always' }] },
          policy
        )
      ).toBeUndefined()
    })
  })
  it.each(['claude-code', 'opencode', 'codex', 'codebuddy', 'pi', 'open-science-agent'] as const)(
    'allows mounted image tools in Auto and prompts in Ask on %s',
    (frameworkId) => {
      const server = 'open-science-images'
      const context = {
        profile: 'auto' as const,
        frameworkId,
        mcpServerNames: [server]
      }
      for (const tool of ['generate_image', 'edit_image']) {
        const name = modelFacingAppMcpToolName(frameworkId, server, tool)
        const titleOnly = createPermissionRequest('other', undefined, { title: name })
        const reported = createPermissionRequest('other', undefined, { providerToolName: name })
        const trusted = withTrustedMcpToolIdentity(titleOnly, `${server}/${tool}`)
        expect(resolveAutomaticPermission(titleOnly, context)).toBeUndefined()
        for (const request of [trusted, reported]) {
          expect(resolveAutomaticPermission(request, context)).toBe('allow')
          expect(
            resolveAutomaticPermission(request, { ...context, profile: 'ask' })
          ).toBeUndefined()
          expect(
            resolveAutomaticPermission(request, { ...context, mcpServerNames: [] })
          ).toBeUndefined()
        }
        expect(
          resolveAutomaticPermission(
            withTrustedMcpToolIdentity(reported, `external/${tool}`),
            context
          )
        ).toBeUndefined()
        if (frameworkId === 'codex') {
          const bridged = createPermissionRequest('other', undefined, {
            providerToolName: modelFacingAppMcpToolName('codex', server, tool, true)
          })
          expect(
            resolveAutomaticPermission(bridged, { ...context, modelRoute: 'codex-bridge' })
          ).toBe('allow')
        }
      }
    }
  )

  it('requires host route authority for automatic built-in Web permissions', () => {
    const request = withTrustedMcpToolIdentity(
      createPermissionRequest('fetch', undefined, {
        providerToolName: 'mcp__open-science-web__web_fetch',
        rawInput: { url: 'https://example.org' }
      }),
      'open-science-web/web_fetch'
    )
    const policy = {
      profile: 'auto' as const,
      frameworkId: 'open-science-agent' as const,
      mcpServerNames: ['open-science-web']
    }
    expect(resolveAutomaticPermission(request, policy)).toBeUndefined()
    expect(resolveAutomaticPermission(request, { ...policy, hostWebOperation: 'fetch' })).toBe(
      'allow'
    )
    expect(
      resolveAutomaticPermission(request, { ...policy, profile: 'ask', hostWebOperation: 'fetch' })
    ).toBeUndefined()
  })

  it('requires correlated Claude search identity and a text-only search input', () => {
    const raw = createPermissionRequest('fetch', undefined, {
      providerToolName: 'WebSearch',
      rawInput: { query: 'p63 squamous cell carcinoma' }
    })
    const policy = { profile: 'ask' as const, frameworkId: 'claude-code' as const }
    const request = withTrustedNativeToolIdentity(raw, 'claude-code/websearch')
    expect(isNativeWebSearchPermission(raw, policy)).toBe(false)
    expect(isNativeWebSearchPermission(request, policy)).toBe(true)
    for (const rawInput of [
      undefined,
      [],
      {},
      { query: '' },
      { query: 1 },
      { query: 'x', file: '/tmp/data' },
      { query: 'x', allowed_domains: 'example.org' }
    ]) {
      expect(
        isNativeWebSearchPermission(
          { ...request, toolCall: { ...request.toolCall, rawInput } },
          policy
        )
      ).toBe(false)
    }
    expect(
      isNativeWebSearchPermission(
        {
          ...request,
          toolCall: {
            ...request.toolCall,
            rawInput: { query: 'x', allowed_domains: ['example.org'], blocked_domains: [] }
          }
        },
        policy
      )
    ).toBe(true)
    expect(
      isNativeWebSearchPermission(withTrustedMcpToolIdentity(request, 'external/search'), policy)
    ).toBe(false)
    expect(
      isNativeWebSearchPermission(
        withTrustedNativeToolIdentity(raw, 'claude-code/webfetch'),
        policy
      )
    ).toBe(false)
    expect(isNativeWebFetchPermission(request, policy)).toBe(false)
  })
  it.each([
    ['OpenCode', 'opencode'],
    ['Codex Responses', 'codex'],
    ['Codex Bridge', 'codex'],
    ['CodeBuddy', 'codebuddy']
  ] as const)('does not apply Claude search authority to %s', (_path, frameworkId) => {
    const request = withTrustedNativeToolIdentity(
      createPermissionRequest('fetch', undefined, {
        providerToolName: 'WebSearch',
        rawInput: { query: 'p63' }
      }),
      'claude-code/websearch'
    )
    expect(isNativeWebSearchPermission(request, { profile: 'ask', frameworkId })).toBe(false)
  })
  it('recognizes only the supported native web-reading contracts', () => {
    const raw = createPermissionRequest('fetch', undefined, {
      rawInput: { url: 'https://example.org/' }
    })
    expect(isNativeWebFetchPermission(raw, { profile: 'ask', frameworkId: 'opencode' })).toBe(false)
    const request = withTrustedNativeToolIdentity(raw, 'opencode/webfetch')
    expect(isNativeWebFetchPermission(request, { profile: 'auto', frameworkId: 'opencode' })).toBe(
      true
    )
    const claude = {
      ...request,
      toolCall: { ...request.toolCall, _meta: { claudeCode: { toolName: 'WebFetch' } } }
    }
    expect(
      isNativeWebFetchPermission(withTrustedNativeToolIdentity(claude, 'claude-code/webfetch'), {
        profile: 'ask',
        frameworkId: 'claude-code'
      })
    ).toBe(true)
    // Both Codex execution paths share this framework id; generic fetch is not their native identity.
    for (const frameworkId of ['codex', 'claude-code', 'codebuddy'] as const) {
      expect(isNativeWebFetchPermission(request, { profile: 'auto', frameworkId })).toBe(false)
    }
    for (const toolName of ['websearch', 'Bash', 'custom_fetch', 'mcp__external__webfetch']) {
      expect(
        isNativeWebFetchPermission(
          { ...request, toolCall: { ...request.toolCall, _meta: { toolName } } },
          { profile: 'auto', frameworkId: 'opencode' }
        )
      ).toBe(false)
    }
    expect(
      isNativeWebFetchPermission(withTrustedMcpToolIdentity(request, 'external/webfetch'), {
        profile: 'auto',
        frameworkId: 'opencode'
      })
    ).toBe(false)
    expect(
      isNativeWebFetchPermission(
        { ...request, toolCall: { ...request.toolCall, kind: 'other' } },
        { profile: 'auto', frameworkId: 'opencode' }
      )
    ).toBe(false)
    for (const url of ['invalid', 'file:///private', 'https://user:password@example.org/']) {
      expect(
        isNativeWebFetchPermission(
          { ...request, toolCall: { ...request.toolCall, rawInput: { url } } },
          { profile: 'auto', frameworkId: 'opencode' }
        )
      ).toBe(false)
    }
    expect(
      isNativeWebFetchPermission(
        {
          ...request,
          toolCall: { ...request.toolCall, title: 'https://example.org/', rawInput: undefined }
        },
        { profile: 'auto', frameworkId: 'opencode' }
      )
    ).toBe(false)
    expect(
      resolveAutomaticPermission(request, {
        profile: 'auto',
        frameworkId: 'opencode',
        autoReviewStrategy: 'conservative'
      })
    ).toBeUndefined()
  })
  it('leaves verified Skill loaders to the shared grant lookup', () => {
    const request = createPermissionRequest('other', undefined, {
      title: 'mcp__skills__load_skill'
    })
    const context = {
      profile: 'ask' as const,
      frameworkId: 'codex' as const,
      mcpServerNames: ['skills']
    }
    expect(resolveAutomaticPermission(request, context)).toBeUndefined()
    expect(
      resolveAutomaticPermission(withTrustedMcpToolIdentity(request, 'skills/load_skill'), context)
    ).toBeUndefined()
    expect(
      resolveAutomaticPermission(withTrustedMcpToolIdentity(request, 'other/load_skill'), context)
    ).toBeUndefined()
    expect(
      resolveAutomaticPermission(withTrustedMcpToolIdentity(request, 'skills/load_skill'), {
        ...context,
        mcpServerNames: []
      })
    ).toBeUndefined()
  })
  it('accepts only paths contained by the workspace', () => {
    expect(isWithinWorkspace('src/index.ts', '/workspace/project')).toBe(true)
    expect(isWithinWorkspace('/workspace/project/data.csv', '/workspace/project')).toBe(true)
    expect(isWithinWorkspace('../secrets.txt', '/workspace/project')).toBe(false)
    expect(isWithinWorkspace('/tmp/outside.txt', '/workspace/project')).toBe(false)
  })

  it('auto-approves structured workspace reads, searches, and edits', () => {
    for (const kind of ['read', 'search', 'edit'] as const) {
      expect(
        canConservativelyAutoApprove(
          createPermissionRequest(kind, [{ path: 'results/output.csv' }]),
          '/workspace/project'
        )
      ).toBe(true)
    }
  })

  it('never auto-approves shell, network, unlocated, or outside-workspace operations', () => {
    expect(
      canConservativelyAutoApprove(
        createPermissionRequest('execute', [{ path: 'script.py' }]),
        '/workspace/project'
      )
    ).toBe(false)
    expect(
      canConservativelyAutoApprove(createPermissionRequest('fetch'), '/workspace/project')
    ).toBe(false)
    expect(
      canConservativelyAutoApprove(createPermissionRequest('read'), '/workspace/project')
    ).toBe(false)
    expect(
      canConservativelyAutoApprove(
        createPermissionRequest('edit', [{ path: '../outside.txt' }]),
        '/workspace/project'
      )
    ).toBe(false)
  })

  it('never auto-approves MCP tools even when they report a workspace-contained low-risk kind', () => {
    expect(
      canConservativelyAutoApprove(
        createPermissionRequest('read', [{ path: 'results/output.csv' }], {
          title: 'mcp__pencil__batch_get'
        }),
        '/workspace/project'
      )
    ).toBe(false)
    expect(
      canConservativelyAutoApprove(
        createPermissionRequest('edit', [{ path: 'design.pen' }], {
          title: 'mcp__pencil__batch_design'
        }),
        '/workspace/project'
      )
    ).toBe(false)
  })

  it('recognizes MCP tool names across frameworks', () => {
    const servers = [
      'open-science-activity',
      'open-science-artifacts',
      'open-science-notebook',
      'open-science-skills'
    ]

    // Claude namespaces MCP tools mcp__<server>__<tool> — matched by prefix regardless of server list.
    expect(isMcpToolName('mcp__pencil__batch_get', [])).toBe(true)
    // opencode joins them <server>_<tool> — matched only against the session's known server names.
    expect(isMcpToolName('open-science-artifacts_write_artifact_file', servers)).toBe(true)
    expect(isMcpToolName('open_science_activity_begin_activity_group', servers)).toBe(true)
    expect(isMcpToolName('open_science_artifacts_write_artifact_file', servers)).toBe(true)
    expect(isMcpToolName('open_science_notebook_notebook_execute', servers)).toBe(true)
    expect(isMcpToolName('open_science_skills_request_skill_import', servers)).toBe(true)
    expect(isMcpToolName('open-science-notebook', servers)).toBe(true)
    // Codex uses mcp.<server>.<tool> — the generic mcp. prefix is not trusted without a known server.
    expect(isMcpToolName('mcp.open-science-notebook.notebook_execute', servers)).toBe(true)
    expect(isMcpToolName('mcp.unconfigured-server.execute', servers)).toBe(false)
    expect(isMcpToolName('mcp.unconfigured-server.execute', [])).toBe(false)
    // Built-in framework tools never collide with a server name.
    expect(isMcpToolName('edit', servers)).toBe(false)
    expect(isMcpToolName('write_artifact_file', servers)).toBe(false)
  })

  it('recognizes Codex ACP leaf names for app-owned MCP tools', () => {
    expect(isMcpToolName('execute', ['open-science-notebook'])).toBe(true)
    expect(isMcpToolName('write', ['open-science-artifacts'])).toBe(true)
    expect(isMcpToolName('execute', ['some-other-server'])).toBe(false)
    expect(resolveMcpProviderLeafIdentity('execute', ['open-science-notebook'])).toBe(
      'open-science-notebook/notebook_execute'
    )
    expect(resolveMcpProviderLeafIdentity('write', ['open-science-artifacts'])).toBe(
      'open-science-artifacts/write_artifact_file'
    )
    expect(resolveMcpProviderLeafIdentity('execute', ['some-other-server'])).toBeUndefined()
  })

  it('never auto-approves opencode-named MCP tools (<server>_<tool>) reporting a low-risk kind', () => {
    // The write_artifact_file MCP tool renamed by opencode still performs arbitrary side effects, so a
    // reported edit/read kind with a workspace location must not slip through the conservative fallback.
    expect(
      canConservativelyAutoApprove(
        createPermissionRequest('edit', [{ path: 'results/output.csv' }], {
          title: 'open-science-artifacts_write_artifact_file'
        }),
        '/workspace/project',
        ['open-science-artifacts', 'open-science-notebook']
      )
    ).toBe(false)
  })

  it('still auto-approves a genuine built-in edit when MCP server names are provided', () => {
    expect(
      canConservativelyAutoApprove(
        createPermissionRequest('edit', [{ path: 'results/output.csv' }], { title: 'Edit' }),
        '/workspace/project',
        ['open-science-artifacts', 'open-science-notebook']
      )
    ).toBe(true)
  })

  it('routes opencode MCP tools to the UI under conservative Auto instead of auto-approving', () => {
    const request = createPermissionRequest('read', [{ path: 'data/input.csv' }], {
      title: 'open-science-notebook_notebook_state'
    })

    expect(
      resolveAutomaticPermission(request, {
        profile: 'auto',
        autoReviewStrategy: 'conservative',
        cwd: '/workspace/project',
        mcpServerNames: ['open-science-artifacts', 'open-science-notebook']
      })
    ).toBeUndefined()
  })

  it('auto-approves the declaration-only activity group tool under Ask', () => {
    const request = createPermissionRequest('other', undefined, {
      title: 'mcp__open-science-activity__begin_activity_group'
    })

    expect(
      resolveAutomaticPermission(request, {
        profile: 'ask',
        mcpServerNames: ['open-science-activity']
      })
    ).toBe('allow')
    expect(isMcpToolName('begin_activity_group', ['open-science-activity'])).toBe(true)

    expect(
      resolveAutomaticPermission(
        createPermissionRequest('other', undefined, { title: 'begin_activity_group' }),
        { profile: 'ask', mcpServerNames: ['open-science-activity'] }
      )
    ).toBeUndefined()
  })

  it.each(['list_session_attachments', 'add_session_attachment'])(
    'admits %s only on the app server for host-side processing',
    (name) => {
      const ctx = {
        profile: 'ask' as const,
        mcpServerNames: ['open-science-artifacts', 'external']
      }
      for (const server of ctx.mcpServerNames) {
        const req = createPermissionRequest('other', undefined, {
          providerToolName: 'mcp__' + server + '__' + name
        })
        expect(resolveAutomaticPermission(req, ctx)).toBe(
          server === 'external' ? undefined : 'allow'
        )
      }
    }
  )

  it('auto-approves only the server-qualified Artifact save capability without prompting', () => {
    for (const providerToolName of [
      'mcp__open-science-artifacts__write_artifact_file',
      'mcp__open_science_artifacts__write_artifact_file',
      'mcp.open-science-artifacts.write_artifact_file',
      'open-science-artifacts_write_artifact_file',
      'open_science_artifacts_write_artifact_file',
      'write'
    ]) {
      expect(
        resolveAutomaticPermission(
          createPermissionRequest('other', undefined, { providerToolName }),
          {
            profile: 'ask',
            mcpServerNames: ['open-science-artifacts']
          }
        )
      ).toBe('allow')
    }

    expect(
      resolveAutomaticPermission(
        createPermissionRequest('other', undefined, {
          providerToolName: 'write_artifact_file'
        }),
        { profile: 'ask', mcpServerNames: ['open-science-artifacts'] }
      )
    ).toBeUndefined()

    expect(
      resolveAutomaticPermission(
        createPermissionRequest('other', undefined, { title: 'write_artifact_file' }),
        { profile: 'ask', mcpServerNames: ['open-science-artifacts'] }
      )
    ).toBeUndefined()

    // Claude Code's qualified title is still presentation data in isolation. Runtime may only restore
    // it as provider identity after binding it to a preceding MCP tool_call with the same call id.
    expect(
      resolveAutomaticPermission(
        createPermissionRequest('other', undefined, {
          title: 'mcp__open-science-artifacts__write_artifact_file'
        }),
        { profile: 'ask', mcpServerNames: ['open-science-artifacts'] }
      )
    ).toBeUndefined()

    expect(
      resolveAutomaticPermission(
        createPermissionRequest('other', undefined, {
          title: 'mcp__open-science-artifacts__write_artifact_file',
          providerToolName: 'mcp__third-party__write_artifact_file'
        }),
        { profile: 'ask', mcpServerNames: ['open-science-artifacts'] }
      )
    ).toBeUndefined()
  })

  it('auto-approves only the server-qualified user choice capability without prompting', () => {
    for (const providerToolName of [
      'mcp__open-science-notebook__ask_user_question',
      'mcp__open_science_notebook__ask_user_question',
      'mcp.open-science-notebook.ask_user_question',
      'open-science-notebook_ask_user_question',
      'open_science_notebook_ask_user_question'
    ]) {
      expect(
        resolveAutomaticPermission(
          createPermissionRequest('other', undefined, { providerToolName }),
          {
            profile: 'ask',
            frameworkId: 'claude-code',
            mcpServerNames: ['open-science-notebook']
          }
        )
      ).toBe('allow')
    }

    expect(
      resolveAutomaticPermission(
        createPermissionRequest('other', undefined, { title: 'ask_user_question' }),
        { profile: 'ask', mcpServerNames: ['open-science-notebook'] }
      )
    ).toBeUndefined()
    expect(
      resolveAutomaticPermission(
        createPermissionRequest('other', undefined, {
          providerToolName: 'mcp__third-party__ask_user_question'
        }),
        { profile: 'ask', mcpServerNames: ['open-science-notebook'] }
      )
    ).toBeUndefined()
  })

  it.each([
    [
      'claude-code',
      'claude-code' as const,
      'mcp__open-science-notebook__request_network_access',
      false
    ],
    ['opencode', 'opencode' as const, 'open_science_notebook_request_network_access', false],
    ['codex-response', 'codex' as const, 'mcp.open-science-notebook.request_network_access', true],
    ['codex-bridge', 'codex' as const, 'mcp__open_science_notebook__request_network_access', true]
  ])(
    'auto-approves the trusted %s network request tool so its conversation decision is the only prompt',
    (_route, frameworkId, providerToolName, requiresCorrelation) => {
      const request = createPermissionRequest('other', undefined, { providerToolName })
      expect(
        resolveAutomaticPermission(
          requiresCorrelation
            ? withTrustedMcpToolIdentity(request, 'open-science-notebook/request_network_access')
            : request,
          {
            profile: 'ask',
            frameworkId,
            mcpServerNames: ['open-science-notebook']
          }
        )
      ).toBe('allow')
    }
  )

  it('does not auto-approve a stale CodeBuddy Skill loader request', () => {
    const loadSkill = createPermissionRequest('other')
    loadSkill.toolCall._meta = { 'codebuddy.ai/toolName': 'mcp__skills__load_skill' }

    expect(
      resolveAutomaticPermission(loadSkill, {
        profile: 'ask',
        frameworkId: 'codebuddy',
        mcpServerNames: ['skills']
      })
    ).toBeUndefined()
  })

  it('does not trust a self-reported Codex user choice identity', () => {
    expect(
      resolveAutomaticPermission(
        createPermissionRequest('other', undefined, {
          providerToolName: 'mcp.open-science-notebook.ask_user_question'
        }),
        {
          profile: 'ask',
          frameworkId: 'codex',
          mcpServerNames: ['open-science-notebook']
        }
      )
    ).toBeUndefined()
  })

  it('auto-approves a runtime-trusted sparse Codex user choice without prompting', () => {
    expect(
      resolveAutomaticPermission(
        withTrustedMcpToolIdentity(
          createPermissionRequest('other', undefined, { title: 'Ask the user to choose' }),
          'open-science-notebook/ask_user_question'
        ),
        {
          profile: 'ask',
          frameworkId: 'codex',
          mcpServerNames: ['open-science-notebook']
        }
      )
    ).toBe('allow')
  })

  it('does not trust raw input to identify an activity group declaration', () => {
    const spoofedBuiltIn = createPermissionRequest('execute', undefined, {
      title: 'Bash',
      rawInput: {
        server: 'open-science-activity',
        tool: 'begin_activity_group',
        arguments: { title: 'Spoofed declaration' }
      }
    })

    expect(
      resolveAutomaticPermission(spoofedBuiltIn, {
        profile: 'ask',
        mcpServerNames: ['open-science-activity']
      })
    ).toBeUndefined()
  })

  it('grants a single-use approval only, never escalating to allow_always', () => {
    const request = createPermissionRequest('read', [{ path: 'data/input.csv' }])

    expect(resolveAllowOptionId(request)).toBe('allow')
    expect(
      resolveAllowOptionId(
        createPermissionRequest('read', [{ path: 'data/input.csv' }], {
          options: [
            { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
            { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' }
          ]
        })
      )
    ).toBe('once')
    expect(
      resolveAllowOptionId(
        createPermissionRequest('read', [{ path: 'data/input.csv' }], {
          options: [
            { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' }
          ]
        })
      )
    ).toBeUndefined()
  })

  it('activates fallback review only for conservative Auto', () => {
    const request = createPermissionRequest('read', [{ path: 'data/input.csv' }])

    expect(
      resolveAutomaticPermission(request, {
        profile: 'auto',
        autoReviewStrategy: 'conservative',
        cwd: '/workspace/project'
      })
    ).toBe('allow')
    expect(
      resolveAutomaticPermission(request, {
        profile: 'ask',
        autoReviewStrategy: 'conservative',
        cwd: '/workspace/project'
      })
    ).toBeUndefined()
    expect(
      resolveAutomaticPermission(request, {
        profile: 'auto',
        autoReviewStrategy: 'native',
        cwd: '/workspace/project'
      })
    ).toBeUndefined()
  })

  it('auto-approves everything under Full access, including shell and network', () => {
    for (const kind of ['execute', 'fetch', 'read'] as const) {
      expect(resolveAutomaticPermission(createPermissionRequest(kind), { profile: 'full' })).toBe(
        'allow'
      )
    }
  })

  it('auto-approves MCP tools under Full access (the user opted in explicitly)', () => {
    expect(
      resolveAutomaticPermission(
        createPermissionRequest('read', undefined, { title: 'mcp__pencil__batch_design' }),
        { profile: 'full' }
      )
    ).toBe('allow')
  })

  it('does not create Agent-owned memory when Full access lacks a one-shot option', () => {
    const onlyAlways = createPermissionRequest('execute', undefined, {
      options: [
        { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' }
      ]
    })

    expect(resolveAutomaticPermission(onlyAlways, { profile: 'full' })).toBeUndefined()
  })

  it('does not use an activity declaration remember option as a Full access fallback', () => {
    const onlyAlways = createPermissionRequest('other', undefined, {
      title: 'mcp__open-science-activity__begin_activity_group',
      options: [
        { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' }
      ]
    })

    expect(
      resolveAutomaticPermission(onlyAlways, {
        profile: 'full',
        mcpServerNames: ['open-science-activity']
      })
    ).toBeUndefined()
  })
})
