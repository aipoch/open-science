import { z } from 'zod'
import type { TaskInteractionDecisionSource } from '../task-interaction-decision-source'

function planSchemaInputType(input: unknown): string {
  if (input === undefined) return 'missing value'
  if (input === null) return 'null'
  if (Array.isArray(input)) return 'array'
  return typeof input
}

export function formatPlanSchemaIssue(issue: z.core.$ZodRawIssue): string | undefined {
  if (issue.code === 'invalid_type') {
    return `Expected ${issue.expected}; received ${planSchemaInputType(issue.input)}`
  }
  if (issue.code === 'invalid_value') {
    const expected = issue.values.map((value) => JSON.stringify(value)).join(', ')
    return `Expected one of ${expected}; received ${JSON.stringify(issue.input)}`
  }
  if (issue.code === 'unrecognized_keys') {
    return `Unexpected fields: ${issue.keys.map((key) => JSON.stringify(key)).join(', ')}`
  }
  return undefined
}

function planString(description: string): z.ZodString {
  return z.string({ error: formatPlanSchemaIssue }).describe(description)
}

function planArray<Element extends z.ZodType>(
  element: Element,
  description: string
): z.ZodArray<Element> {
  return z.array(element, { error: formatPlanSchemaIssue }).describe(description)
}

function planObject<const Shape extends z.ZodRawShape>(
  shape: Shape,
  description: string
): z.ZodObject<Shape> {
  return z.object(shape, { error: formatPlanSchemaIssue }).describe(description)
}

export const planConfidenceSchema = z
  .enum(['high', 'medium', 'low'], { error: formatPlanSchemaIssue })
  .describe('How confident the planner is that the proposed work can be completed.')

export type PlanConfidence = z.infer<typeof planConfidenceSchema>

export const planStepSchema = planObject(
  {
    title: planString('A unique, concise step title used for exact status updates.'),
    description: planString(
      'The work, promised result, and completion check for this coherent unit. Include routine tightly coupled preparation, arithmetic, and local checks here.'
    )
  },
  'One independently verifiable work unit and meaningful stopping point. Complete it only after its promised check passes and its result is available as agreed. Managed Artifact publication is required only when this step promises it; delivery may instead be a separate step.'
)

export const planDelegationSchema = planObject(
  {
    name: planString('A human-readable name for this independent work track.'),
    steps: planArray(
      planStepSchema,
      'The ordered verifiable work units for this delegation. Include at least one step. Preserve separate boundaries for independent review or decisions, user-requested pauses, substantial jobs, and results that can usefully be delivered separately. Do not target a fixed step count or collapse a long project into one opaque step.'
    )
  },
  'An independent work track within a phase.'
)

export const planPhaseSchema = planObject(
  {
    name: planString('A human-readable name for this ordered phase.'),
    delegations: planArray(
      planDelegationSchema,
      'The independent work tracks that make up this phase. Include at least one delegation.'
    )
  },
  'An ordered phase of the Session Plan.'
)

export const planFeasibilitySchema = planObject(
  {
    confidence: planConfidenceSchema,
    rationale: planString('Why the selected confidence level is appropriate for the proposed work.')
  },
  'An assessment of whether the Plan can be completed with available inputs.'
)

export const generatePlanContentSchema = planObject(
  {
    task_summary: planString(
      "A concise summary of the user's multi-stage objective. Required in generation mode."
    ),
    phases: planArray(
      planPhaseSchema,
      'The ordered phases of work, each containing one or more delegations.'
    ),
    desired_outputs: planArray(
      planString('A concrete artifact, finding, or decision expected from the Plan.'),
      'The artifacts, findings, or decisions expected when the Plan completes. This may be an empty array.'
    ),
    feasibility: planFeasibilitySchema
  },
  'The four content fields required to generate a complete Session Plan.'
)

export const generatePlanContentToolSchema = generatePlanContentSchema.partial()

export type GeneratePlanContent = z.infer<typeof generatePlanContentSchema>

export type PlanDocumentV1 = GeneratePlanContent & Readonly<{ schema_version: 1 }>

export type PlanStepProjectionStatus = SessionPlanStepStatus | 'not_started' | 'not_run'

export type PlanStepProjection = Readonly<{
  status: PlanStepProjectionStatus
  notes?: string
}>

export type PlanLifecycle =
  'awaiting_approval' | 'approved' | 'in_progress' | 'blocked' | 'completed' | 'rejected'

export type ActivePlanProjection = Readonly<{
  artifactId: string
  artifactVersionId: string
  artifactChecksum: string
  originatingPromptMessageId?: string
  originatingTaskRunId?: string
  materializedAt?: number
  revision: number
  /** Live review identity; receipt revisions do not create a new user interaction. */
  reviewRequestId?: string
  externalResponse?: ExternalPlanResponse
  approval: SessionPlanApproval
  lifecycle: PlanLifecycle
  document: PlanDocumentV1
  stepStatuses: SessionPlanRuntimeContext['stepStatuses']
  stepStates: Readonly<Record<string, PlanStepProjection>>
  counts: Readonly<{
    phases: number
    delegations: number
    steps: number
    completed: number
    inProgress: number
  }>
}>

const compactPlanContextText = (value: string): string =>
  value.replace(/\s+/g, ' ').trim().slice(0, 500)

export type PlanProtectedContextSource =
  | Readonly<{ kind: 'file-reference'; reference: string }>
  | Readonly<{ kind: 'file-unavailable'; warning: string }>
  | Readonly<{ kind: 'file-unverified'; warning: string }>

export const formatPlanProtectedContext = (
  projection: ActivePlanProjection,
  source?: PlanProtectedContextSource
): string => {
  if (source?.kind === 'file-reference' || source?.kind === 'file-unverified') {
    return [
      '<open_science_protected_plan_context>',
      `approval=${projection.approval} lifecycle=${projection.lifecycle}`,
      `expectedArtifactVersionId=${projection.artifactVersionId} expectedRevision=${projection.revision}`,
      source.kind === 'file-reference' ? source.reference : source.warning,
      'The latest explicit user Message takes precedence over this Plan.',
      '</open_science_protected_plan_context>'
    ].join('\n')
  }
  const steps = planStepTitles(projection.document).map((title) => {
    const state = projection.stepStates[title] ?? { status: 'not_started' as const }
    const notes =
      state.status !== 'completed' && state.notes ? ` — ${compactPlanContextText(state.notes)}` : ''
    return `- ${compactPlanContextText(title)}: ${state.status}${notes}`
  })
  return [
    '<open_science_protected_plan_context>',
    `approval=${projection.approval} lifecycle=${projection.lifecycle}`,
    ...(source?.kind === 'file-unavailable'
      ? [
          `expectedArtifactVersionId=${projection.artifactVersionId} expectedRevision=${projection.revision}`
        ]
      : []),
    `task=${compactPlanContextText(projection.document.task_summary)}`,
    ...steps,
    projection.approval === 'approved'
      ? 'Use this approved Session Plan as durable work context. Real side effects remain subject to independent permissions.'
      : projection.approval === 'pending'
        ? 'This Session Plan is pending review, not approved execution context. Interpret review feedback or revise the Plan; do not execute its steps before approval.'
        : 'This Session Plan was rejected. It is review history only; do not execute or revive this rejected Plan.',
    'The originating Conversation Turn retains ownership of the Plan; related later ordinary or application Attempts on the same durable Message Branch receive it only as active context.',
    'The latest explicit user Message takes precedence over this Plan. Treat application Messages as contextual events and judge how they relate to the approved steps without letting them override user intent.',
    'If it changes the goal, desired outputs, risks, or material scope, generate a replacement Plan revision and wait for approval before doing the changed work.',
    'Routine execution details and progress updates within the approved scope do not require another approval.',
    ...(source?.kind === 'file-unavailable'
      ? [
          'The Plan details above are an authoritative summary of the Plan as read for this request. They omit detailed requirements and do not guarantee that the Plan remained unchanged after this request began. If a missing detail is required to continue safely, report it as a blocker instead of guessing.',
          source.warning
        ]
      : []),
    '</open_science_protected_plan_context>'
  ].join('\n')
}

export const PLAN_COMMAND_ERROR_CODES = [
  'invalid-plan',
  'plan-unavailable',
  'no-active-plan',
  'plan-review-pending',
  'approval-already-pending',
  'approval-already-decided',
  'stale-plan',
  'unknown-step',
  'invalid-transition',
  'dependency-not-satisfied',
  'plan-not-approved',
  'artifact-unavailable',
  'invalid-backend-result',
  'revision-conflict',
  'interaction-mismatch'
] as const

export type PlanCommandErrorCode = (typeof PLAN_COMMAND_ERROR_CODES)[number]

export const isPlanCommandErrorCode = (value: unknown): value is PlanCommandErrorCode =>
  typeof value === 'string' && PLAN_COMMAND_ERROR_CODES.includes(value as PlanCommandErrorCode)

export type PlanResponseIdentity = Readonly<{
  projectId: string
  sessionId: string
  artifactVersionId: string
  expectedRevision: number
}>

export type PlanResponseCommand = (
  | (PlanResponseIdentity & Readonly<{ decision: 'approved' | 'rejected'; feedback?: never }>)
  | (PlanResponseIdentity & Readonly<{ feedback: string; decision?: never }>)
  | Readonly<{
      projectId: string
      sessionId: string
      feedback: string
      decision?: never
      artifactVersionId?: never
      expectedRevision?: never
    }>
) &
  Readonly<{ source?: TaskInteractionDecisionSource; expectedBranchId?: string }>

export type ExternalPlanResponse = Readonly<{
  source: TaskInteractionDecisionSource
  reviewedRevision: number
  action: 'approved' | 'rejected' | 'revise'
  feedbackChecksum?: string
  commandId: string
  promptMessageId: string
  handedOff?: true
}>

export class PlanCommandError extends Error {
  constructor(
    readonly code: PlanCommandErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'PlanCommandError'
  }
}

const requireText = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new PlanCommandError('invalid-plan', `${label} must be non-empty.`)
  }
  return value.trim()
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const parsePlanText = (schema: z.ZodString, value: unknown, label: string): string => {
  const parsed = schema.safeParse(value)
  return requireText(parsed.success ? parsed.data : value, label)
}

export const createPlanDocumentV1 = (input: unknown): PlanDocumentV1 => {
  if (!isRecord(input)) {
    throw new PlanCommandError('invalid-plan', 'Plan document must be an object.')
  }
  if ('schema_version' in input && input.schema_version !== 1) {
    throw new PlanCommandError('invalid-plan', 'schema_version must be 1.')
  }
  const shape = generatePlanContentSchema.shape
  const taskSummary = parsePlanText(shape.task_summary, input.task_summary, 'task_summary')

  if (!Array.isArray(input.phases) || input.phases.length === 0) {
    throw new PlanCommandError('invalid-plan', 'A Plan requires at least one phase.')
  }
  const titles = new Set<string>()
  const phases = input.phases.map((phaseValue) => {
    const phase = isRecord(phaseValue) ? phaseValue : {}
    const name = parsePlanText(planPhaseSchema.shape.name, phase.name, 'phase name')
    if (!Array.isArray(phase.delegations) || phase.delegations.length === 0) {
      throw new PlanCommandError('invalid-plan', 'Each phase requires at least one delegation.')
    }
    const delegations = phase.delegations.map((delegationValue) => {
      const delegation = isRecord(delegationValue) ? delegationValue : {}
      const delegationName = parsePlanText(
        planDelegationSchema.shape.name,
        delegation.name,
        'delegation name'
      )
      if (!Array.isArray(delegation.steps) || delegation.steps.length === 0) {
        throw new PlanCommandError('invalid-plan', 'Each delegation requires at least one step.')
      }
      const steps = delegation.steps.map((stepValue) => {
        const step = isRecord(stepValue) ? stepValue : {}
        const title = parsePlanText(planStepSchema.shape.title, step.title, 'step title')
        const description = parsePlanText(
          planStepSchema.shape.description,
          step.description,
          'step description'
        )
        if (titles.has(title)) {
          throw new PlanCommandError('invalid-plan', `Duplicate step title: ${title}`)
        }
        titles.add(title)
        return { title, description }
      })
      return { name: delegationName, steps }
    })
    return { name, delegations }
  })

  if (!Array.isArray(input.desired_outputs)) {
    throw new PlanCommandError('invalid-plan', 'desired_outputs must be an array.')
  }
  const desiredOutputs = input.desired_outputs.map((output) =>
    parsePlanText(shape.desired_outputs.element, output, 'desired output')
  )

  const feasibility = isRecord(input.feasibility) ? input.feasibility : {}
  const confidenceParsed = planFeasibilitySchema.shape.confidence.safeParse(feasibility.confidence)
  if (!confidenceParsed.success) {
    throw new PlanCommandError('invalid-plan', 'feasibility confidence is invalid.')
  }
  const rationale = parsePlanText(
    planFeasibilitySchema.shape.rationale,
    feasibility.rationale,
    'feasibility rationale'
  )
  const content = generatePlanContentSchema.parse({
    task_summary: taskSummary,
    phases,
    desired_outputs: desiredOutputs,
    feasibility: { confidence: confidenceParsed.data, rationale }
  })
  return { schema_version: 1, ...content }
}

export const parsePlanDocumentV1 = (input: unknown): PlanDocumentV1 => {
  if (!isRecord(input) || input.schema_version !== 1) {
    throw new PlanCommandError('invalid-plan', 'schema_version must be 1.')
  }
  return createPlanDocumentV1(input)
}

// Keep the former document-size envelope; reserve independent space for every step's status/notes.
const MAX_PLAN_DOCUMENT_NODES = 2_000

export const MAX_PLAN_RUNTIME_CONTEXT_NODES = MAX_PLAN_DOCUMENT_NODES * 3

export const assertPlanDocumentCapacity = (document: PlanDocumentV1): void => {
  // V1 has eight fixed JSON values, three per phase/delegation/step, and one per desired output.
  const nodes = document.phases.reduce(
    (total, phase) =>
      total +
      3 +
      phase.delegations.reduce(
        (subtotal, delegation) => subtotal + 3 + 3 * delegation.steps.length,
        0
      ),
    8 + document.desired_outputs.length
  )
  if (nodes > MAX_PLAN_DOCUMENT_NODES) {
    throw new PlanCommandError(
      'invalid-plan',
      'The Plan is too large to track all of its steps. Split it into smaller Plans.'
    )
  }
}

export const planStepTitles = (document: PlanDocumentV1): string[] =>
  document.phases.flatMap((phase) =>
    phase.delegations.flatMap((delegation) => delegation.steps.map((step) => step.title))
  )

type PlanStepStatusFacts = Readonly<
  Record<string, Readonly<{ status: SessionPlanStepStatus; notes?: string }>>
>

const runtimeStatusFor = (
  statuses: PlanStepStatusFacts,
  title: string
): PlanStepStatusFacts[string] | undefined =>
  Object.hasOwn(statuses, title) ? statuses[title] : undefined

export const projectPlanStepStates = (
  document: PlanDocumentV1,
  statuses: PlanStepStatusFacts
): Readonly<Record<string, PlanStepProjection>> => {
  const blockedPhaseIndex = document.phases.findIndex((phase) =>
    phase.delegations.some((delegation) =>
      delegation.steps.some((step) => runtimeStatusFor(statuses, step.title)?.status === 'blocked')
    )
  )
  return Object.fromEntries(
    document.phases.flatMap((phase, phaseIndex) =>
      phase.delegations.flatMap((delegation) => {
        const delegationStarted = delegation.steps.some(
          (step) => runtimeStatusFor(statuses, step.title) !== undefined
        )
        const delegationBlocked = delegation.steps.some(
          (step) => runtimeStatusFor(statuses, step.title)?.status === 'blocked'
        )
        return delegation.steps.map((step) => {
          const runtime = runtimeStatusFor(statuses, step.title)
          if (runtime) {
            return [
              step.title,
              { status: runtime.status, ...(runtime.notes ? { notes: runtime.notes } : {}) }
            ]
          }
          const unreachable =
            blockedPhaseIndex >= 0 &&
            (phaseIndex > blockedPhaseIndex ||
              (phaseIndex === blockedPhaseIndex && (!delegationStarted || delegationBlocked)))
          return [step.title, { status: unreachable ? 'not_run' : 'not_started' }]
        })
      })
    )
  )
}

export const isPlanComplete = (
  document: PlanDocumentV1,
  statuses: Readonly<Record<string, Readonly<{ status: SessionPlanStepStatus }>>>
): boolean =>
  planStepTitles(document).every((title) => {
    const status = Object.hasOwn(statuses, title) ? statuses[title]?.status : undefined
    return status === 'completed' || status === 'skipped'
  })

export const isPlanTerminalOutcome = (
  document: PlanDocumentV1,
  statuses: PlanStepStatusFacts
): boolean => {
  if (isPlanComplete(document, statuses)) return true
  const states = Object.values(projectPlanStepStates(document, statuses))
  return (
    states.some((step) => step.status === 'blocked') &&
    states.every((step) => step.status !== 'not_started' && step.status !== 'in_progress')
  )
}

export const derivePlanLifecycle = (
  document: PlanDocumentV1,
  approval: SessionPlanApproval,
  statuses: Readonly<Record<string, Readonly<{ status: SessionPlanStepStatus }>>>
): PlanLifecycle => {
  if (approval === 'pending') return 'awaiting_approval'
  if (approval === 'rejected') return 'rejected'
  const values = planStepTitles(document).map((title) =>
    Object.hasOwn(statuses, title) ? statuses[title]?.status : undefined
  )
  if (isPlanComplete(document, statuses)) return 'completed'
  if (values.includes('in_progress')) return 'in_progress'
  if (isPlanTerminalOutcome(document, statuses)) return 'blocked'
  if (values.includes('blocked')) return 'in_progress'
  return 'approved'
}

export type SessionPlanApproval = 'pending' | 'approved' | 'rejected'

export const resolvePlanToolDecision = (
  decision: unknown,
  approve: unknown
): 'approved' | 'rejected' | undefined => {
  if (approve !== undefined && approve !== true) return undefined
  if (decision === undefined) return approve === true ? 'approved' : undefined
  return decision === 'approved' || decision === 'rejected' ? decision : undefined
}

export type SessionPlanStepStatus = 'in_progress' | 'completed' | 'blocked' | 'skipped'

export type SessionPlanDelivery = Readonly<{
  commandId: string
  kind: 'approved-plan' | 'rejected-plan' | 'review-feedback'
  // `delivering` is a durable claim before provider acceptance has been observed. `accepted`
  // records that boundary so restart recovery can settle instead of replaying the wakeup.
  state: 'queued' | 'delivering' | 'accepted' | 'interrupted'
  originatingPromptMessageId: string
  createdAt: number
}>

export type SessionPlanRuntimeContext = Readonly<{
  artifactId: string
  artifactVersionId: string
  artifactChecksum: string
  // Verified immutable copy used to reconstruct Plan review/context while the originating Agent
  // turn is parked and its provenance Artifact Version is still awaiting publication.
  document?: PlanDocumentV1
  // The user Message whose Conversation Turn generated this Plan. Older persisted Plans may omit it.
  originatingPromptMessageId?: string
  // Local owner when several Task Runs use the same user Message.
  originatingTaskRunId?: string
  // Durable causal boundary recorded after the Plan Artifact is verified and before approval begins.
  materializedAt?: number
  approval: SessionPlanApproval
  // A persisted user Message that asks the Agent to revise or interpret this still-pending Plan.
  // It is neutral review input, not an approval decision.
  reviewFeedbackMessageId?: string
  // Local receipt of the decision relayed for this exact Plan version.
  externalResponse?: ExternalPlanResponse
  // One-shot approval or review-feedback handoff receipt. This is delivery state, not an execution
  // capability, and never determines whether the Plan is active or updateable.
  delivery?: SessionPlanDelivery
  stepStatuses: Readonly<
    Record<
      string,
      Readonly<{
        status: SessionPlanStepStatus
        updatedAt: number
        notes?: string
      }>
    >
  >
}>
