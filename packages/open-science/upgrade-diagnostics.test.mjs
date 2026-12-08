import { expect, it } from 'vitest'
import { assertServiceVersion, describeUpgradeStatus } from './upgrade-diagnostics.mjs'

it('does not require Windows Notebook protection capabilities on macOS or Linux', () => {
  for (const backendPlatform of ['darwin', 'linux']) {
    expect(() =>
      assertServiceVersion({
        profile: '/profile',
        backendVersion: '1.4.2',
        installation: { version: '1.4.2', cliPath: '/cli' },
        loadedVersion: '1.4.2',
        requiredCapabilities: ['doctor', 'notebook-network-protection-setup'],
        backendCapabilities: ['doctor'],
        backendPlatform
      })
    ).not.toThrow()
  }
})

it('requires Notebook protection capabilities for a matching Windows backend', () => {
  expect(() =>
    assertServiceVersion({
      profile: 'C:\\profile',
      backendVersion: '1.4.2',
      installation: { version: '1.4.2', cliPath: 'C:\\cli' },
      loadedVersion: '1.4.2',
      requiredCapabilities: ['doctor', 'notebook-network-protection-setup'],
      backendCapabilities: ['doctor'],
      backendPlatform: 'win32'
    })
  ).toThrow(expect.objectContaining({ code: 'service_capability_missing' }))
})

it('does not report healthy Unix MCP groups as waiting for Windows capabilities', async () => {
  const result = await describeUpgradeStatus({
    installation: { version: '1.4.2', cliPath: '/cli', nodePath: '/node', kind: 'standalone' },
    service: {
      status: 'running',
      authenticatedVersion: '1.4.2',
      authenticatedCapabilities: [],
      platform: 'linux'
    },
    capabilityRequirements: { core: ['notebook-network-protection-setup'] }
  })
  expect(result.backend.platform).toBe('linux')
  expect(result.mcp.groups.core.missingCapabilities).toBeUndefined()
})
