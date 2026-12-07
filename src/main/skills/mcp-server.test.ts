import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it, vi } from 'vitest'

import {
  REQUEST_SKILL_IMPORT_TOOL_NAME,
  SKILL_IMPORT_MCP_SERVER_NAME,
  SKILL_IMPORT_SYSTEM_PROMPT_APPEND,
  createSkillImportMcpServer
} from './mcp-server'

describe('Skill import MCP server', () => {
  it('keeps the system guidance to one route for explicit external Skill imports', () => {
    expect(SKILL_IMPORT_SYSTEM_PROMPT_APPEND).toMatch(
      /explicitly asks to import or install.*exact GitHub Skill URL or current eligible attachment directly to request_skill_import without searching or fetching first/
    )
    expect(SKILL_IMPORT_SYSTEM_PROMPT_APPEND).toMatch(
      /explicit import request with only a name or keywords, search first and wait for results before calling request_skill_import\. Call it only after finding one unambiguous Skill URL or after the user selects a candidate/
    )
    expect(SKILL_IMPORT_SYSTEM_PROMPT_APPEND).toContain(
      'If multiple candidates match, show them and ask the user to choose.'
    )
    expect(SKILL_IMPORT_SYSTEM_PROMPT_APPEND).toContain(
      'If search is unavailable or finds no match, ask for the exact URL.'
    )
    expect(SKILL_IMPORT_SYSTEM_PROMPT_APPEND).toMatch(
      /ordinary ZIP or pasted Skill content, ask for an eligible package or exact GitHub Skill URL\. Do not inspect the ZIP or search for a substitute/
    )
    expect(SKILL_IMPORT_SYSTEM_PROMPT_APPEND).toContain(
      'Never run an external installer or copy packages into a Skill directory yourself.'
    )
  })

  it('projects supplied import receipts, groups repeated errors, and forwards handler failures', async () => {
    const partial = {
      status: 'partial' as const,
      skills: [{ id: 'imported-first', name: 'First', status: 'imported' as const }],
      errors: [
        { name: 'Second', error: 'Interrupted: commit state unknown.' },
        { name: 'Third', error: 'Not attempted.' },
        { name: 'Fourth', error: 'Not attempted.' }
      ],
      warnings: ['refresh warning sentinel']
    }
    const server = createSkillImportMcpServer({
      requestImport: async () => {
        throw new Error('No importable Skill. Rejected entries: invalid DEFLATE data')
      },
      requestGitHubImport: async () => partial
    })
    const client = new Client({ name: 'skill-result-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
    try {
      const result = await client.callTool({
        name: REQUEST_SKILL_IMPORT_TOOL_NAME,
        arguments: { github_url: 'https://github.com/acme/skills/tree/main/first' }
      })
      const content = result.content as Array<{ type: string; text: string }>
      expect(content).toHaveLength(1)
      expect(content[0].type).toBe('text')
      expect(JSON.parse(content[0].text)).toEqual({
        ...partial,
        errors: [partial.errors[0], { names: ['Third', 'Fourth'], error: 'Not attempted.' }]
      })
      const rejected = await client.callTool({
        name: REQUEST_SKILL_IMPORT_TOOL_NAME,
        arguments: {
          attachment_uri: 'file:///managed/broken.skill',
          turn_token: '00000000-0000-4000-8000-000000000001'
        }
      })
      expect(rejected).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: expect.stringContaining('invalid DEFLATE data') }]
      })
    } finally {
      await client.close()
      await server.close()
    }
  })

  it('exposes one high-level request tool without exposing filesystem writes', async () => {
    const turnToken = '00000000-0000-4000-8000-000000000001'
    const requestImport = vi.fn().mockResolvedValue({
      status: 'imported',
      skills: [{ id: 'imported-demo', name: 'Demo', status: 'imported' }]
    })
    const requestGitHubImport = vi.fn().mockResolvedValue({
      status: 'imported',
      skills: [{ id: 'imported-slide-master', name: 'Slide Master', status: 'imported' }]
    })
    const server = createSkillImportMcpServer({ requestImport, requestGitHubImport })
    const client = new Client({ name: 'skill-import-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

    const tools = await client.listTools()
    expect(tools.tools).toEqual([
      expect.objectContaining({
        name: REQUEST_SKILL_IMPORT_TOOL_NAME,
        description: expect.stringContaining('Pass github_url alone'),
        inputSchema: expect.objectContaining({
          properties: expect.objectContaining({
            attachment_uri: expect.objectContaining({
              description: expect.stringMatching(
                /application-provided <attached_skill_package>.*current turn.*skillImportEligible: true.*<attached_local_archive>.*ineligible/
              )
            }),
            turn_token: expect.objectContaining({
              description: expect.stringContaining(
                'skillImportTurnToken from the same attachment reference'
              )
            }),
            github_url: expect.objectContaining({
              description: expect.stringMatching(/public HTTPS github\.com.*directory.*SKILL\.md/)
            })
          })
        })
      })
    ])
    const { description } = tools.tools[0]
    expect(description).toContain('explicit user request to import or install an external Skill')
    expect(description).toContain('attachment_uri with turn_token')
    expect(description).toContain('The application fetches GitHub sources')
    expect(description).toContain('imports only after user confirmation')
    expect(description).toContain('the next user turn')

    const result = await client.callTool({
      name: REQUEST_SKILL_IMPORT_TOOL_NAME,
      arguments: {
        attachment_uri: 'file:///managed/session/demo.skill',
        turn_token: turnToken
      }
    })

    expect(requestImport).toHaveBeenCalledWith('file:///managed/session/demo.skill', turnToken)
    expect(result).toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining('imported-demo') }]
    })

    const githubUrl = 'https://github.com/acme/skills/tree/main/slide-master'
    const githubResult = await client.callTool({
      name: REQUEST_SKILL_IMPORT_TOOL_NAME,
      arguments: { github_url: githubUrl }
    })
    expect(requestGitHubImport).toHaveBeenCalledWith(githubUrl)
    expect(githubResult).toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining('imported-slide-master') }]
    })
    const invalidGitHubResult = await client.callTool({
      name: REQUEST_SKILL_IMPORT_TOOL_NAME,
      arguments: { github_url: 'https://example.invalid/github.com/acme/skills' }
    })
    expect(invalidGitHubResult).toMatchObject({ isError: true })
    expect(requestGitHubImport).toHaveBeenCalledOnce()
    expect(SKILL_IMPORT_MCP_SERVER_NAME).toBe('open-science-skills')

    await client.close()
    await server.close()
  })
})
