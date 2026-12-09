// @vitest-environment jsdom
import { createLiteratureTestRenderer } from '../../../../../test/renderer/literature'
import { waitFor } from '@testing-library/react'
import { act, useState } from 'react'
import { useArtifactEnvironmentLockStore } from './artifact-environment-lock-store'
import { type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createInitialPreviewWorkbenchState,
  type PreviewFileItem,
  usePreviewWorkbenchStore
} from '@/stores/preview-workbench-store'
import type { ArtifactVersionProvenance } from '../../../../shared/artifact-provenance'
import { ArtifactProvenancePanel } from './ArtifactProvenancePanel'
import { PreviewFileSurface } from './PreviewFileSurface'
import { buildBoundedExecutionSnapshot } from '../../../../main/artifacts/provenance-execution-evidence'

const { createRoot } = createLiteratureTestRenderer({
  get api() {
    return window.api
  },
  onRecovered: () => () => {}
})

const notebookEvidenceProbe = vi.hoisted(() => ({ enabled: false }))
const reviewerCardSpy = vi.hoisted(() => vi.fn())
const workspaceMessageItemSpy = vi.hoisted(() => vi.fn())
const workspaceActivityGroupSpy = vi.hoisted(() => vi.fn())
const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')

vi.mock('@/components/ReviewerCard', () => ({
  ReviewerCard: (props: {
    review: {
      checks: Array<{ claim: string }>
      submittedChecks?: unknown[]
    }
    defaultExpanded?: boolean
    onGoToTranscript?: (intent: { reviewId: string; findingId?: string; checkId?: string }) => void
  }) => {
    reviewerCardSpy(props)
    return (
      <div data-testid="reviewer-card">
        {props.review.checks.map((check) => check.claim).join(', ')}
        <button
          type="button"
          onClick={() => props.onGoToTranscript?.({ reviewId: 'review-1', checkId: 'check-only' })}
        >
          Open check-only transcript
        </button>
      </div>
    )
  }
}))

vi.mock('./previews/PreviewFileContent', () => ({
  PreviewFileContent: ({ item }: { item: PreviewFileItem }) => (
    <div data-testid="preview-version">{item.selectedVersionId}</div>
  )
}))

vi.mock('./SessionNotebookDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./SessionNotebookDialog')>()
  return {
    NotebookDialogCell: (props: React.ComponentProps<typeof actual.NotebookDialogCell>) =>
      notebookEvidenceProbe.enabled ? (
        <actual.NotebookDialogCell {...props} />
      ) : (
        <div data-testid="notebook-run">{props.run.runId}</div>
      )
  }
})

vi.mock('./WorkspaceMessageItem', () => ({
  WorkspaceMessageItem: (props: {
    message: { id: string; content: string; completedAt?: number }
    artifacts?: unknown[]
    showUserActions?: boolean
    contentPaddingClassName?: string
  }) => {
    workspaceMessageItemSpy(props)
    return <div data-testid="workspace-message">{props.message.content}</div>
  }
}))

vi.mock('./WorkspaceActivityGroup', () => ({
  WorkspaceActivityGroup: (props: {
    group: { id: string; title?: string }
    contentPaddingClassName?: string
  }) => {
    workspaceActivityGroupSpy(props)
    return <div data-testid="workspace-activity">{props.group.title}</div>
  }
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const item: PreviewFileItem = {
  id: 'artifact-1',
  artifactId: 'artifact-1',
  selectedVersionId: 'version-1',
  sessionId: 'session-1',
  type: 'file',
  title: 'sin.png',
  name: 'sin.png',
  path: '/data/sin.png',
  format: 'image',
  source: 'artifact'
}

const descriptor = {
  id: 'version-1',
  artifactId: 'artifact-1',
  versionId: 'version-1',
  versionNumber: 1,
  checksum: 'checksum-1',
  createdAt: '2026-07-27T20:00:00.000Z',
  state: 'finalized' as const,
  projectId: 'project-1',
  sessionId: 'session-1',
  runId: 'artifact-run-1',
  name: 'sin.png',
  path: '/data/sin.png',
  fileUrl: 'file:///data/sin.png',
  size: 12,
  mtimeMs: 1
}

const secondDescriptor = {
  ...descriptor,
  id: 'version-2',
  versionId: 'version-2',
  versionNumber: 2,
  checksum: 'checksum-2',
  path: '/data/sin-v2.png',
  fileUrl: 'file:///data/sin-v2.png',
  mtimeMs: 2
}

const review = {
  id: 'review-1',
  projectId: 'project-1',
  sessionId: 'session-1',
  turnMessageId: 'message-1',
  scope: {
    turnMessageId: 'message-1',
    blocks: [],
    artifactVersionIds: ['version-1']
  },
  lifecycle: 'complete' as const,
  outcome: 'pass' as const,
  model: 'reviewer-model',
  reviewerLog: [],
  createdAt: 1,
  updatedAt: 2,
  checks: [],
  scopeSnapshot: { state: 'available' as const, blocks: [] }
}

const check = {
  id: 'check-1',
  reviewId: 'review-1',
  status: 'pass' as const,
  resolution: 'open' as const,
  claim: 'The curve matches the executed code',
  evidence: 'sin(x) was plotted over one period.',
  artifactVersionId: 'version-1',
  artifactBindingState: 'scope_validated' as const,
  sortIndex: 0,
  reflagCount: 0
}

const provenance = (): ArtifactVersionProvenance => ({
  descriptor,
  contentStatus: { state: 'available' },
  evidence: {
    schema_version: 1,
    project_id: 'project-1',
    app_session_id: 'session-1',
    artifact_id: 'artifact-1',
    version_id: 'version-1',
    version_number: 1,
    filename: 'sin.png',
    content_type: 'image/png',
    size_bytes: 64,
    checksum: 'a'.repeat(64),
    created_at: '2026-07-27T19:01:01.000Z',
    conversation: {
      root_frame_id: 'root-frame-1',
      agent_frame_id: 'root-frame-1',
      message_branch_id: 'branch-1',
      runtime_segment_id: 'runtime-segment-1',
      prompt_message_id: 'user-1'
    },
    is_user_upload: false,
    reproduction_code: 'import numpy as np\nnp.sin(0)',
    execution_snapshot_checksum: 'b'.repeat(64),
    execution_status: { state: 'available' },
    inputs: [
      {
        ordinal: 0,
        input_file_version_id: 'upload-version-1',
        source_kind: 'upload-version',
        source_file_id: 'upload-1',
        source_version_number: 3,
        source_created_at: '2026-07-27T18:59:00.000Z',
        source_project_id: 'project-1',
        source_session_id: 'source-session-1',
        filename: 'groups.csv',
        content_type: 'text/csv',
        size_bytes: 42,
        checksum: 'd'.repeat(64),
        storage_key: 'must-not-reach-rendered-input',
        strongest_association: 'turn-attached',
        access_evidence: 'file-evidence'
      }
    ],
    producer: {
      state: 'available',
      notebook_session_id: 'session-1',
      producer_run_id: 'notebook-run-2',
      run_index: 0,
      kernel_kind: 'python',
      association_method: 'agent-declared-and-session-validated'
    },
    environment: {
      capture_kind: 'completed-run',
      environment_name: 'python',
      runtime_version: '3.11.15',
      runtime_source: 'managed',
      kernel_kind: 'python',
      platform: 'darwin',
      architecture: 'arm64',
      capture_status: 'partial',
      warnings: ['inventory-cache-best-effort', 'Live Kernel package state unavailable.'],
      packages: [
        {
          name: 'numpy',
          version: '2.4.6',
          version_status: 'known',
          ecosystem: 'python',
          evidence_sources: ['python-importlib-metadata'],
          loaded_state: 'loaded'
        },
        {
          name: 'libzlib',
          version: '1.3.2',
          version_status: 'known',
          ecosystem: 'native',
          evidence_sources: ['python-importlib-metadata'],
          loaded_state: 'installed-only'
        }
      ],
      inventory_sources: ['interpreter-native'],
      installed_inventory: {
        captured_at: '2026-07-27T19:01:00.000Z',
        source: 'full-scan',
        validation: 'full-scan'
      },
      op_log: [
        {
          operation_id: 'operation-1',
          timestamp: '2026-07-27T19:00:00.000Z',
          operation: 'create',
          packages: ['numpy'],
          result: 'success',
          attempts: [],
          fallback_used: false,
          inventory_refresh: 'published',
          package_changes: [
            {
              name: 'numpy',
              ecosystem: 'python',
              relationship: 'requested',
              change: 'installed',
              after_version: '2.4.6'
            },
            {
              name: 'packaging',
              ecosystem: 'python',
              relationship: 'unattributed',
              change: 'updated',
              before_version: '25.0',
              after_version: '26.0'
            }
          ],
          inventory_refresh_attempts: [
            {
              attempt: 1,
              trigger: 'terminal',
              timestamp: '2026-07-27T19:01:00.000Z',
              result: 'published'
            }
          ]
        }
      ],
      op_log_truncation: {
        omitted_count: 2,
        earliest_retained_at: '2026-07-27T19:00:00.000Z'
      },
      captured_at: '2026-07-27T19:01:01.000Z',
      source_manifest_checksum: 'c'.repeat(64),
      complete: true
    },
    environment_status: { state: 'available' }
  },
  execution: {
    schemaVersion: 2,
    rootFrameId: 'root-frame-1',
    agentFrameId: 'root-frame-1',
    messageBranchId: 'branch-1',
    terminalPromptMessageId: 'user-1',
    producerRunId: 'notebook-run-2',
    producerRunIndex: 0,
    createdAt: '2026-07-27T19:01:01.000Z',
    inputFiles: [],
    runs: [
      {
        runId: 'notebook-run-2',
        runIndex: 0,
        agentFrameId: 'root-frame-1',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'runtime-segment-1',
        promptMessageId: 'user-1',
        kernelKind: 'python',
        environmentName: 'python',
        environmentLock: {
          state: 'available',
          format: 'environment-lock-bundle',
          lockChecksum: 'e'.repeat(64)
        },
        script: 'import numpy as np\nnp.sin(0)',
        status: 'completed',
        executionCount: 1,
        startedAt: '2026-07-27T19:01:00.000Z',
        completedAt: '2026-07-27T19:01:01.000Z',
        outputs: [{ type: 'text', text: '0.0' }],
        inputFileVersionKeys: []
      }
    ]
  },
  messages: {
    state: 'available',
    items: [
      {
        id: 'user-1',
        role: 'user',
        content: 'Plot a sine curve',
        createdAt: 1
      },
      {
        id: 'agent-1',
        role: 'agent',
        content: 'The plot is ready.',
        artifacts: [{ versionId: 'version-1', name: 'sin.png' }],
        createdAt: 2
      }
    ],
    activities: [
      {
        id: 'activity-1',
        kind: 'tool',
        title: 'Notebook cell',
        activityGroupId: 'activity-group-1',
        status: 'completed',
        sortIndex: 1,
        eventIds: ['event-1'],
        providerToolName: 'mcp__open-science-notebook__notebook_execute',
        toolKind: 'execute',
        rawInput: { code: 'plot(sin(x))' },
        createdAt: 1.5,
        updatedAt: 1.75
      }
    ],
    activityGroups: [
      {
        id: 'activity-group-1',
        title: 'Notebook execution',
        sortIndex: 1,
        activityIds: ['activity-1'],
        createdAt: 1.5,
        updatedAt: 1.75,
        completedAt: 1.75
      }
    ]
  },
  review: {
    state: 'available',
    value: {
      binding: 'version',
      selectedVersionId: 'version-1',
      selectedVersionAssessment: { ...review, checks: [check] },
      currentDirectAssessment: { ...review, checks: [check] },
      latestChainReview: { ...review, checks: [check] },
      selectedVersionChecks: [check],
      turnLevelChecks: [],
      selectedVersionDispositions: [],
      history: [
        {
          kind: 'review',
          review: { ...review, checks: [check] },
          directlyAssessesSelectedVersion: true
        }
      ]
    }
  }
})

let container: HTMLDivElement
let root: Root
let getVersionProvenance: ReturnType<typeof vi.fn>
let getVersionLiterature: ReturnType<typeof vi.fn>
let getVersionExecution: ReturnType<typeof vi.fn>
let getVersionMessages: ReturnType<typeof vi.fn>
let getVersionReview: ReturnType<typeof vi.fn>
let getCodeReconstruction: ReturnType<typeof vi.fn>
let generateCodeReconstruction: ReturnType<typeof vi.fn>
let describeEnvironmentLock: ReturnType<typeof vi.fn>
let exportEnvironmentLock: ReturnType<typeof vi.fn>
let createEnvironmentFromLock: ReturnType<typeof vi.fn>
let saveBlobFile: ReturnType<typeof vi.fn>

const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

const clickTab = async (label: string): Promise<void> => {
  const button = [...container.querySelectorAll('button')].find(
    (candidate) => candidate.textContent === label
  )
  await act(async () => button?.click())
}

beforeEach(async () => {
  notebookEvidenceProbe.enabled = false
  Element.prototype.scrollIntoView = vi.fn()
  useArtifactEnvironmentLockStore.setState({ entries: new Map() })
  reviewerCardSpy.mockClear()
  workspaceMessageItemSpy.mockClear()
  workspaceActivityGroupSpy.mockClear()
  usePreviewWorkbenchStore.setState(createInitialPreviewWorkbenchState())
  usePreviewWorkbenchStore.getState().activateProject('project-1')
  usePreviewWorkbenchStore.getState().upsertAndActivateItem(item)
  const completeProvenance = provenance()
  getVersionProvenance = vi.fn().mockResolvedValue({
    ...completeProvenance,
    execution: undefined,
    messages: { state: 'unavailable', reason: 'not-loaded' },
    review: { state: 'unavailable', reason: 'not-loaded' }
  })
  getVersionExecution = vi.fn().mockResolvedValue({ execution: completeProvenance.execution })
  getVersionMessages = vi.fn().mockResolvedValue({ messages: completeProvenance.messages })
  getVersionReview = vi.fn().mockResolvedValue({ review: completeProvenance.review })
  getCodeReconstruction = vi.fn().mockResolvedValue({
    state: 'ready',
    origin: 'llm',
    language: 'python',
    sourceTruncated: false
  })
  generateCodeReconstruction = vi.fn().mockResolvedValue({
    state: 'cached',
    value: {
      origin: 'llm',
      code: 'import numpy as np\nnp.sin(0)',
      language: 'python',
      generatedAt: '2026-07-27T20:05:00.000Z',
      frameworkId: 'codex',
      model: 'model-a',
      sourceTruncated: false
    }
  })
  exportEnvironmentLock = vi.fn().mockResolvedValue({ saved: true })
  describeEnvironmentLock = vi.fn().mockImplementation(async (request) => ({
    schemaVersion: 1,
    format: 'open-science-environment-lock-export',
    lockChecksum: request.lockChecksum,
    lockState: 'available',
    kernelKind: 'python',
    environmentName: 'default-python',
    platform: 'darwin',
    architecture: 'arm64',
    packageManagers: ['conda', 'uv']
  }))
  createEnvironmentFromLock = vi.fn().mockResolvedValue({
    environmentName: 'repro-eeeeeeeeeeee',
    kernelKind: 'python',
    reused: false
  })
  saveBlobFile = vi.fn().mockResolvedValue({ saved: true, filePath: '/tmp/session.ipynb' })
  getVersionLiterature = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      literature: {
        citationStyles: vi
          .fn()
          .mockResolvedValue({ styles: [{ id: 'apa', title: 'APA', source: 'built-in' }] })
      },
      artifacts: {
        cancelReproducibilityCheck: vi.fn().mockResolvedValue(undefined),
        describeEnvironmentLock,
        exportEnvironmentLock,
        createEnvironmentFromLock,
        getLineage: vi.fn().mockResolvedValue({
          artifactId: 'artifact-1',
          filename: 'sin.png',
          originSession: { sessionId: 'session-1', state: 'active', title: 'Sine' },
          versions: [descriptor, secondDescriptor]
        }),
        getVersionProvenance,
        getVersionLiterature,
        getVersionExecution,
        getVersionMessages,
        getVersionReview,
        getCodeReconstruction,
        generateCodeReconstruction,
        onReproducibilityCheckChanged: vi.fn().mockReturnValue(() => undefined),
        startReproducibilityCheck: vi.fn()
      },
      reviewer: { onUpdated: vi.fn().mockReturnValue(() => undefined) },
      saveBlobFile
    }
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () =>
    root.render(<ArtifactProvenancePanel item={item} projectId="project-1" onClose={vi.fn()} />)
  )
  await flush()
})

afterEach(() => {
  if (originalScrollIntoView) {
    Object.defineProperty(Element.prototype, 'scrollIntoView', originalScrollIntoView)
  } else {
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  }
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
})

describe('ArtifactProvenancePanel', () => {
  it('moves provenance tab focus with ArrowRight', async () => {
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'Code',
      'Execution Log',
      'Messages',
      'Environment',
      'Reproducibility',
      'Review'
    ])
    act(() => tabs[0].focus())
    await act(async () => {
      tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    await waitFor(() => expect(document.activeElement).toBe(tabs[1]))
    expect(tabs[0].getAttribute('aria-selected')).toBe('true')
    expect(getVersionExecution).not.toHaveBeenCalled()
    await act(async () => {
      tabs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await waitFor(() => expect(getVersionExecution).toHaveBeenCalledOnce())
    expect(tabs[1].getAttribute('aria-selected')).toBe('true')
  })

  it('links the selected provenance tab to its content panel', () => {
    const tab = container.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')!
    const panelId = tab.getAttribute('aria-controls')
    expect(panelId).toBeTruthy()
    const panel = document.getElementById(panelId!)!
    expect(panel.getAttribute('role')).toBe('tabpanel')
    expect(panel.getAttribute('aria-labelledby')).toBe(tab.id)
  })

  it.each([1, 2])('renders the English package count for %i installed packages', async (count) => {
    const snapshot = provenance()
    const environment = snapshot.evidence!.environment as { packages: unknown[] }
    environment.packages = environment.packages.slice(0, count)
    getVersionProvenance.mockResolvedValue(snapshot)
    await act(async () => root.unmount())
    root = createRoot(container)
    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={item}
          projectId="project-1"
          onClose={vi.fn()}
          initialTab="environment"
        />
      )
    )
    await flush()
    const capture = [...container.querySelectorAll('dt')].find(
      (node) => node.textContent === 'Capture'
    )
    expect(capture?.nextElementSibling?.textContent).toBe(
      `partial · ${count} package${count === 1 ? '' : 's'}`
    )
  })

  it('shows a compact tip beside Captured producer block and reveals full version-specific advice on hover/focus', async () => {
    act(() => root.unmount())
    getCodeReconstruction.mockResolvedValue({
      state: 'unavailable',
      reason: 'supporting-code-incomplete'
    })
    root = createRoot(container)
    await act(async () =>
      root.render(<ArtifactProvenancePanel item={item} projectId="project-1" onClose={vi.fn()} />)
    )
    await flush()
    const tip = container.querySelector<HTMLButtonElement>('button[data-notice-level="warning"]')
    expect(tip).not.toBeNull()
    expect(tip?.textContent).toBe('')
    expect(tip?.getAttribute('aria-label')).toBe('Execution evidence is incomplete for v1')
    const liveStatus = container.querySelector('[role="status"]')
    expect(liveStatus?.textContent).toContain('Execution evidence is incomplete for v1')
    expect(liveStatus?.textContent).toContain('may have changed kernel state before stopping')
    const heading = [...container.querySelectorAll('h3')].find(
      (node) => node.textContent === 'Captured producer block'
    )
    expect(tip?.parentElement).toBe(heading?.parentElement)
    expect(document.body.querySelector('[data-slot="tooltip-content"]')).toBeNull()

    await act(async () => {
      tip?.focus()
    })
    await flush()

    const tooltip = document.body.querySelector('[data-slot="tooltip-content"]')
    expect(tooltip?.textContent).toContain('Execution evidence is incomplete for v1')
    expect(tooltip?.textContent).toContain('may have changed kernel state before stopping')
    expect(tooltip?.textContent).toContain('Run the producing task again')
    expect(tooltip?.className).toContain('overflow-auto')
    expect(tooltip?.className).toContain('max-h-[min(24rem,calc(100vh-2rem))]')
    expect(tooltip?.className).not.toContain('overflow-hidden')
    const generate = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Generate script'
    )
    expect(generate?.disabled).toBe(true)
    expect(tip?.parentElement).not.toBe(generate?.parentElement)
    expect(container.textContent).not.toContain('Download script')
    expect(generateCodeReconstruction).not.toHaveBeenCalled()
  })

  it.each([
    ['script-not-applicable', 'info', 'status', 'Script reconstruction is not applicable to v1'],
    ['execution-unavailable', 'warning', 'status', 'Execution evidence is incomplete for v1'],
    ['record-invalid', 'error', 'alert', 'Record validation failed for v1']
  ] as const)(
    'classifies %s as an icon-only tip with a %s live announcement and disables script generation',
    async (reason, level, liveRole, title) => {
      act(() => root.unmount())
      getCodeReconstruction.mockResolvedValue({ state: 'unavailable', reason })
      root = createRoot(container)
      await act(async () =>
        root.render(<ArtifactProvenancePanel item={item} projectId="project-1" onClose={vi.fn()} />)
      )
      await flush()
      const tip = container.querySelector<HTMLButtonElement>(`button[data-notice-level="${level}"]`)
      expect(tip?.textContent).toBe('')
      expect(tip?.getAttribute('aria-label')).toBe(title)
      expect(container.querySelector(`[role="${liveRole}"]`)?.textContent).toContain(title)
      await act(async () => {
        tip?.focus()
      })
      await flush()
      const tooltip = document.body.querySelector('[data-slot="tooltip-content"]')
      expect(tooltip?.textContent).toContain(title)
      if (reason !== 'execution-unavailable') {
        expect(tooltip?.textContent).not.toContain(
          'Possible scenarios (not confirmed for this version)'
        )
      }
      expect(
        [...container.querySelectorAll('button')].find(
          (button) => button.textContent === 'Generate script'
        )?.disabled
      ).toBe(true)
      expect(generateCodeReconstruction).not.toHaveBeenCalled()
    }
  )

  it.each([
    [
      'execution-unavailable',
      'The file content was published directly, without a Notebook execution.'
    ],
    [
      'producer-unavailable',
      'An existing file was republished without linking the run that originally created it.'
    ],
    [
      'producer-script-missing',
      'A result was published from a run whose script text was empty or unavailable.'
    ],
    [
      'helper-evidence-incomplete',
      'The producing code imported helper files whose source could not be captured completely.'
    ],
    [
      'supporting-code-incomplete',
      'A cell failed or was interrupted after changing Notebook state, or the retained code was truncated.'
    ]
  ] as const)(
    'shows evidence-specific scenarios in the hover tip for %s',
    async (reason, scenario) => {
      act(() => root.unmount())
      getCodeReconstruction.mockResolvedValue({ state: 'unavailable', reason })
      root = createRoot(container)
      await act(async () =>
        root.render(<ArtifactProvenancePanel item={item} projectId="project-1" onClose={vi.fn()} />)
      )
      await flush()
      const tip = container.querySelector<HTMLButtonElement>('button[data-notice-level="warning"]')!
      expect(tip).not.toBeNull()
      await act(async () => {
        tip.focus()
      })
      await flush()
      const tooltip = document.body.querySelector('[data-slot="tooltip-content"]')!
      expect(tooltip).not.toBeNull()
      expect(tooltip.textContent).toContain('Possible scenarios (not confirmed for this version)')
      expect(tooltip.textContent).toContain(scenario)
      expect(tooltip.textContent).toContain('What to do')
      if (reason !== 'supporting-code-incomplete') {
        expect(tooltip.textContent).not.toContain('A cell failed or was interrupted')
      }
      expect(
        [...container.querySelectorAll('button')].find(
          (button) => button.textContent === 'Generate script'
        )?.disabled
      ).toBe(true)
    }
  )

  it('retains generation after an incomplete model response and offers download only after retry succeeds', async () => {
    generateCodeReconstruction.mockRejectedValueOnce(
      new Error('Code reconstruction reached the model output limit. Try another model.')
    )
    const generate = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Generate script'
    )
    await act(async () => generate?.click())
    await flush()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('model output limit')
    expect(container.textContent).not.toContain('Download script')
    const retry = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Generate script'
    )
    await act(async () => retry?.click())
    await flush()
    expect(generateCodeReconstruction).toHaveBeenCalledTimes(2)
    expect(container.textContent).toContain('Download script')
  })

  it('restores the selected subtab and reports subsequent user navigation', async () => {
    const onTabChange = vi.fn()
    await act(async () => {
      root.render(
        <ArtifactProvenancePanel
          item={item}
          projectId="project-1"
          onClose={vi.fn()}
          selectedTab="reproducibility"
          onTabChange={onTabChange}
        />
      )
    })
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
      'Reproducibility'
    )
    await clickTab('Environment')
    expect(onTabChange).toHaveBeenCalledWith('environment')
    await act(async () => {
      root.render(
        <ArtifactProvenancePanel
          item={item}
          projectId="project-1"
          onClose={vi.fn()}
          selectedTab="environment"
          onTabChange={onTabChange}
        />
      )
    })
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
      'Environment'
    )
  })
  it('notifies the preview owner when a restored Literature tab is unavailable', async () => {
    const onTabChange = vi.fn()
    await act(async () => {
      root.render(
        <ArtifactProvenancePanel
          item={item}
          projectId="project-1"
          onClose={vi.fn()}
          selectedTab="sources"
          onTabChange={onTabChange}
        />
      )
    })
    await flush()
    expect(onTabChange).toHaveBeenCalledWith('code')

    await act(async () => {
      root.render(
        <ArtifactProvenancePanel
          item={item}
          projectId="project-1"
          onClose={vi.fn()}
          selectedTab="code"
          onTabChange={onTabChange}
        />
      )
    })
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Code')
  })

  it('navigates to the previous Artifact version outside the loaded history page', async () => {
    act(() => root.unmount())
    container.replaceChildren()
    root = createRoot(container)
    vi.mocked(window.api.artifacts.getLineage).mockResolvedValue({
      artifactId: 'artifact-1',
      filename: 'sin.png',
      originSession: { sessionId: 'session-1', state: 'active' },
      versions: [],
      selectedVersion: secondDescriptor,
      previousVersion: descriptor,
      headVersion: secondDescriptor
    })
    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={{ ...item, selectedVersionId: 'version-2' }}
          projectId="project-1"
          onClose={vi.fn()}
        />
      )
    )
    await flush()
    const previous = container.querySelector<HTMLButtonElement>(
      '[aria-label="Previous Artifact version"]'
    )
    expect(previous?.disabled).toBe(false)
    await act(async () => previous?.click())
    await flush()
    expect(getVersionProvenance).toHaveBeenLastCalledWith(
      expect.objectContaining({ versionId: 'version-1' })
    )
  })
  it('retries an earlier history page without reloading core evidence or changing selection', async () => {
    act(() => root.unmount())
    container.replaceChildren()
    root = createRoot(container)
    const latest = {
      ...descriptor,
      id: 'version-102',
      versionId: 'version-102',
      versionNumber: 102
    }
    const initial = {
      artifactId: 'artifact-1',
      filename: 'sin.png',
      originSession: { sessionId: 'session-1', state: 'active' as const },
      versions: Array.from({ length: 50 }, (_, i) => ({
        ...descriptor,
        id: `version-${i + 53}`,
        versionId: `version-${i + 53}`,
        versionNumber: i + 53
      })),
      selectedVersion: descriptor,
      headVersion: latest,
      nextVersion: secondDescriptor,
      nextCursor: '53'
    }
    const getLineage = vi.mocked(window.api.artifacts.getLineage)
    getLineage
      .mockReset()
      .mockResolvedValueOnce(initial)
      .mockRejectedValueOnce(new Error('history temporarily unavailable'))
      .mockResolvedValueOnce({
        ...initial,
        versions: [descriptor, secondDescriptor],
        nextCursor: undefined
      })
    getVersionProvenance.mockClear()
    await act(async () =>
      root.render(<ArtifactProvenancePanel item={item} projectId="project-1" onClose={vi.fn()} />)
    )
    await flush()
    await clickTab('Load earlier versions')
    await flush()
    expect(container.textContent).toContain('history temporarily unavailable')
    await clickTab('Retry loading earlier versions')
    await flush()
    expect(getLineage).toHaveBeenLastCalledWith({
      projectId: 'project-1',
      appSessionId: 'session-1',
      artifactId: 'artifact-1',
      versionId: 'version-1',
      cursor: '53'
    })
    expect(getVersionProvenance).toHaveBeenCalledTimes(1)
    expect(container.textContent).not.toContain('history temporarily unavailable')
    expect(container.textContent).toContain('v1')
    expect(
      container
        .querySelector('button[aria-label="Next Artifact version"]')
        ?.hasAttribute('disabled')
    ).toBe(false)
  })

  it.each(['missing', 'checksum-mismatch'] as const)(
    'offers diagnostics for %s content while retaining captured provenance',
    async (reason) => {
      act(() => root.unmount())
      container.replaceChildren()
      root = createRoot(container)
      getVersionProvenance.mockResolvedValue({
        ...provenance(),
        contentStatus: { state: 'unavailable', reason }
      })
      await act(async () =>
        root.render(<ArtifactProvenancePanel item={item} projectId="project-1" onClose={vi.fn()} />)
      )
      await flush()
      expect(container.textContent).toContain('Artifact content is unavailable for v1')
      expect(container.textContent).not.toContain('Record validation failed')
      expect(container.textContent).not.toContain('Do not use its records')
      expect(
        container.querySelector(
          `[data-notice-level="${reason === 'missing' ? 'warning' : 'error'}"]`
        )
      ).not.toBeNull()
      const generate = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Generate script'
      )!
      expect(generate.disabled).toBe(true)
      expect(container.textContent).toContain(
        'Restore the original file or publish a new version. Script generation requires verified artifact content; this does not mean the execution records are invalid.'
      )
      const diagnostics = [...container.querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === 'View diagnostics'
      )
      expect(
        diagnostics,
        'known content integrity failures must offer a diagnostic entry'
      ).toBeDefined()
      expect(diagnostics!.getAttribute('aria-expanded')).toBe('false')
      await act(async () => diagnostics!.click())
      expect(diagnostics!.getAttribute('aria-expanded')).toBe('true')
      const diagnosticsRegion = document.getElementById(
        diagnostics!.getAttribute('aria-controls')!
      )!
      expect(diagnosticsRegion.hidden).toBe(false)
      const diagnosticText = container.querySelector('pre')!.textContent!
      expect(JSON.parse(diagnosticText)).toMatchObject({
        projectId: 'project-1',
        artifactId: 'artifact-1',
        versionId: 'version-1',
        section: 'content',
        kind: 'integrity-failed',
        message: reason
      })
      const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
      const writeText = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
      try {
        await clickTab('Copy diagnostics')
        await flush()
        expect(writeText).toHaveBeenCalledWith(diagnosticText)
        expect(container.textContent).toContain('Copied')

        writeText.mockRejectedValueOnce(new Error('clipboard unavailable'))
        await clickTab('Copied')
        await flush()
        expect(container.textContent).not.toContain('Copied')
        expect(container.textContent).toContain(
          'Could not copy diagnostics. Select and copy the text above.'
        )
        expect(container.querySelector('pre')!.textContent).toBe(diagnosticText)

        await clickTab('Copy diagnostics')
        await flush()
        expect(container.textContent).toContain('Copied')
        expect(container.textContent).not.toContain('Could not copy diagnostics.')

        await clickTab('Hide diagnostics')
        expect(diagnosticsRegion.hidden).toBe(true)
        expect(diagnostics!.getAttribute('aria-expanded')).toBe('false')
        await clickTab('View diagnostics')
        expect(diagnosticsRegion.hidden).toBe(false)
        expect(container.querySelector('pre')!.textContent).toBe(diagnosticText)
      } finally {
        if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor)
        else Reflect.deleteProperty(navigator, 'clipboard')
      }
    }
  )

  it.each(['lineage', 'provenance'] as const)(
    'retries a transient %s load failure without closing the panel',
    async (stage) => {
      act(() => root.unmount())
      container.replaceChildren()
      root = createRoot(container)
      const load =
        stage === 'lineage' ? vi.mocked(window.api.artifacts.getLineage) : getVersionProvenance
      load.mockClear()
      load.mockRejectedValueOnce(new Error('database busy'))
      await act(async () =>
        root.render(<ArtifactProvenancePanel item={item} projectId="project-1" onClose={vi.fn()} />)
      )
      await flush()
      expect(container.textContent).toContain('database busy')
      const retry = [...container.querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === 'Retry'
      )
      expect(retry, 'a transient load error must offer Retry in the open panel').toBeDefined()
      await act(async () => retry!.click())
      await flush()
      expect(load).toHaveBeenCalledTimes(2)
      expect(container.textContent).not.toContain('database busy')
    }
  )

  it.each(['Execution Log', 'Messages', 'Review'] as const)(
    'retries a transient deferred %s failure without changing versions',
    async (tab) => {
      const load =
        tab === 'Execution Log'
          ? getVersionExecution
          : tab === 'Messages'
            ? getVersionMessages
            : getVersionReview
      load.mockRejectedValueOnce(new Error('IPC temporarily unavailable'))
      await clickTab(tab)
      await flush()
      expect(load).toHaveBeenCalledTimes(1)
      expect(container.textContent).toContain('IPC temporarily unavailable')
      const retry = [...container.querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === 'Retry'
      )
      expect(retry, 'a failed deferred section must offer Retry').toBeDefined()
      await act(async () => retry!.click())
      await flush()
      expect(load).toHaveBeenCalledTimes(2)
      expect(getVersionProvenance).toHaveBeenCalledTimes(1)
      expect(container.textContent).not.toContain('IPC temporarily unavailable')
    }
  )

  it('shows a formatted user-edit version’s own Literature and supports formatting it again', async () => {
    act(() => root.unmount())
    container.replaceChildren()
    root = createRoot(container)
    const literature = {
      schemaVersion: 1,
      styleId: 'vancouver',
      locale: 'en-US',
      references: [
        {
          itemId: 'paper-1',
          metadataRevision: 1,
          item: {
            itemType: 'journalArticle',
            title: 'Frozen edited reference',
            abstract: '',
            issuedText: '2024',
            containerTitle: 'Journal',
            shortTitle: '',
            language: 'en',
            rights: '',
            url: '',
            extra: '',
            typeFields: {},
            creators: [],
            identifiers: []
          }
        }
      ],
      citations: [{ citationId: 'citation-1', itemId: 'paper-1', metadataRevision: 1 }]
    }
    getVersionLiterature.mockResolvedValue(literature)
    vi.mocked(window.api.artifacts.getLineage).mockResolvedValue({
      artifactId: 'artifact-1',
      filename: 'report.docx',
      originSession: { sessionId: 'session-1', state: 'active' },
      headVersion: {
        ...secondDescriptor,
        id: 'version-102',
        versionId: 'version-102',
        versionNumber: 102
      },
      versions: [
        descriptor,
        {
          ...secondDescriptor,
          originKind: 'user_edit',
          basedOnVersionId: 'version-1',
          hasLiterature: true
        }
      ]
    })
    const formatDocument = vi
      .fn()
      .mockImplementation(async (request: { mode: string }) =>
        request.mode === 'preview'
          ? { mode: 'preview', references: [] }
          : { mode: 'save', versionId: 'version-103', versionNumber: 103 }
      )
    Object.assign(window.api, {
      literature: {
        citationStyles: vi.fn().mockResolvedValue({
          styles: [
            { id: 'vancouver', title: 'Vancouver', source: 'built-in' },
            { id: 'apa', title: 'APA', source: 'built-in' }
          ]
        }),
        formatDocument
      }
    })
    getVersionProvenance.mockClear()
    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={{ ...item, name: 'report.docx', selectedVersionId: 'version-2' }}
          projectId="project-1"
          onClose={vi.fn()}
          initialTab="sources"
        />
      )
    )
    await flush()

    expect(container.textContent).toContain('Manually edited in Open-Science')
    expect(container.textContent).toContain('Frozen edited reference')
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(1)
    expect(getVersionProvenance).not.toHaveBeenCalled()
    expect(getVersionLiterature).toHaveBeenCalledWith({
      projectId: 'project-1',
      appSessionId: 'session-1',
      artifactId: 'artifact-1',
      versionId: 'version-2'
    })
    await clickTab('Format citations')
    await flush()
    expect(formatDocument).toHaveBeenCalledWith({
      mode: 'preview',
      projectId: 'project-1',
      sessionId: 'session-1',
      artifactId: 'artifact-1',
      versionId: 'version-2',
      styleId: 'vancouver',
      locale: 'en-US'
    })
    await act(async () => container.querySelector<HTMLButtonElement>('[role="combobox"]')!.click())
    await flush()
    const apa = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (option) => option.textContent === 'APA'
    )
    expect(apa).toBeDefined()
    await act(async () => apa!.click())
    await flush()
    await clickTab('Save as new version')
    await flush()
    expect(formatDocument).toHaveBeenLastCalledWith({
      mode: 'save',
      operationId: expect.any(String),
      projectId: 'project-1',
      sessionId: 'session-1',
      artifactId: 'artifact-1',
      versionId: 'version-2',
      expectedHeadVersionId: 'version-102',
      styleId: 'apa',
      locale: 'en-US'
    })
    expect(container.textContent).toContain('Saved as version 103.')
  })

  it('shows user-edit lineage without requesting Agent provenance', async () => {
    act(() => root.unmount())
    container.replaceChildren()
    root = createRoot(container)
    const editedDescriptor = {
      ...secondDescriptor,
      originKind: 'user_edit' as const,
      basedOnVersionId: 'version-1'
    }
    vi.mocked(window.api.artifacts.getLineage).mockResolvedValue({
      artifactId: 'artifact-1',
      filename: 'sin.png',
      originSession: { sessionId: 'session-1', state: 'active', title: 'Sine' },
      versions: [{ ...descriptor, originKind: 'legacy' }, editedDescriptor]
    })
    getVersionProvenance.mockClear()

    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={{ ...item, selectedVersionId: 'version-2' }}
          projectId="project-1"
          onClose={vi.fn()}
        />
      )
    )
    await flush()

    expect(container.textContent).toContain('Manually edited in Open-Science')
    expect(container.querySelector('[data-notice-level="info"]')?.textContent).toContain(
      'v2 contains manual edits'
    )
    expect(container.textContent).toContain('View source provenance · v1')
    expect(container.textContent).toContain(
      'This version contains manual edits with no corresponding agent execution record, so script reconstruction is unavailable for this version.'
    )
    expect(container.querySelector('[role="tablist"]')).toBeNull()
    expect(getVersionProvenance).not.toHaveBeenCalled()
    expect(getCodeReconstruction).not.toHaveBeenCalledWith(
      expect.objectContaining({ versionId: 'version-2' })
    )
  })

  it('opens the exact source Version from a user-edit Based on link', async () => {
    act(() => root.unmount())
    container.replaceChildren()
    root = createRoot(container)
    const editedDescriptor = {
      ...secondDescriptor,
      originKind: 'user_edit' as const,
      basedOnVersionId: 'version-1'
    }
    vi.mocked(window.api.artifacts.getLineage).mockResolvedValue({
      artifactId: 'artifact-1',
      filename: 'sin.png',
      originSession: { sessionId: 'session-1', state: 'active', title: 'Sine' },
      versions: [{ ...descriptor, originKind: 'agent_generated' }, editedDescriptor]
    })
    const onVersionChange = vi.fn(() => true)
    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={{ ...item, selectedVersionId: 'version-2' }}
          projectId="project-1"
          onClose={vi.fn()}
          onVersionChange={onVersionChange}
        />
      )
    )
    await flush()

    const sourceLink = container.querySelector<HTMLButtonElement>(
      '[aria-label="Open source version v1"]'
    )
    expect(sourceLink).not.toBeNull()
    await act(async () => sourceLink?.click())

    expect(onVersionChange).toHaveBeenCalledWith(
      expect.objectContaining({
        managedFileId: 'artifact-1',
        selectedVersionId: 'version-1',
        versionNumber: 1
      })
    )
  })

  it('keeps the user edit selected when the dirty guard rejects its legacy source Version', async () => {
    act(() => root.unmount())
    container.replaceChildren()
    root = createRoot(container)
    const editedDescriptor = {
      ...secondDescriptor,
      originKind: 'user_edit' as const,
      basedOnVersionId: 'version-1'
    }
    vi.mocked(window.api.artifacts.getLineage).mockResolvedValue({
      artifactId: 'artifact-1',
      filename: 'sin.png',
      originSession: { sessionId: 'session-1', state: 'active', title: 'Sine' },
      versions: [{ ...descriptor, originKind: 'legacy' }, editedDescriptor]
    })
    const onVersionChange = vi.fn(() => false)
    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={{ ...item, selectedVersionId: 'version-2' }}
          projectId="project-1"
          onClose={vi.fn()}
          onVersionChange={onVersionChange}
        />
      )
    )
    await flush()

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Open source version v1"]')?.click()
    )

    expect(onVersionChange).toHaveBeenCalledWith(
      expect.objectContaining({ selectedVersionId: 'version-1', versionNumber: 1 })
    )
    expect(container.textContent).toContain('Manually edited in Open-Science')
    expect(container.textContent).toContain('View source provenance · v1')
  })

  it('shows a legacy Version without requesting Agent provenance', async () => {
    act(() => root.unmount())
    container.replaceChildren()
    root = createRoot(container)
    vi.mocked(window.api.artifacts.getLineage).mockResolvedValue({
      artifactId: 'artifact-1',
      filename: 'sin.png',
      originSession: { sessionId: 'session-1', state: 'active', title: 'Sine' },
      versions: [
        { ...descriptor, originKind: 'legacy' },
        { ...secondDescriptor, originKind: 'user_edit', basedOnVersionId: 'version-1' }
      ]
    })
    getVersionProvenance.mockClear()

    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={{ ...item, selectedVersionId: 'version-1' }}
          projectId="project-1"
          onClose={vi.fn()}
        />
      )
    )
    await flush()

    expect(container.textContent).toContain('Provenance is not available for this legacy version.')
    expect(container.querySelector('[role="tablist"]')).toBeNull()
    expect(getVersionProvenance).not.toHaveBeenCalled()
  })

  it('shows an empty legacy state without requesting Version provenance', async () => {
    act(() => root.unmount())
    container.replaceChildren()
    root = createRoot(container)
    vi.mocked(window.api.artifacts.getLineage).mockResolvedValue(undefined)
    getVersionProvenance.mockClear()

    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={{
            ...item,
            id: 'session-1:message-1:sin.png',
            artifactId: 'session-1:message-1:sin.png',
            selectedVersionId: undefined
          }}
          projectId="project-1"
          onClose={vi.fn()}
        />
      )
    )
    await flush()

    expect(container.textContent).toContain('Provenance is not available for this legacy file.')
    expect(getVersionProvenance).not.toHaveBeenCalled()
  })

  it('reports an explicitly unavailable Version instead of displaying the latest Version', async () => {
    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={{ ...item, selectedVersionId: 'stale-version-id' }}
          projectId="project-1"
          onClose={vi.fn()}
        />
      )
    )
    await flush()

    expect(container.textContent).toContain('The selected Artifact version is unavailable.')
    expect(getVersionProvenance).not.toHaveBeenCalledWith(
      expect.objectContaining({ versionId: 'version-2' })
    )
  })

  it('refreshes lineage when an open preview targets a newly finalized Version', async () => {
    const thirdDescriptor = {
      ...secondDescriptor,
      id: 'version-3',
      versionId: 'version-3',
      versionNumber: 3,
      checksum: 'checksum-3',
      path: '/data/sin-v3.png',
      fileUrl: 'file:///data/sin-v3.png',
      mtimeMs: 3
    }
    vi.mocked(window.api.artifacts.getLineage).mockResolvedValue({
      artifactId: 'artifact-1',
      filename: 'sin.png',
      originSession: { sessionId: 'session-1', state: 'active', title: 'Sine' },
      versions: [descriptor, secondDescriptor, thirdDescriptor]
    })

    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={{ ...item, selectedVersionId: 'version-3', versionNumber: 3 }}
          projectId="project-1"
          onClose={vi.fn()}
        />
      )
    )
    await flush()

    expect(window.api.artifacts.getLineage).toHaveBeenCalledTimes(2)
    expect(getVersionProvenance).toHaveBeenLastCalledWith(
      expect.objectContaining({ versionId: 'version-3' })
    )
    expect(container.textContent).toContain('v3')
    expect(container.textContent).not.toContain('The selected Artifact version is unavailable.')
  })

  it('loads tab-specific evidence only when that tab is opened', async () => {
    expect(getVersionExecution).not.toHaveBeenCalled()
    expect(getVersionMessages).not.toHaveBeenCalled()
    expect(getVersionReview).not.toHaveBeenCalled()

    await clickTab('Messages')
    await flush()
    expect(getVersionMessages).toHaveBeenCalledOnce()
    expect(getVersionExecution).not.toHaveBeenCalled()
    expect(getVersionReview).not.toHaveBeenCalled()
  })

  it('shows Literature only for Versions with an immutable Literature manifest', async () => {
    expect(container.textContent).not.toContain('Literature')
    const completeProvenance = provenance()
    getVersionProvenance.mockResolvedValue({
      ...completeProvenance,
      literature: {
        schemaVersion: 1,
        styleId: 'apa',
        locale: 'en-US',
        references: [
          {
            itemId: 'literature-item-1',
            metadataRevision: 1,
            item: {
              itemType: 'journalArticle',
              title: 'Corrective Retrieval Augmented Generation',
              abstract: '',
              issuedText: '2024',
              issuedYear: 2024,
              containerTitle: 'arXiv',
              shortTitle: 'CRAG',
              language: 'en',
              rights: '',
              url: '',
              extra: '',
              typeFields: {},
              creators: [],
              identifiers: []
            }
          }
        ],
        citations: [
          {
            citationId: 'citation-1',
            itemId: 'literature-item-1',
            metadataRevision: 1
          }
        ]
      },
      execution: undefined,
      messages: { state: 'unavailable', reason: 'not-loaded' },
      review: { state: 'unavailable', reason: 'not-loaded' }
    })

    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={{ ...item, selectedVersionId: 'version-2', versionNumber: 2 }}
          projectId="project-1"
          onClose={vi.fn()}
        />
      )
    )
    await flush()

    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
      'Literature'
    )
    expect(container.textContent).toContain('Corrective Retrieval Augmented Generation')
    await clickTab('Code')
    await flush()
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Code')
  })

  it('can open directly on Literature for an Artifact preview entry', async () => {
    act(() => root.unmount())
    container.replaceChildren()
    root = createRoot(container)
    const completeProvenance = provenance()
    getVersionProvenance.mockResolvedValue({
      ...completeProvenance,
      literature: {
        schemaVersion: 1,
        styleId: 'apa',
        locale: 'en-US',
        references: [
          {
            itemId: 'literature-item-1',
            metadataRevision: 1,
            item: {
              itemType: 'journalArticle',
              title: 'Corrective Retrieval Augmented Generation',
              abstract: '',
              issuedText: '2024',
              issuedYear: 2024,
              containerTitle: 'arXiv',
              shortTitle: 'CRAG',
              language: 'en',
              rights: '',
              url: '',
              extra: '',
              typeFields: {},
              creators: [],
              identifiers: []
            }
          }
        ],
        citations: [
          {
            citationId: 'citation-1',
            itemId: 'literature-item-1',
            metadataRevision: 1
          }
        ]
      },
      execution: undefined,
      messages: { state: 'unavailable', reason: 'not-loaded' },
      review: { state: 'unavailable', reason: 'not-loaded' }
    })

    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={item}
          projectId="project-1"
          onClose={vi.fn()}
          initialTab="sources"
        />
      )
    )
    await flush()
    await flush()

    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
      'Literature'
    )
    expect(container.textContent).toContain('Corrective Retrieval Augmented Generation')
  })

  it('keeps narrow provenance tabs on one line and truncates long labels', () => {
    const tabList = container.querySelector('[role="tablist"]')
    const executionTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (tab) => tab.textContent === 'Execution Log'
    )

    expect(tabList?.classList.contains('overflow-hidden')).toBe(true)
    expect(executionTab?.classList.contains('whitespace-nowrap')).toBe(true)
    expect(executionTab?.classList.contains('truncate')).toBe(true)
    expect(executionTab?.title).toBe('Execution Log')
  })

  it('loads Reproducibility through the existing execution read and reuses its cache', async () => {
    const complete = provenance().execution!
    getVersionExecution.mockResolvedValue({
      execution: {
        ...complete,
        reproducibility: {
          completeness: 'complete',
          reasonCodes: [],
          targetEntityId: 'artifact-version:version-1',
          activities: [],
          entities: [],
          edges: [],
          startFrontiers: [
            {
              frontierId: 'original-inputs',
              kind: 'original-inputs',
              claimScope: 'end-to-end',
              eligibility: 'available',
              crossingEntityIds: [],
              downstreamActivityIds: [],
              reasonCodes: []
            }
          ],
          executionRunCount: 1,
          includedNotebookRunCount: 0,
          skippedRunCount: 1
        }
      }
    })

    await clickTab('Reproducibility')
    await flush()

    expect(getVersionExecution).toHaveBeenCalledOnce()
    expect(container.textContent).toContain('Captured evidence')

    await clickTab('Execution Log')
    await flush()
    expect(getVersionExecution).toHaveBeenCalledOnce()
  })

  it('checks the reconstruction cache on Code open without calling the model', async () => {
    expect(getCodeReconstruction).toHaveBeenCalledOnce()
    expect(getCodeReconstruction).toHaveBeenCalledWith({
      projectId: 'project-1',
      appSessionId: 'session-1',
      artifactId: 'artifact-1',
      versionId: 'version-1'
    })
    expect(generateCodeReconstruction).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Generate script')
    expect(container.textContent).toContain('Captured producer block')

    const reconstructionStatus = [...container.querySelectorAll('p')].find((paragraph) =>
      paragraph.textContent?.includes('Generate a standalone script')
    )
    expect(reconstructionStatus?.className).toContain('truncate')
    expect(reconstructionStatus?.parentElement?.className).not.toContain('flex-wrap')
  })

  it('keeps the Code and Execution Log action bars aligned', async () => {
    const codeAction = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Generate script'
    )
    const codeActionBarClassName = codeAction?.parentElement?.className

    await clickTab('Execution Log')
    await flush()

    const executionAction = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Download notebook'
    )
    expect(codeActionBarClassName).toContain('py-2')
    expect(executionAction?.parentElement?.className).toBe(codeActionBarClassName)
  })

  it('shows a content loading state while reconstruction is generating', async () => {
    const generated = {
      state: 'cached' as const,
      value: {
        origin: 'llm' as const,
        code: 'import numpy as np\nnp.sin(0)',
        language: 'python' as const,
        generatedAt: '2026-07-27T20:05:00.000Z',
        frameworkId: 'codex' as const,
        model: 'model-a',
        sourceTruncated: false
      }
    }
    let resolveGeneration!: (value: typeof generated) => void
    generateCodeReconstruction.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveGeneration = resolve
        })
    )

    const generate = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Generate script'
    )
    await act(async () => generate?.click())

    const loading = container.querySelector('[aria-label="Generating reconstructed script"]')
    expect(loading).not.toBeNull()
    expect(loading?.textContent).toContain('Generating script…')
    expect(loading?.querySelector('svg')?.className.baseVal).toContain('animate-spin')
    expect(container.textContent).not.toContain('Captured producer block')

    await act(async () => resolveGeneration(generated))
    await flush()
    expect(container.textContent).toContain('LLM-generated reconstruction')
  })

  it('generates only after the user clicks and links the result to Execution Log', async () => {
    const generate = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Generate script'
    )
    await act(async () => generate?.click())
    await flush()

    expect(generateCodeReconstruction).toHaveBeenCalledOnce()
    expect(generateCodeReconstruction).toHaveBeenCalledWith({
      projectId: 'project-1',
      appSessionId: 'session-1',
      artifactId: 'artifact-1',
      versionId: 'version-1'
    })
    expect(container.textContent).toContain('Download script')
    expect(container.textContent).toContain('LLM-generated reconstruction')
    expect(container.textContent).toContain('Execution Log')
    expect(container.textContent).not.toContain('Captured producer block')

    // The caption is one <Trans> sentence, so its copy arrives as text nodes sitting directly in the
    // wrapper rather than in a <span> that can be matched on. What this pins is the wrapper's own
    // layout, so match the wrapper — and assert it was found first, since the `not.toContain` below
    // passes vacuously when the lookup misses.
    const reconstructionCaption = [...container.querySelectorAll('div')].find((div) =>
      div.textContent?.startsWith('LLM-generated reconstruction')
    )
    expect(reconstructionCaption).toBeDefined()
    expect(reconstructionCaption?.className).toContain('truncate')
    expect(reconstructionCaption?.parentElement?.className).not.toContain('flex-wrap')

    const download = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Download script'
    )
    await act(async () => download?.click())
    expect(saveBlobFile).toHaveBeenCalledWith(
      expect.objectContaining({ suggestedName: 'sin-v1.py', mimeType: 'text/x-python' })
    )

    const executionLinks = [...container.querySelectorAll('button')].filter(
      (button) => button.textContent === 'Execution Log'
    )
    expect(executionLinks).toHaveLength(2)
    await act(async () => executionLinks.at(-1)?.click())
    await flush()
    expect(getVersionExecution).toHaveBeenCalledOnce()
  })

  it('labels deterministic helper replay without attributing it to an LLM', async () => {
    act(() => root.unmount())
    container.replaceChildren()
    root = createRoot(container)
    getCodeReconstruction.mockResolvedValue({
      state: 'ready',
      origin: 'app-replay',
      language: 'python',
      sourceTruncated: false
    })
    generateCodeReconstruction.mockResolvedValue({
      state: 'cached',
      value: {
        origin: 'app-replay',
        code: 'print(1)',
        language: 'python',
        generatedAt: '2026-07-27T20:05:00.000Z',
        sourceTruncated: false
      }
    })

    await act(async () =>
      root.render(<ArtifactProvenancePanel item={item} projectId="project-1" onClose={vi.fn()} />)
    )
    await flush()
    expect(container.textContent).toContain(
      'This script can be reconstructed directly from the immutable Execution Log.'
    )

    const generate = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Generate script'
    )
    await act(async () => generate?.click())
    await flush()

    expect(container.textContent).toContain(
      'Reconstructed directly from the immutable Execution Log'
    )
    expect(container.textContent).not.toContain('LLM-generated reconstruction')
  })

  it('does not present Review absence while the lazy section is loading', async () => {
    let resolveReview!: (value: { review: ArtifactVersionProvenance['review'] }) => void
    getVersionReview.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveReview = resolve
        })
    )

    await clickTab('Review')

    expect(container.textContent).toContain('Loading Review')
    expect(container.textContent).not.toContain('No review for this version')
    expect(container.textContent).not.toContain('Model · not triggered')

    await act(async () => resolveReview({ review: provenance().review }))

    expect(container.querySelector('[data-testid="reviewer-card"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Loading Review')
  })

  it('waits for the lazy Execution response before presenting unavailable evidence', async () => {
    let resolveExecution!: (value: { execution: ArtifactVersionProvenance['execution'] }) => void
    getVersionExecution.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveExecution = resolve
        })
    )

    await clickTab('Execution Log')

    expect(container.textContent).toContain('Loading Execution Log')
    expect(container.textContent).not.toContain(
      'Unable to determine the producer execution for this version'
    )

    await act(async () => resolveExecution({ execution: undefined }))

    expect(container.textContent).toContain(
      'Unable to determine the producer execution for this version'
    )
    expect(container.textContent).not.toContain('Loading Execution Log')
  })

  it('does not present Message snapshot absence while the lazy section is loading', async () => {
    let resolveMessages!: (value: { messages: ArtifactVersionProvenance['messages'] }) => void
    getVersionMessages.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveMessages = resolve
        })
    )

    await clickTab('Messages')

    expect(container.textContent).toContain('Loading Messages')
    expect(container.textContent).not.toContain('immutable message snapshot is not available')

    await act(async () => resolveMessages({ messages: provenance().messages }))

    expect(container.querySelector('[data-testid="workspace-message"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Loading Messages')
  })

  it('asks for an update when a Message snapshot uses a newer persistence version', async () => {
    getVersionMessages.mockResolvedValueOnce({
      messages: { state: 'unavailable', reason: 'message-snapshot-unsupported' }
    })

    await clickTab('Messages')
    await flush()

    expect(container.textContent).toContain(
      'This message snapshot was created by a newer version of Open-Science. Update the app to view it.'
    )
    expect(container.textContent).not.toContain('(message-snapshot-unsupported)')
  })

  it('reuses a loaded lazy section when switching away and back', async () => {
    await clickTab('Messages')
    await flush()
    expect(getVersionMessages).toHaveBeenCalledOnce()

    await clickTab('Execution Log')
    await flush()
    expect(getVersionExecution).toHaveBeenCalledOnce()

    await clickTab('Messages')
    await flush()

    expect(getVersionMessages).toHaveBeenCalledOnce()
    expect(container.querySelector('[data-testid="workspace-message"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Loading Messages')
  })

  it('loads the selected Version section when switching Versions inside Provenance', async () => {
    const renderPanel = (selectedItem: PreviewFileItem): boolean => {
      root.render(
        <ArtifactProvenancePanel
          item={selectedItem}
          projectId="project-1"
          onClose={vi.fn()}
          onVersionChange={renderPanel}
        />
      )
      return true
    }
    await act(async () => renderPanel(item))
    await flush()
    getVersionMessages.mockImplementation(async (request: { versionId: string }) => {
      const messages = provenance().messages
      if (messages.state !== 'available') throw new Error('Expected available fixture messages')
      return {
        messages: {
          ...messages,
          items: messages.items.map((message) => ({
            ...message,
            content: `${request.versionId}: ${message.content}`
          }))
        }
      }
    })

    await clickTab('Messages')
    await flush()
    expect(container.textContent).toContain('version-1: The plot is ready.')

    const next = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Next Artifact version"]'
    )
    await act(async () => next?.click())
    await flush()

    expect(getVersionMessages).toHaveBeenLastCalledWith(
      expect.objectContaining({ versionId: 'version-2' })
    )
    expect(container.textContent).toContain('version-2: The plot is ready.')
    expect(container.textContent).not.toContain('(not-loaded)')
  })

  it('does not commit its selected Version when the owning surface rejects the switch', async () => {
    const onVersionChange = vi.fn(() => false)
    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={item}
          projectId="project-1"
          onClose={vi.fn()}
          onVersionChange={onVersionChange}
        />
      )
    )
    await flush()

    const next = container.querySelector<HTMLButtonElement>('[aria-label="Next Artifact version"]')
    expect(next).not.toBeNull()
    await act(async () => next?.click())
    await flush()

    expect(onVersionChange).toHaveBeenCalledOnce()
    expect(container.textContent).toContain('v1')
    expect(getVersionProvenance).not.toHaveBeenCalledWith(
      expect.objectContaining({ versionId: 'version-2' })
    )
  })

  it('renders producer inputs in Code and opens the exact immutable input Version', async () => {
    expect(container.querySelector('[aria-label="Inputs"]')?.textContent).toContain('groups.csv')
    expect(container.querySelector('[aria-label="Inputs"]')?.textContent).toContain('v3')
    expect(container.textContent).not.toContain('must-not-reach-rendered-input')

    const input = [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent?.includes('groups.csv')
    )
    await act(async () => input?.click())

    expect(usePreviewWorkbenchStore.getState().items).toContainEqual(
      expect.objectContaining({
        id: 'upload:upload-1',
        sessionId: 'source-session-1',
        selectedVersionId: 'upload-version-1',
        versionNumber: 3,
        path: expect.stringContaining('notebook-input:')
      })
    )
  })

  it('synchronizes version selection with the stable preview workbench item', async () => {
    const next = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Next Artifact version"]'
    )

    await act(async () => next?.click())
    await flush()

    expect(usePreviewWorkbenchStore.getState().items).toContainEqual(
      expect.objectContaining({
        id: 'artifact-1',
        selectedVersionId: 'version-2',
        versionNumber: 2,
        path: 'artifact-version:project-1/session-1/artifact-1/version-2'
      })
    )
  })

  it('keeps a local Provenance selection while the owner retains the preview item', async () => {
    act(() => root.unmount())
    container.replaceChildren()
    root = createRoot(container)
    const onVersionChange = vi.fn(() => true)

    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={{ ...item, selectedVersionId: 'version-2', versionNumber: 2 }}
          projectId="project-1"
          onClose={vi.fn()}
          onVersionChange={onVersionChange}
          preserveVersionSelection
        />
      )
    )
    await flush()

    const previous = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Previous Artifact version"]'
    )
    expect(previous?.disabled).toBe(false)
    await act(async () => previous?.click())
    await flush()

    expect(onVersionChange).toHaveBeenCalledWith(
      expect.objectContaining({ selectedVersionId: 'version-1', versionNumber: 1 })
    )
    expect(container.querySelector('[data-testid="artifact-provenance"]')?.textContent).toContain(
      'v1'
    )
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="Next Artifact version"]')
        ?.disabled
    ).toBe(false)
  })

  it('renders captured Messages through the normal Session message surface without GENERATED cards', async () => {
    await clickTab('Messages')

    expect(workspaceMessageItemSpy).toHaveBeenCalledTimes(2)
    expect(workspaceMessageItemSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({ id: 'agent-1' }),
        artifacts: [],
        showUserActions: false,
        contentPaddingClassName: 'px-0 md:px-0'
      })
    )
    expect(workspaceMessageItemSpy.mock.lastCall?.[0].message).not.toHaveProperty('completedAt')
    expect(workspaceActivityGroupSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        group: expect.objectContaining({
          activities: [expect.objectContaining({ id: 'activity-1' })]
        }),
        contentPaddingClassName: 'px-0 md:px-0'
      })
    )
    expect(container.textContent).not.toContain('GENERATED')
  })

  it('restores immutable Reviewer Correction attribution into the shared Message presentation', async () => {
    getVersionMessages.mockResolvedValue({
      messages: {
        state: 'available',
        items: [
          {
            id: 'correction-1',
            role: 'user',
            content: '[Auditor] Correct the unsupported claim.',
            attribution: {
              kind: 'application',
              feature: 'reviewer',
              purpose: 'correction',
              causeReviewId: 'review-1'
            },
            createdAt: 1
          }
        ],
        activities: [],
        activityGroups: []
      }
    })

    await clickTab('Messages')

    expect(workspaceMessageItemSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({
          id: 'correction-1',
          attribution: {
            kind: 'application',
            feature: 'reviewer',
            purpose: 'correction',
            causeReviewId: 'review-1'
          }
        }),
        showUserActions: false
      })
    )
  })

  it('reuses the existing ReviewerCard presentation for the selected Version assessment', async () => {
    await clickTab('Review')

    expect(container.querySelector('[data-testid="reviewer-card"]')?.textContent).toContain(
      'The curve matches the executed code'
    )
    expect(reviewerCardSpy).toHaveBeenCalledWith(expect.objectContaining({ defaultExpanded: true }))
  })

  it('projects a pass Review with zero checks without inventing Review Check evidence', async () => {
    const baseProjection = provenance().review
    if (baseProjection.state !== 'available') throw new Error('Expected available review fixture.')
    const emptyPassAssessment = { ...review, checks: [], submittedChecks: [] }
    getVersionReview.mockResolvedValue({
      review: {
        state: 'available',
        value: {
          ...baseProjection.value,
          selectedVersionAssessment: emptyPassAssessment,
          currentDirectAssessment: emptyPassAssessment,
          latestChainReview: emptyPassAssessment,
          selectedVersionChecks: [],
          turnLevelChecks: []
        }
      }
    })

    await clickTab('Review')
    await flush()

    expect(reviewerCardSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        review: expect.objectContaining({
          outcome: 'pass',
          checks: [],
          submittedChecks: []
        })
      })
    )
    expect(container.querySelector('[data-testid="reviewer-card"]')?.textContent).not.toContain(
      'The curve matches the executed code'
    )
  })

  it('renders the Reviewer-owned selected Version projection without mutating frozen history', async () => {
    const selectedTrackedSource = {
      ...check,
      id: 'tracked-selected',
      status: 'fail' as const,
      claim: 'Selected source issue'
    }
    const otherTrackedSource = {
      ...selectedTrackedSource,
      id: 'tracked-other',
      claim: 'Other source issue'
    }
    const selectedNew = { ...check, id: 'new-selected', claim: 'Selected new check' }
    const otherNew = {
      ...check,
      id: 'new-other',
      claim: 'Other new check',
      artifactVersionId: 'version-2'
    }
    const turnNew = {
      ...check,
      id: 'new-turn',
      claim: 'Turn-level check',
      artifactVersionId: undefined
    }
    const submittedChecks = [
      {
        kind: 'tracked' as const,
        submissionIndex: 0,
        sourceFindingId: selectedTrackedSource.id,
        dispositionOutcome: 'still_open' as const,
        assessedArtifactVersionId: 'version-1',
        assessment: {
          status: 'fail' as const,
          claim: 'Selected tracked assessment',
          evidence: 'Selected tracked evidence',
          artifactVersionId: 'version-1',
          sortIndex: 0
        },
        sourceCheck: selectedTrackedSource
      },
      {
        kind: 'tracked' as const,
        submissionIndex: 1,
        sourceFindingId: otherTrackedSource.id,
        dispositionOutcome: 'still_open' as const,
        assessedArtifactVersionId: 'version-2',
        assessment: {
          status: 'fail' as const,
          claim: 'Other tracked assessment',
          evidence: 'Other tracked evidence',
          artifactVersionId: 'version-2',
          sortIndex: 1
        },
        sourceCheck: otherTrackedSource
      },
      { kind: 'new' as const, submissionIndex: 2, check: selectedNew },
      { kind: 'new' as const, submissionIndex: 3, check: otherNew },
      { kind: 'new' as const, submissionIndex: 4, check: turnNew }
    ]
    const assessment = { ...review, checks: [selectedNew, otherNew, turnNew], submittedChecks }
    const selectedVersionAssessment = {
      ...assessment,
      checks: [selectedNew, turnNew],
      submittedChecks: [submittedChecks[0]!, submittedChecks[2]!, submittedChecks[4]!]
    }
    const baseProjection = provenance().review
    if (baseProjection.state !== 'available') throw new Error('Expected available review fixture.')
    getVersionReview.mockResolvedValue({
      review: {
        state: 'available',
        value: {
          ...baseProjection.value,
          selectedVersionAssessment,
          currentDirectAssessment: assessment,
          latestChainReview: assessment,
          selectedVersionChecks: [selectedNew],
          turnLevelChecks: [turnNew]
        }
      }
    })

    await clickTab('Review')
    await flush()

    const renderedReview = reviewerCardSpy.mock.lastCall?.[0].review as {
      submittedChecks: typeof submittedChecks
    }
    expect(
      renderedReview.submittedChecks.map((item) =>
        item.kind === 'new' ? item.check.id : item.sourceFindingId
      )
    ).toEqual(['tracked-selected', 'new-selected', 'new-turn'])
    expect(submittedChecks).toHaveLength(5)
  })

  it('uses checkId as the active Session Reviewer identity when findingId is absent', async () => {
    await clickTab('Review')
    const open = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Open check-only transcript'
    )
    await act(async () => open?.click())

    const reviewerItem = usePreviewWorkbenchStore
      .getState()
      .items.find((candidate) => candidate.type === 'tool' && candidate.toolKind === 'reviewer')
    expect(reviewerItem).toBeDefined()
    if (!reviewerItem || reviewerItem.type !== 'tool') {
      throw new Error('Expected the Reviewer action to open a tool preview item.')
    }
    expect(reviewerItem.reviewerActiveFindingId).toBe('check-only')
  })

  it('does not present a saved Review as current when its active source Session is unavailable', async () => {
    getVersionReview.mockResolvedValue({
      review: { state: 'unavailable', reason: 'source-session-unavailable' }
    })

    await clickTab('Review')
    await flush()

    expect(container.textContent).toContain('Review unavailable')
    expect(container.textContent).toContain('saved review cannot be verified as current')
    expect(container.querySelector('[data-testid="reviewer-card"]')).toBeNull()
  })

  it('keeps cache reuse in collapsed diagnostics without reporting partial capture', async () => {
    const complete = provenance()
    complete.evidence.environment = {
      ...complete.evidence.environment!,
      capture_status: 'complete',
      warnings: ['inventory-cache-best-effort']
    }
    getVersionProvenance.mockResolvedValue(complete)
    await act(async () => root.render(null))
    await act(async () =>
      root.render(<ArtifactProvenancePanel item={item} projectId="project-1" onClose={vi.fn()} />)
    )
    await clickTab('Environment')
    await flush()
    expect(container.textContent).toContain('Complete lock')
    expect(container.textContent).not.toContain('Partial capture details')
    const capture = [...container.querySelectorAll('details')].find(
      (element) => element.querySelector('summary')?.textContent === 'Capture details'
    )
    expect(capture?.open).toBe(false)
    expect(capture?.textContent).toContain('Inventory cache was reused')
    expect(capture?.querySelector('[role="status"]')).toBeNull()
  })

  it('searches the full package inventory and recovers from an empty search result', async () => {
    await clickTab('Environment')
    await flush()
    vi.useFakeTimers()
    const input = container.querySelector<HTMLInputElement>('[aria-label="Search packages"]')!
    const details = input.closest('details')!
    expect(details.open).toBe(false)
    await act(async () => details.querySelector('summary')?.click())
    expect(details.open).toBe(true)
    const search = async (query: string): Promise<void> => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          input,
          query
        )
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    await search('LIBZ')
    expect(input.value).toBe('LIBZ')
    expect(details.querySelector('tbody')?.textContent).toContain('numpy')
    await act(async () => vi.advanceTimersByTime(250))
    expect(details.querySelector('tbody')?.textContent).toContain('libzlib')
    expect(details.querySelector('tbody')?.textContent).not.toContain('numpy')
    await search('no-such-package')
    await act(async () => vi.advanceTimersByTime(250))
    expect(details.textContent).toContain('No matching packages')
    await search('')
    expect(details.querySelector('tbody')?.textContent).toContain('numpy')
    expect(details.querySelector('tbody')?.textContent).not.toContain('libzlib')
  })

  it('shows a three-column relevant-package table and retains access to the full inventory', async () => {
    await clickTab('Environment')
    await flush()

    expect(container.textContent).toContain('Package')
    expect(container.textContent).toContain('Version')
    expect(container.textContent).toContain('State')
    expect(container.textContent).toContain('numpy')
    expect(container.textContent).not.toContain('libzlib')
    expect(container.textContent).toContain('Show all 2 packages')
    expect(container.textContent).toContain('Operations')
    expect(container.textContent).toContain(
      '2 earlier operations omitted from this bounded history.'
    )
    expect(container.textContent).toContain('Retained entries begin')
    expect(container.textContent).toContain('Inventory cache was reused without a full validation')
    expect(container.textContent).toContain('Live Kernel package state unavailable.')
    expect(
      [...container.querySelectorAll('[role="status"]')].some(
        (notice) =>
          notice.textContent?.includes('Live Kernel package state unavailable.') &&
          notice.textContent?.includes('Inventory cache was reused')
      )
    ).toBe(true)
    expect(container.textContent).toContain('create')
    expect(container.textContent).toContain('numpy 2.4.6')
    expect(container.textContent).toContain(
      'Observed since the previous snapshot (not attributed to this operation)'
    )
    expect(container.textContent).toContain('packaging 25.0 → 26.0')
    const operationTimeHeader = [...container.querySelectorAll('th')].find(
      (header) => header.textContent === 'Time'
    )
    expect(operationTimeHeader?.className).toContain('w-[34%]')
    const operationTime = container.querySelector('time[datetime="2026-07-27T19:00:00.000Z"]')
    expect(operationTime?.className).toContain('whitespace-normal')
    expect(operationTime?.className).toContain('break-words')
    expect(operationTime?.className).not.toContain('whitespace-nowrap')
    const operationsTable = [...container.querySelectorAll('table')].find((table) =>
      [...table.querySelectorAll('th')].some((header) => header.textContent === 'Operation')
    )
    const packagesCell = [...(operationsTable?.querySelectorAll('td') ?? [])].find(
      (cell) => cell.textContent === 'numpy 2.4.6'
    )
    expect(packagesCell?.className).toContain('whitespace-normal')
    expect(packagesCell?.className).toContain('break-words')
    expect(packagesCell?.className).not.toContain('truncate')

    const showAll = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Show all 2 packages')
    )
    await act(async () => showAll?.click())
    expect(container.textContent).toContain('libzlib')
  })

  it('downloads the exact captured Environment lock for this Artifact Version', async () => {
    await clickTab('Environment')
    await flush()

    expect(container.textContent).toContain('Captured environment locks')
    expect(container.textContent).toContain('Python lock')
    expect(container.textContent).toContain('Complete lock')
    expect(container.textContent).toContain(`sha256-${'e'.repeat(64)}`)
    expect(container.textContent).toContain('macOS · arm64 · Conda, uv')
    const download = [...container.querySelectorAll('button')].find(
      (button) => button.getAttribute('aria-label') === 'Download Python lock'
    )
    expect(download?.className).toContain('whitespace-nowrap')
    expect(download?.parentElement?.className).toContain('flex-wrap')
    await act(async () => download?.click())

    expect(exportEnvironmentLock).toHaveBeenCalledWith({
      projectId: 'project-1',
      appSessionId: 'session-1',
      artifactId: 'artifact-1',
      versionId: 'version-1',
      lockChecksum: 'e'.repeat(64)
    })
    expect(saveBlobFile).not.toHaveBeenCalled()
  })

  it('reuses pending and loaded lock details across tab switches and remounts', async () => {
    let resolve!: (value: unknown) => void
    const info = { platform: 'darwin', architecture: 'arm64', packageManagers: ['conda'] }
    describeEnvironmentLock.mockReturnValue(
      new Promise((done) => {
        resolve = done
      })
    )
    await clickTab('Environment')
    await clickTab('Code')
    await clickTab('Environment')
    expect(describeEnvironmentLock).toHaveBeenCalledTimes(1)
    await act(async () => resolve(info))
    await act(async () => root.render(null))
    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={item}
          projectId="project-1"
          selectedTab="environment"
          onClose={vi.fn()}
        />
      )
    )
    await flush()
    expect(describeEnvironmentLock).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('macOS · arm64')
  })

  it('retries failed lock details in place', async () => {
    describeEnvironmentLock.mockRejectedValueOnce(new Error('temporary read failure'))
    await clickTab('Environment')
    await flush()
    const retry = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Retry'
    )
    expect(retry).toBeDefined()
    await act(async () => retry!.click())
    expect(describeEnvironmentLock).toHaveBeenCalledTimes(2)
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="Download Python lock"]')?.disabled
    ).toBe(false)
  })

  it('retains reusable environment creation while its Preview is unmounted', async () => {
    let resolve!: (value: unknown) => void
    createEnvironmentFromLock.mockReturnValue(
      new Promise((done) => {
        resolve = done
      })
    )
    await clickTab('Environment')
    await flush()
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Create reusable environment"]')!
        .click()
    )
    await act(async () => root.render(null))
    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={item}
          projectId="project-1"
          selectedTab="environment"
          onClose={vi.fn()}
        />
      )
    )
    await flush()
    const create = container.querySelector<HTMLButtonElement>(
      '[aria-label="Create reusable environment"]'
    )!
    expect(create.disabled).toBe(true)
    expect(create.textContent).toBe('Creating…')
    await act(async () =>
      resolve({ environmentName: 'repro-eeeeeeeeeeee', kernelKind: 'python', reused: false })
    )
    expect(container.textContent).toContain('Reusable environment created as repro-eeeeeeeeeeee.')
    expect(createEnvironmentFromLock).toHaveBeenCalledTimes(1)
  })

  it('creates a reusable managed environment from the captured lock', async () => {
    await clickTab('Environment')
    await flush()
    const createEnvironment = [...container.querySelectorAll('button')].find(
      (button) => button.getAttribute('aria-label') === 'Create reusable environment'
    )

    await act(async () => createEnvironment?.click())

    expect(createEnvironmentFromLock).toHaveBeenCalledWith({
      projectId: 'project-1',
      appSessionId: 'session-1',
      artifactId: 'artifact-1',
      versionId: 'version-1',
      lockChecksum: 'e'.repeat(64)
    })
    expect(container.textContent).toContain('Reusable environment created as repro-eeeeeeeeeeee.')
  })

  it('lists each relevant Python and R lock with its capture state', async () => {
    const execution = provenance().execution!
    const pythonRun = execution.runs[0]!
    getVersionExecution.mockResolvedValue({
      execution: {
        ...execution,
        runs: [
          {
            ...pythonRun,
            environmentLock: {
              state: 'partial',
              format: 'environment-lock-bundle',
              lockChecksum: 'f'.repeat(64),
              partialReasons: ['native-lock-file-best-effort']
            }
          },
          {
            ...pythonRun,
            runId: 'notebook-run-r',
            runIndex: 1,
            kernelKind: 'r',
            environmentName: 'r',
            environmentLock: {
              state: 'available',
              format: 'environment-lock-bundle',
              lockChecksum: 'a'.repeat(64)
            }
          }
        ]
      }
    })

    await clickTab('Environment')
    await flush()

    expect(container.textContent).toContain('Partial lock')
    expect(container.textContent).toContain('Complete lock')
    expect(container.textContent).toContain(
      'Inspection only; this partial lock cannot run a reproducibility check.'
    )
    expect(container.textContent).toContain(
      'A native package lock was captured on a best-effort basis.'
    )
    expect(container.textContent).toContain('Download bundle')
    expect(container.querySelector('[aria-label="Download Python lock"]')).not.toBeNull()
    expect(container.querySelector('[aria-label="Download R lock"]')).not.toBeNull()
  })

  it.each([false, true])(
    'preserves partial lock diagnostics across runs sharing a checksum (reverse: %s)',
    async (reverse) => {
      const execution = provenance().execution!
      const run = execution.runs[0]!
      const runs = [
        {
          ...run,
          environmentLock: {
            state: 'partial' as const,
            format: 'environment-lock-bundle' as const,
            lockChecksum: 'e'.repeat(64),
            partialReasons: ['non-conda-package-detected' as const],
            diagnostics: [
              {
                reason: 'package-lock-missing' as const,
                packageName: 'scipy',
                observedVersion: '1.16.0'
              },
              {
                reason: 'package-version-mismatch' as const,
                packageName: 'numpy',
                observedVersion: '2.3.2',
                lockedVersion: '2.2.6'
              }
            ]
          }
        },
        {
          ...run,
          runId: 'second-run',
          runIndex: 1,
          environmentLock: {
            state: 'available' as const,
            format: 'environment-lock-bundle' as const,
            lockChecksum: 'e'.repeat(64)
          }
        },
        {
          ...run,
          runId: 'third-run',
          runIndex: 2,
          environmentLock: {
            state: 'partial' as const,
            format: 'environment-lock-bundle' as const,
            lockChecksum: 'e'.repeat(64),
            partialReasons: ['environment-manifest-partial' as const],
            diagnostics: [
              {
                reason: 'package-lock-missing' as const,
                packageName: 'scipy',
                observedVersion: '1.16.0'
              }
            ]
          }
        }
      ]
      getVersionExecution.mockResolvedValue({
        execution: { ...execution, runs: reverse ? runs.reverse() : runs }
      })
      await clickTab('Environment')
      await flush()
      expect(container.textContent).toContain('Partial lock')
      expect(container.textContent).not.toContain('Complete lock')
      expect(container.textContent).toContain('Package inventory was incomplete.')
      expect(container.textContent).toContain('No exact lock was captured for scipy (1.16.0).')
      expect(container.textContent).toContain('numpy: installed 2.3.2, locked 2.2.6.')
      expect(container.textContent?.match(/No exact lock was captured for scipy/g)).toHaveLength(1)
      expect(container.querySelector('[aria-label="Create reusable environment"]')).toBeNull()
    }
  )

  it('downloads the exact captured producer block with the matching kernel extension', async () => {
    const download = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Download'
    )
    expect(download).toBeTruthy()
    await act(async () => download?.click())

    expect(saveBlobFile).toHaveBeenCalledWith(
      expect.objectContaining({ suggestedName: 'sin-v1.py', mimeType: 'text/x-python' })
    )
    const request = saveBlobFile.mock.calls[0]?.[0] as { data: ArrayBuffer }
    expect(new TextDecoder().decode(request.data)).toBe('import numpy as np\nnp.sin(0)')
  })

  it('downloads an immutable notebook projection from the captured Execution Log', async () => {
    await clickTab('Execution Log')

    const download = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Download notebook'
    )
    expect(download).toBeTruthy()
    await act(async () => download?.click())

    expect(saveBlobFile).toHaveBeenCalledWith(
      expect.objectContaining({
        suggestedName: 'sin-v1.ipynb',
        mimeType: 'application/x-ipynb+json'
      })
    )
    const request = saveBlobFile.mock.calls[0]?.[0] as { data: ArrayBuffer }
    const notebook = JSON.parse(new TextDecoder().decode(request.data)) as {
      cells: Array<{ source: string[] }>
    }
    expect(notebook.cells[0]?.source.join('')).toContain('np.sin(0)')
  })

  it('exports each kernel separately when the Execution Log contains mixed kernels', async () => {
    const execution = provenance().execution!
    getVersionExecution.mockResolvedValue({
      execution: {
        ...execution,
        runs: [
          ...execution.runs,
          {
            ...execution.runs[0],
            runId: 'notebook-run-r',
            runIndex: 1,
            kernelKind: 'r',
            script: 'plot(sin(0))'
          }
        ]
      }
    })

    await clickTab('Execution Log')
    await flush()
    const download = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Download notebook')
    )
    await act(async () => download?.click())

    expect(saveBlobFile).toHaveBeenCalledTimes(2)
    expect(saveBlobFile).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ suggestedName: 'sin-v1-python.ipynb' })
    )
    expect(saveBlobFile).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ suggestedName: 'sin-v1-r.ipynb' })
    )
    for (const [index, kernel] of ['python', 'r'].entries()) {
      const notebook = JSON.parse(new TextDecoder().decode(saveBlobFile.mock.calls[index]![0].data))
      expect(notebook.metadata.open_science).toMatchObject({
        kernel_filter: kernel,
        snapshot_scope: { retained_run_count: 2, kernels: ['python', 'r'] }
      })
      expect(notebook.cells[0].cell_type).toBe('markdown')
      expect(notebook.cells[0].source.join('')).toContain(`only ${kernel} runs`)
      const code = notebook.cells.filter((cell: { cell_type: string }) => cell.cell_type === 'code')
      expect(code).toHaveLength(1)
      expect(code[0].source.join('')).toContain(kernel === 'python' ? 'np.sin(0)' : 'plot(sin(0))')
    }
  })

  it('discloses bounded execution evidence instead of presenting it as complete', async () => {
    const execution = provenance().execution!
    getVersionExecution.mockResolvedValue({
      execution: {
        ...execution,
        truncation: {
          reason: 'payload-limit',
          omittedLeadingRunCount: 3,
          omittedOutputCount: 17,
          omittedInputCount: 2
        }
      }
    })

    await clickTab('Execution Log')
    await flush()

    expect(container.textContent).toContain(
      'Execution evidence was bounded for storage: omitted 3 earlier runs, 17 outputs, and 2 inputs.'
    )
  })

  it('surfaces a segmented evidence loading failure instead of silently showing empty evidence', async () => {
    getVersionExecution.mockRejectedValueOnce(new Error('execution snapshot unavailable'))

    await clickTab('Execution Log')
    await flush()

    expect(container.textContent).toContain('execution snapshot unavailable')
    expect(getVersionExecution).toHaveBeenCalledOnce()

    await clickTab('Code')

    expect(container.textContent).toContain('Captured producer block')
    expect(container.textContent).not.toContain('execution snapshot unavailable')
  })

  it('keeps the Execution Log visible and reports notebook download failures', async () => {
    saveBlobFile.mockRejectedValueOnce(new Error('save cancelled'))
    await clickTab('Execution Log')

    const download = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Download notebook'
    )
    await act(async () => download?.click())
    await flush()

    expect(container.textContent).toContain('save cancelled')
    expect(container.querySelector('[data-testid="notebook-run"]')).not.toBeNull()
  })
})

describe('Provenance selection and evidence completeness', () => {
  it('follows an external version selection after accepting a panel navigation', async () => {
    const renderPanel = (selectedItem: PreviewFileItem): boolean => {
      root.render(
        <ArtifactProvenancePanel
          item={selectedItem}
          projectId="project-1"
          onClose={vi.fn()}
          onVersionChange={renderPanel}
        />
      )
      return true
    }
    await act(async () => renderPanel(item))
    const next = (): HTMLButtonElement =>
      container.querySelector<HTMLButtonElement>('[aria-label="Next Artifact version"]')!
    expect(next().disabled).toBe(false)
    await act(async () => next().click())
    await flush()
    expect(getVersionProvenance).toHaveBeenLastCalledWith(
      expect.objectContaining({ versionId: 'version-2' })
    )
    expect(next().disabled).toBe(true)

    await act(async () => renderPanel({ ...item }))
    await flush()
    expect
      .soft(getVersionProvenance)
      .toHaveBeenLastCalledWith(expect.objectContaining({ versionId: 'version-1' }))
    expect
      .soft(window.api.artifacts.getLineage)
      .toHaveBeenLastCalledWith(expect.objectContaining({ versionId: 'version-1' }))
    expect(next().disabled).toBe(false)
  })

  it('keeps the mounted provenance pane aligned with the owning preview selection', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {
          /* jsdom does not measure layout. */
        }
        unobserve(): void {
          /* jsdom does not measure layout. */
        }
        disconnect(): void {
          /* jsdom does not measure layout. */
        }
      }
    )
    const Owner = (): React.JSX.Element => {
      const [selected, setSelected] = useState(item)
      return (
        <>
          <button onClick={() => setSelected({ ...item })}>Select original file version</button>
          <PreviewFileSurface
            item={selected}
            onItemChange={setSelected}
            onClose={vi.fn()}
            provenanceEntry="leading"
          />
        </>
      )
    }
    try {
      await act(async () => root.render(<Owner />))
      await flush()
      const open = container.querySelector<HTMLButtonElement>(
        '[aria-label="Open Provenance for sin.png"]'
      )!
      expect(open).not.toBeNull()
      await act(async () => open.click())
      await flush()
      const pane = container.querySelector('[data-testid="preview-provenance-pane"]')!
      expect(pane).not.toBeNull()
      const next = (): HTMLButtonElement =>
        pane.querySelector<HTMLButtonElement>('[aria-label="Next Artifact version"]')!
      await act(async () => next().click())
      await flush()
      expect(container.querySelector('[data-testid="preview-version"]')?.textContent).toBe(
        'version-2'
      )
      expect(next().disabled).toBe(true)
      await clickTab('Select original file version')
      await flush()
      expect(container.querySelector('[data-testid="preview-version"]')?.textContent).toBe(
        'version-1'
      )
      expect(container.querySelector('[data-testid="preview-provenance-pane"]')).toBe(pane)
      expect(next().disabled).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('reads a pending message snapshot again after file metadata changes and the tab reopens', async () => {
    getVersionMessages.mockResolvedValueOnce({
      messages: { state: 'unavailable', reason: 'message-snapshot-pending' }
    })
    await clickTab('Messages')
    await flush()
    expect(getVersionMessages).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('message-snapshot-pending')
    await clickTab('Code')
    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={{ ...item, mtimeMs: 2, versionNumber: 1 }}
          projectId="project-1"
          onClose={vi.fn()}
        />
      )
    )
    await clickTab('Messages')
    await flush()
    expect.soft(getVersionMessages).toHaveBeenCalledTimes(2)
    expect.soft(container.textContent).toContain('The plot is ready.')

    // Remounting proves the same version's available response can be read and displayed.
    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          key="reopened"
          item={item}
          projectId="project-1"
          onClose={vi.fn()}
          initialTab="messages"
        />
      )
    )
    await flush()
    expect(container.textContent).toContain('The plot is ready.')
  })

  it('rechecks pending messages explicitly without polling and retains a ready snapshot on refresh', async () => {
    const pending = { messages: { state: 'unavailable', reason: 'message-snapshot-pending' } }
    getVersionMessages.mockResolvedValueOnce(pending).mockResolvedValueOnce(pending)
    await clickTab('Messages')
    await flush()
    const recheck = (): HTMLButtonElement | undefined =>
      [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Recheck message snapshot'
      )
    expect(recheck()).toBeDefined()
    await act(async () => recheck()!.click())
    await flush()
    expect(getVersionMessages).toHaveBeenCalledTimes(2)
    expect(recheck()).toBeDefined()
    await flush()
    expect(getVersionMessages).toHaveBeenCalledTimes(2)
    await act(async () => recheck()!.click())
    await flush()
    expect(getVersionMessages).toHaveBeenCalledTimes(3)
    expect(container.textContent).toContain('The plot is ready.')
    expect(recheck()).toBeUndefined()
    await clickTab('Code')
    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={{ ...item, mtimeMs: 3 }}
          projectId="project-1"
          onClose={vi.fn()}
        />
      )
    )
    await clickTab('Messages')
    await flush()
    expect(getVersionMessages).toHaveBeenCalledTimes(3)
    expect(container.textContent).toContain('The plot is ready.')
  })

  it('rechecks pending messages when file metadata changes while Messages stays open', async () => {
    getVersionMessages.mockResolvedValueOnce({
      messages: { state: 'unavailable', reason: 'message-snapshot-pending' }
    })
    await clickTab('Messages')
    await flush()
    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={{ ...item, mtimeMs: 3 }}
          projectId="project-1"
          onClose={vi.fn()}
        />
      )
    )
    await flush()
    expect(getVersionMessages).toHaveBeenCalledTimes(2)
    expect(container.textContent).toContain('The plot is ready.')
  })

  it('preserves known execution omissions in the downloaded notebook', async () => {
    const truncation = {
      reason: 'payload-limit',
      omittedLeadingRunCount: 3,
      omittedOutputCount: 17,
      omittedInputCount: 2
    }
    getVersionExecution.mockResolvedValue({ execution: { ...provenance().execution!, truncation } })
    await clickTab('Execution Log')
    await flush()
    expect(container.textContent).toContain('omitted 3 earlier runs, 17 outputs, and 2 inputs')
    await clickTab('Download notebook')
    expect(saveBlobFile).toHaveBeenCalledOnce()
    const notebook = JSON.parse(new TextDecoder().decode(saveBlobFile.mock.calls[0]![0].data))
    expect.soft(notebook.metadata.open_science.truncation).toEqual(truncation)
    expect(notebook.cells[0]).toMatchObject({ cell_type: 'markdown' })
    expect(notebook.cells[0].source.join('')).toContain(
      'omitted 3 earlier runs, 17 outputs, and 2 inputs'
    )
  })

  const capturedTable = (): NonNullable<ArtifactVersionProvenance['execution']> => {
    const base = provenance().execution!
    const snapshot = buildBoundedExecutionSnapshot(
      {
        schemaVersion: 2,
        rootFrameId: base.rootFrameId,
        agentFrameId: base.agentFrameId,
        messageBranchId: base.messageBranchId,
        terminalPromptMessageId: base.terminalPromptMessageId,
        producerRunId: base.producerRunId,
        producerRunIndex: base.producerRunIndex,
        createdAt: base.createdAt
      },
      [
        {
          runIndex: 0,
          run: {
            runId: base.producerRunId,
            cellId: 'cell-1',
            source: 'agent',
            kernelKind: 'python',
            script: 'samples',
            status: 'completed',
            startedAt: 1,
            endedAt: 2,
            text: { stdout: '', stderr: '', traceback: '', plain: [] },
            outputs: [
              {
                type: 'json',
                data: Array.from({ length: 1000 }, (_, i) => ({
                  sample: `S-${i}`,
                  concentration: 3.2
                }))
              }
            ],
            artifacts: [],
            workingFiles: []
          }
        }
      ]
    )
    expect(snapshot.truncation).toBeUndefined()
    expect(snapshot.runs[0]!.outputs[0]).toMatchObject({
      type: 'table',
      columns: ['sample', 'concentration'],
      rowCount: 1000
    })
    expect(snapshot.inputFiles).toEqual([])
    expect(snapshot.helperModules ?? []).toEqual([])
    return { ...snapshot, inputFiles: [], helperModules: [] }
  }

  it('exports captured table columns and original row count along with preview rows', async () => {
    const execution = capturedTable()
    getVersionExecution.mockResolvedValue({ execution })
    await clickTab('Execution Log')
    await clickTab('Download notebook')
    expect(saveBlobFile).toHaveBeenCalledOnce()
    const notebook = JSON.parse(new TextDecoder().decode(saveBlobFile.mock.calls[0]![0].data))
    const data = notebook.cells.find((cell: { cell_type: string }) => cell.cell_type === 'code')
      .outputs[0].data
    expect.soft(data['application/json']).toMatchObject({
      columns: ['sample', 'concentration'],
      rowCount: 1000,
      previewRows: expect.any(Array)
    })
    expect(data['text/plain'].join('')).toContain('concentration')
    expect(data['text/plain'].join('')).toContain('first 100 of 1000 rows')
    expect(data['application/json'].previewRows).toHaveLength(100)
    expect(data['application/json'].previewRows[0]).toEqual(['S-0', 3.2])
  })

  it('discloses the displayed and original row counts for a sampled execution table', async () => {
    getVersionExecution.mockResolvedValue({ execution: capturedTable() })
    await clickTab('Execution Log')
    await flush()
    expect(container.querySelector('[data-testid="notebook-run"]')).not.toBeNull()
    expect(container.textContent).toMatch(/100[\s\S]*1[,]?000/)
  })
})

it('preserves saved run identity without describing provenance evidence as a historical gap', async () => {
  notebookEvidenceProbe.enabled = true
  await clickTab('Execution Log')
  await flush()
  expect(container.querySelector('[data-testid="session-notebook-cell"]')).not.toBeNull()
  const evidence = container.querySelector('[data-testid="notebook-run-evidence"]')
  expect(evidence?.textContent ?? '').toContain('notebook-run-2')
  expect(container.textContent).not.toContain(
    'Environment evidence is incomplete or unavailable. Current packages cannot fill historical gaps.'
  )
})

function imageProvenance(model = 'fixture-image'): ArtifactVersionProvenance {
  const snapshot = provenance()
  snapshot.evidence!.producer = {
    state: 'available',
    kind: 'connector',
    connector_id: 'image-model',
    tool_id: 'edit_image',
    invocation_id: 'image-edit',
    implementation_version: '1',
    arguments_checksum: 'a'.repeat(64),
    association_method: 'app-owned-handler'
  }
  snapshot.evidence!.connector_execution = {
    schema_version: 1,
    arguments_checksum: 'a'.repeat(64),
    normalized_arguments: {
      model,
      parameters: { aspect_ratio: '16:9' },
      sourceVersionId: 'source-version'
    }
  }
  return snapshot
}

it.each([false, true])(
  'keeps image evidence and tabs stable while switching versions (locked: %s)',
  async (lockVersion) => {
    await act(async () => root.unmount())
    root = createRoot(container)
    const second = Promise.withResolvers<ArtifactVersionProvenance>()
    const third = Promise.withResolvers<ArtifactVersionProvenance>()
    const renderVersion = async (version: PreviewFileItem): Promise<void> => {
      await act(async () =>
        root.render(
          <ArtifactProvenancePanel
            item={version}
            projectId="project-1"
            onClose={vi.fn()}
            lockVersion={lockVersion}
          />
        )
      )
      await flush()
    }
    getVersionProvenance.mockResolvedValue(imageProvenance())
    await renderVersion(item)
    expect(container.textContent).toContain('fixture-image')
    const pendingLineage =
      Promise.withResolvers<Awaited<ReturnType<typeof window.api.artifacts.getLineage>>>()
    const loadedLineage = await window.api.artifacts.getLineage({
      projectId: 'project-1',
      appSessionId: item.sessionId,
      artifactId: item.artifactId!
    })
    vi.mocked(window.api.artifacts.getLineage).mockReturnValueOnce(pendingLineage.promise)
    getVersionProvenance.mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise)
    await renderVersion({ ...item, selectedVersionId: 'version-2', name: 'second.png' })
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
      'Execution Log'
    )
    expect(container.querySelector('[role="tab"]')?.textContent).toBe('Execution Log')
    expect(container.textContent).toContain('fixture-image')
    await act(async () => pendingLineage.resolve(loadedLineage))
    await flush()
    expect(
      container.querySelector('[data-testid="artifact-provenance"]')?.getAttribute('aria-busy')
    ).toBe('true')
    expect(container.querySelector('[inert]')?.textContent).toContain('fixture-image')
    expect(container.querySelector('[aria-label="Loading Provenance"]')).toBeNull()
    expect([...container.querySelectorAll('[role="tab"]')].map((node) => node.textContent)).toEqual(
      ['Execution Log', 'Messages', 'Review']
    )
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
      'Execution Log'
    )
    await renderVersion(item)
    await act(async () => second.resolve(imageProvenance('stale-result')))
    expect(container.textContent).not.toContain('stale-result')
    await act(async () => third.resolve(imageProvenance('current-result')))
    expect(container.textContent).toContain('current-result')
    expect(container.querySelector('[inert]')).toBeNull()
  }
)

it.each(['code', 'environment', 'reproducibility'] as const)(
  'replaces the inapplicable %s tab with the saved image receipt',
  async (selectedTab) => {
    await act(async () => root.unmount())
    getVersionProvenance.mockResolvedValue(imageProvenance())
    getCodeReconstruction.mockClear()
    getVersionExecution.mockClear()
    root = createRoot(container)
    await act(async () =>
      root.render(
        <ArtifactProvenancePanel
          item={item}
          projectId="project-1"
          onClose={vi.fn()}
          selectedTab={selectedTab}
        />
      )
    )
    await flush()
    expect([...container.querySelectorAll('[role="tab"]')].map((node) => node.textContent)).toEqual(
      ['Execution Log', 'Messages', 'Review']
    )
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
      'Execution Log'
    )
    expect(container.textContent).toContain('fixture-image')
    expect(container.textContent).not.toContain('source-version')
    expect(container.textContent).not.toContain('16:9')
    const output = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.trim() === 'Output settings'
    )
    expect(output?.getAttribute('aria-expanded')).toBe('false')
    await act(async () => output?.click())
    expect(container.textContent).toContain('16:9')
    expect(container.textContent).not.toContain('Generate script')
    expect(getCodeReconstruction).not.toHaveBeenCalled()
    expect(getVersionExecution).not.toHaveBeenCalled()
  }
)
