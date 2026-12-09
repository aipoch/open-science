import { expect, it } from 'vitest'
import { projectAgentNotebookReadiness } from './agent-notebook-readiness.mjs'

it('keeps standard Python available while offering optional Windows protection setup', () => {
  const evidence = {
    platform: 'win32',
    executionMode: 'standard',
    environment: {
      status: 'ready',
      python: { status: 'ready' },
      r: { status: 'blocked', reason: 'notebook_environment_missing' }
    },
    dependencies: { status: 'ready' },
    sandbox: {
      status: 'blocked',
      reason: 'notebook_windows_protection_off',
      diagnostics: ['windowsProfileMissing']
    },
    memoryPolicy: {
      status: 'ready',
      source: 'windows-performance-info',
      executionScope: 'windows:host'
    }
  }
  expect(projectAgentNotebookReadiness(evidence, 'test-profile', 'python')).toMatchObject({
    status: 'ready',
    checks: { executionMode: 'standard', sandbox: evidence.sandbox },
    next: [
      {
        action: 'enable_notebook_network_protection',
        optional: true,
        requiresUser: true
      }
    ]
  })
  expect(projectAgentNotebookReadiness(evidence, 'test-profile', 'r').status).toBe('blocked')
  expect(
    projectAgentNotebookReadiness(
      {
        ...evidence,
        executionMode: 'protected',
        sandbox: { status: 'blocked', reason: 'notebook_windows_protection_repair_required' }
      },
      'test-profile',
      'python'
    )
  ).toMatchObject({
    status: 'blocked',
    next: [{ action: 'enable_notebook_network_protection', requiresUser: true }]
  })
})

it('gives an external agent a read-only alternative when Windows Notebook protection is unavailable', () => {
  const readiness = projectAgentNotebookReadiness(
    {
      platform: 'win32',
      environment: {
        status: 'ready',
        pythonReady: true,
        rReady: false,
        python: { status: 'ready' },
        r: { status: 'blocked', reason: 'notebook_environment_missing' }
      },
      dependencies: { status: 'blocked', reason: 'notebook_sandbox_unavailable' },
      sandbox: { status: 'blocked', reason: 'notebook_sandbox_unavailable' },
      memoryPolicy: {
        status: 'ready',
        source: 'windows-performance-info',
        executionScope: 'windows:host'
      }
    },
    'C:\\OpenScience\\profile',
    'python'
  )

  expect(readiness.next).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: 'notebook_sandbox_unavailable',
        owner: 'deployment',
        preconditions: expect.arrayContaining([
          'Windows Notebook protection profile is installed and passes its compatibility probe.',
          'The Open-Science service can start the native Notebook protection dependencies.'
        ]),
        readOnlyAlternative: {
          capabilities: [
            'list_sessions',
            'get_session',
            'list_session_branches',
            'list_session_history',
            'get_session_url',
            'open_session'
          ],
          message:
            'Notebook execution is unavailable. Existing Sessions can still be inspected and opened in read-only mode.'
        }
      })
    ])
  )
})
