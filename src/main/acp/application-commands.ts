import type {
  AcpCancelPromptRequest,
  AcpCompactSessionRequest,
  AcpConnectRequest,
  AcpCreateSessionRequest,
  AcpCreateSessionResponse,
  AcpContinueInterruptedTurnRequest,
  AcpContinueNotebookExecutionRequest,
  AcpDeleteSessionRequest,
  AcpPermissionResponse,
  ElicitationResponse,
  AcpPromptRequest,
  AcpResetSessionContextRequest,
  AcpSteerFollowUpRequest,
  AcpSteerFollowUpResult,
  AcpResumeSessionRequest,
  AcpSaveAsSkillRequest,
  AcpRevokePermissionGrantRequest,
  AcpSetPermissionProfileRequest,
  AcpStateCommandResponse,
  AcpStateSnapshot,
  AcpStateUpdate
} from '../../shared/acp'
import { toAcpStateCommandResponse } from '../../shared/acp'
import {
  defineApplicationCommandContract,
  validationCodec
} from '../../shared/application-command-contract'
import {
  defineApplicationCommand,
  defineApplicationCommandGroup,
  type ApplicationCommandInstallation,
  type ApplicationCommandRegistrar
} from '../application-command-router'
import {
  canAccessSessionPlan,
  canRelayTaskInteraction,
  canSatisfyHumanApproval,
  requireDesktopCaller,
  requireLocalHumanCaller,
  type CallerContext
} from '../caller-context'
import { isAppOwnedNotebookFolderApproval } from '../../shared/acp-permission-contract'
import { withNotebookUserOperation } from '../notebook/execution-intent'
import { z } from 'zod'
import type { AcpHandlerWorkflows } from './handler-workflows'
import {
  resolveElicitationResponseSessionId,
  resolvePermissionResponseSessionId
} from './response-session-admission'
import { bindResumeRequestToProject } from './session-project-binding'
import type { AcpRuntimeCoordinator } from './runtime-coordinator'
import { PlanCommandError, type ActivePlanProjection } from '../../shared/session-plan/contract'
import { preserveSessionSizeLimitCode } from '../session-persistence/application-command-errors'
import { withAgentAuthenticationRecovery } from './prompt-error'
import { withDesktopComposerCaller } from './prompt-preparation-owner'

const acpStateCommandResponseCodec = validationCodec(
  z.custom<AcpStateCommandResponse>(
    (value) =>
      typeof value === 'object' &&
      value !== null &&
      Number.isSafeInteger((value as Partial<AcpStateCommandResponse>).revision) &&
      (value as Partial<AcpStateCommandResponse>).revision! >= 0 &&
      typeof (value as Partial<AcpStateCommandResponse>).result === 'object' &&
      (value as Partial<AcpStateCommandResponse>).result !== null
  )
)

const planResponseResultCodec = validationCodec(
  z.custom<Awaited<ReturnType<AcpRuntimeCoordinator['respondSessionPlan']>>>((value) => {
    if (typeof value !== 'object' || value === null) return false
    const result = value as Record<string, unknown>
    if ('kind' in result) {
      return (
        result.kind === 'feedback' &&
        typeof result.routeToInteractionId === 'string' &&
        typeof result.artifactVersionId === 'string' &&
        typeof result.text === 'string' &&
        typeof result.message === 'object' &&
        result.message !== null &&
        Number.isSafeInteger(result.planRevision) &&
        Number(result.planRevision) >= 0
      )
    }
    return (
      typeof result.projection === 'object' &&
      result.projection !== null &&
      typeof result.changed === 'boolean'
    )
  })
)

const acpResponseCommandContracts = Object.freeze({
  permission: defineApplicationCommandContract(
    validationCodec(
      z.tuple([
        z
          .object({
            requestId: z.string().min(1),
            optionId: z.string().min(1).optional(),
            cancelled: z.boolean().optional(),
            restored: z
              .object({ sessionId: z.string().min(1), projectId: z.string().min(1) })
              .strict()
              .optional()
          })
          .strict()
      ])
    ),
    acpStateCommandResponseCodec
  ),
  elicitation: defineApplicationCommandContract(
    validationCodec(
      z.tuple([
        z
          .object({
            requestId: z.string().min(1),
            action: z.enum(['accept', 'decline', 'cancel']),
            retryContinuation: z.boolean().optional(),
            prepareContinuation: z.boolean().optional(),
            continuationFailure: z.string().min(1).max(4_000).optional()
          })
          .passthrough()
      ])
    ),
    acpStateCommandResponseCodec
  ),
  discardUnavailablePlan: defineApplicationCommandContract(
    validationCodec(
      z.tuple([
        z
          .object({
            projectId: z.string().min(1),
            sessionId: z.string().min(1),
            artifactVersionId: z.string().min(1),
            expectedRevision: z.number().int().nonnegative()
          })
          .strict()
      ])
    ),
    validationCodec(z.object({ revision: z.number().int().nonnegative() }).strict())
  ),
  plan: defineApplicationCommandContract(
    validationCodec(
      z.tuple([
        z.union([
          z
            .object({
              projectId: z.string().min(1),
              sessionId: z.string().min(1),
              artifactVersionId: z.string().min(1),
              expectedRevision: z.number().int().nonnegative(),
              decision: z.enum(['approved', 'rejected']),
              source: z.literal('user_relay').optional(),
              expectedBranchId: z.string().min(1).optional()
            })
            .strict(),
          z
            .object({
              projectId: z.string().min(1),
              sessionId: z.string().min(1),
              feedback: z.string().min(1)
            })
            .strict(),
          z
            .object({
              projectId: z.string().min(1),
              sessionId: z.string().min(1),
              artifactVersionId: z.string().min(1),
              expectedRevision: z.number().int().nonnegative(),
              source: z.literal('user_relay'),
              expectedBranchId: z.string().min(1),
              feedback: z.string().min(1)
            })
            .strict()
        ])
      ])
    ),
    planResponseResultCodec
  )
})

const acpCommands = Object.freeze({
  setForegroundSessions: defineApplicationCommand<
    'acp:set-foreground-sessions',
    readonly [sessionIds: string[]],
    void
  >(
    'acp:set-foreground-sessions',
    defineApplicationCommandContract(
      validationCodec(z.tuple([z.array(z.string().min(1).max(512)).max(2)])),
      validationCodec(z.void())
    )
  ),
  getState: defineApplicationCommand<'acp:get-state', readonly [], AcpStateSnapshot>(
    'acp:get-state'
  ),
  connect: defineApplicationCommand<
    'acp:connect',
    readonly [request: AcpConnectRequest],
    AcpStateCommandResponse
  >('acp:connect'),
  disconnect: defineApplicationCommand<'acp:disconnect', readonly [], AcpStateCommandResponse>(
    'acp:disconnect'
  ),
  createSession: defineApplicationCommand<
    'acp:create-session',
    readonly [request: AcpCreateSessionRequest],
    AcpCreateSessionResponse
  >('acp:create-session'),
  resumeSession: defineApplicationCommand<
    'acp:resume-session',
    readonly [request: AcpResumeSessionRequest],
    AcpCreateSessionResponse
  >('acp:resume-session'),
  continueInterruptedTurn: defineApplicationCommand<
    'acp:continue-interrupted-turn',
    readonly [request: AcpContinueInterruptedTurnRequest],
    AcpStateCommandResponse
  >('acp:continue-interrupted-turn'),
  resetSessionContext: defineApplicationCommand<
    'acp:reset-session-context',
    readonly [request: AcpResetSessionContextRequest],
    AcpCreateSessionResponse
  >('acp:reset-session-context'),
  compactSession: defineApplicationCommand<
    'acp:compact-session',
    readonly [request: AcpCompactSessionRequest],
    AcpStateCommandResponse
  >('acp:compact-session'),
  sendPrompt: defineApplicationCommand<
    'acp:send-prompt',
    readonly [request: AcpPromptRequest],
    AcpStateCommandResponse
  >('acp:send-prompt'),
  continueNotebookExecution: defineApplicationCommand<
    'acp:continue-notebook-execution',
    readonly [request: AcpContinueNotebookExecutionRequest],
    AcpStateCommandResponse
  >('acp:continue-notebook-execution'),
  steerFollowUp: defineApplicationCommand<
    'acp:steer-follow-up',
    readonly [request: AcpSteerFollowUpRequest],
    AcpSteerFollowUpResult
  >('acp:steer-follow-up'),
  saveAsSkill: defineApplicationCommand<
    'acp:save-as-skill',
    readonly [request: AcpSaveAsSkillRequest],
    AcpStateCommandResponse
  >('acp:save-as-skill'),
  cancel: defineApplicationCommand<
    'acp:cancel',
    readonly [request: AcpCancelPromptRequest],
    AcpStateCommandResponse
  >('acp:cancel'),
  deleteSession: defineApplicationCommand<
    'acp:delete-session',
    readonly [request: AcpDeleteSessionRequest],
    AcpStateCommandResponse
  >('acp:delete-session'),
  respondPermission: defineApplicationCommand<
    'acp:respond-permission',
    readonly [response: AcpPermissionResponse],
    AcpStateCommandResponse
  >('acp:respond-permission', acpResponseCommandContracts.permission),
  respondElicitation: defineApplicationCommand<
    'acp:respond-elicitation',
    readonly [response: ElicitationResponse],
    AcpStateCommandResponse
  >('acp:respond-elicitation', acpResponseCommandContracts.elicitation),
  setPermissionProfile: defineApplicationCommand<
    'acp:set-permission-profile',
    readonly [request: AcpSetPermissionProfileRequest],
    AcpStateCommandResponse
  >('acp:set-permission-profile'),
  revokePermissionGrant: defineApplicationCommand<
    'acp:revoke-permission-grant',
    readonly [request: AcpRevokePermissionGrantRequest],
    AcpStateCommandResponse
  >('acp:revoke-permission-grant'),
  getPlanProjection: defineApplicationCommand<
    'acp:get-plan-projection',
    readonly [projectId: string, sessionId: string],
    ActivePlanProjection | null
  >('acp:get-plan-projection'),
  discardUnavailablePlan: defineApplicationCommand<
    'acp:discard-unavailable-plan',
    readonly [request: Parameters<AcpRuntimeCoordinator['discardUnavailableSessionPlan']>[0]],
    { revision: number }
  >('acp:discard-unavailable-plan', acpResponseCommandContracts.discardUnavailablePlan),
  respondPlan: defineApplicationCommand<
    'acp:respond-plan',
    readonly [request: Parameters<AcpRuntimeCoordinator['respondSessionPlan']>[0]],
    Awaited<ReturnType<AcpRuntimeCoordinator['respondSessionPlan']>>
  >('acp:respond-plan', acpResponseCommandContracts.plan)
})

const acpApplicationCommands = defineApplicationCommandGroup('acp', [
  acpCommands.getState,
  acpCommands.setForegroundSessions,
  acpCommands.connect,
  acpCommands.disconnect,
  acpCommands.createSession,
  acpCommands.resumeSession,
  acpCommands.continueInterruptedTurn,
  acpCommands.resetSessionContext,
  acpCommands.compactSession,
  acpCommands.sendPrompt,
  acpCommands.continueNotebookExecution,
  acpCommands.steerFollowUp,
  acpCommands.saveAsSkill,
  acpCommands.cancel,
  acpCommands.deleteSession,
  acpCommands.respondPermission,
  acpCommands.respondElicitation,
  acpCommands.setPermissionProfile,
  acpCommands.revokePermissionGrant,
  acpCommands.getPlanProjection,
  acpCommands.respondPlan,
  acpCommands.discardUnavailablePlan
] as const)

type AcpApplicationCommandRuntime = Pick<
  AcpRuntimeCoordinator,
  | 'setForegroundSessions'
  | 'getSnapshot'
  | 'getState'
  | 'connect'
  | 'disconnect'
  | 'compactSession'
  | 'cancelPrompt'
  | 'steerFollowUp'
  | 'deleteSession'
  | 'respondToPermission'
  | 'respondToElicitation'
  | 'setPermissionProfile'
  | 'revokePermissionGrant'
  | 'getSessionPlanProjection'
  | 'respondSessionPlan'
  | 'discardUnavailableSessionPlan'
>

type AcpApplicationCommandDependencies = Readonly<{
  runtime: AcpApplicationCommandRuntime
  workflows: AcpHandlerWorkflows
  archiveAvailability?: Readonly<{
    withSessionAvailable<Result>(
      projectId: string,
      sessionId: string,
      operation: () => Promise<Result>
    ): Promise<Result>
    withSessionAvailableById<Result>(
      sessionId: string,
      operation: (projectId: string) => Promise<Result>
    ): Promise<Result>
  }>
  respondDelegatedQuestion?: (
    input: NonNullable<ElicitationResponse['delegatedQuestion']> & Readonly<{ requestId: string }>
  ) => Promise<void>
}>

const withResponseAdmission = <Result>(
  archiveAvailability: AcpApplicationCommandDependencies['archiveAvailability'],
  sessionId: string | undefined,
  operation: () => Promise<Result>
): Promise<Result> =>
  archiveAvailability && sessionId
    ? archiveAvailability.withSessionAvailableById(sessionId, operation)
    : operation()

const filterRemoteFolderPermissions = <
  T extends {
    pendingPermissions: readonly import('../../shared/acp-permission-contract').AcpPermissionRequest[]
  }
>(
  state: T,
  callerContext: CallerContext
): T => {
  if (
    callerContext.location !== 'remote' ||
    !state.pendingPermissions.some(isAppOwnedNotebookFolderApproval)
  ) {
    return state
  }
  return {
    ...state,
    pendingPermissions: state.pendingPermissions.filter(
      (item) => !isAppOwnedNotebookFolderApproval(item)
    )
  }
}

const stateCommand = (
  operation: Promise<AcpStateUpdate>,
  callerContext: CallerContext
): Promise<AcpStateCommandResponse> =>
  preserveSessionSizeLimitCode(async () => {
    const response = toAcpStateCommandResponse(await operation)
    return {
      ...response,
      result: filterRemoteFolderPermissions(response.result, callerContext)
    }
  })

const registerAcpCommands = (
  registrar: ApplicationCommandRegistrar,
  dependencies: AcpApplicationCommandDependencies
): ApplicationCommandInstallation => {
  const scope = registrar.createScope()
  try {
    scope.registerGroup(acpApplicationCommands, {
      'acp:set-foreground-sessions': ({ callerContext, callerLease, args }) => {
        requireDesktopCaller(callerContext)
        dependencies.runtime.setForegroundSessions(callerLease.signal, args[0])
      },
      'acp:get-state': (invocation) =>
        filterRemoteFolderPermissions(dependencies.runtime.getSnapshot(), invocation.callerContext),
      'acp:connect': (invocation) =>
        stateCommand(dependencies.runtime.connect(invocation.args[0]), invocation.callerContext),
      'acp:disconnect': (invocation) =>
        stateCommand(dependencies.runtime.disconnect(), invocation.callerContext),
      'acp:create-session': (invocation) =>
        preserveSessionSizeLimitCode(() =>
          withAgentAuthenticationRecovery(() =>
            dependencies.workflows.createSession(invocation.args[0])
          )
        ),
      'acp:resume-session': (invocation) =>
        preserveSessionSizeLimitCode(() =>
          withAgentAuthenticationRecovery(() =>
            dependencies.workflows.resumeSession(invocation.args[0])
          )
        ),
      'acp:continue-interrupted-turn': (invocation) => {
        if (invocation.args[0].preparationRetryToken !== undefined)
          requireDesktopCaller(invocation.callerContext)
        if (!canSatisfyHumanApproval(invocation.callerContext)) {
          throw new Error('Only a current human caller can continue an interrupted turn.')
        }
        return stateCommand(
          dependencies.workflows.continueInterruptedTurn(
            withNotebookUserOperation(invocation.args[0], {
              assertCurrent: () => {
                if (
                  !canSatisfyHumanApproval(invocation.callerContext) ||
                  invocation.callerLease.signal.aborted ||
                  !invocation.callerLease.isCurrent()
                )
                  throw new Error('Notebook user operation expired.')
              }
            })
          ),
          invocation.callerContext
        )
      },
      'acp:reset-session-context': (invocation) =>
        preserveSessionSizeLimitCode(() =>
          withAgentAuthenticationRecovery(() =>
            dependencies.archiveAvailability
              ? dependencies.archiveAvailability.withSessionAvailableById(
                  invocation.args[0].sessionId,
                  (projectId) =>
                    dependencies.workflows.resetSessionContext(
                      bindResumeRequestToProject(invocation.args[0], projectId)
                    )
                )
              : dependencies.workflows.resetSessionContext(invocation.args[0])
          )
        ),
      'acp:compact-session': (invocation) =>
        stateCommand(
          dependencies.archiveAvailability
            ? dependencies.archiveAvailability.withSessionAvailableById(
                invocation.args[0].sessionId,
                () => dependencies.runtime.compactSession(invocation.args[0])
              )
            : dependencies.runtime.compactSession(invocation.args[0]),
          invocation.callerContext
        ),
      'acp:send-prompt': (invocation) => {
        const request: AcpPromptRequest = {
          ...invocation.args[0],
          turnIntent: invocation.args[0].turnIntent === 'plan-first' ? 'plan-first' : undefined,
          permissionPrompts: undefined,
          continuation: undefined,
          suppressUserMessage: undefined
        }
        return stateCommand(
          dependencies.workflows.sendPrompt(
            canSatisfyHumanApproval(invocation.callerContext)
              ? withNotebookUserOperation(
                  invocation.callerContext.surface === 'electron' &&
                    request.recoverPreparation === true
                    ? withDesktopComposerCaller(request)
                    : request,
                  {
                    assertCurrent: () => {
                      if (
                        !canSatisfyHumanApproval(invocation.callerContext) ||
                        invocation.callerLease.signal.aborted ||
                        !invocation.callerLease.isCurrent()
                      )
                        throw new Error('Notebook user operation expired.')
                    }
                  }
                )
              : request
          ),
          invocation.callerContext
        )
      },
      'acp:continue-notebook-execution': () => {
        throw new Error(
          'Submit a new message in the affected conversation to retry Notebook execution.'
        )
      },
      'acp:steer-follow-up': (invocation) =>
        preserveSessionSizeLimitCode(() => dependencies.runtime.steerFollowUp(invocation.args[0])),
      'acp:save-as-skill': (invocation) => {
        if (!canSatisfyHumanApproval(invocation.callerContext)) {
          throw new Error('Only a current human caller can save a Session as a Skill.')
        }
        return stateCommand(
          dependencies.workflows.saveAsSkill(invocation.args[0]),
          invocation.callerContext
        )
      },
      'acp:cancel': (invocation) =>
        stateCommand(
          dependencies.runtime.cancelPrompt({
            ...invocation.args[0],
            userInitiated: canSatisfyHumanApproval(invocation.callerContext)
          }),
          invocation.callerContext
        ),
      'acp:delete-session': (invocation) =>
        stateCommand(
          dependencies.runtime.deleteSession(invocation.args[0]),
          invocation.callerContext
        ),
      'acp:respond-permission': (invocation) => {
        if (!canSatisfyHumanApproval(invocation.callerContext)) {
          throw new Error('Only a current human caller can respond to permission requests.')
        }
        const response = invocation.args[0]
        const snapshot = dependencies.runtime.getSnapshot()
        const pending = snapshot.pendingPermissions.find(
          (item) => item.requestId === response.requestId
        )
        if (pending && isAppOwnedNotebookFolderApproval(pending)) {
          requireLocalHumanCaller(invocation.callerContext)
        }
        const sessionId = dependencies.archiveAvailability
          ? resolvePermissionResponseSessionId(snapshot, response)
          : undefined
        return stateCommand(
          withResponseAdmission(dependencies.archiveAvailability, sessionId, () =>
            dependencies.runtime.respondToPermission(response)
          ),
          invocation.callerContext
        )
      },
      'acp:respond-elicitation': (invocation) => {
        if (!canSatisfyHumanApproval(invocation.callerContext)) {
          throw new Error('Only a current human caller can respond to structured questions.')
        }
        const response = invocation.args[0]
        const sessionId = dependencies.archiveAvailability
          ? resolveElicitationResponseSessionId(dependencies.runtime.getSnapshot(), response)
          : undefined
        return stateCommand(
          withResponseAdmission(dependencies.archiveAvailability, sessionId, () => {
            if (response.delegatedQuestion) {
              if (!dependencies.respondDelegatedQuestion) {
                throw new Error('Delegated question response owner is unavailable.')
              }
              return dependencies
                .respondDelegatedQuestion({
                  ...response.delegatedQuestion,
                  requestId: response.requestId
                })
                .then(() => dependencies.runtime.getState())
            }
            return dependencies.runtime.respondToElicitation(response)
          }),
          invocation.callerContext
        )
      },
      'acp:set-permission-profile': (invocation) =>
        stateCommand(
          withResponseAdmission(
            dependencies.archiveAvailability,
            invocation.args[0].sessionId,
            () => dependencies.runtime.setPermissionProfile(invocation.args[0])
          ),
          invocation.callerContext
        ),
      'acp:revoke-permission-grant': (invocation) =>
        stateCommand(
          withResponseAdmission(
            dependencies.archiveAvailability,
            invocation.args[0].sessionId,
            () => dependencies.runtime.revokePermissionGrant(invocation.args[0])
          ),
          invocation.callerContext
        ),
      'acp:get-plan-projection': (invocation) => {
        if (!canAccessSessionPlan(invocation.callerContext)) {
          throw new Error(
            'Only a current human or Task automation caller can access a Session Plan.'
          )
        }
        return dependencies.runtime.getSessionPlanProjection(invocation.args[0], invocation.args[1])
      },
      'acp:discard-unavailable-plan': (invocation) => {
        if (!canSatisfyHumanApproval(invocation.callerContext)) {
          throw new Error('Only a current human caller can discard an unavailable Session Plan.')
        }
        return preserveSessionSizeLimitCode(() =>
          dependencies.archiveAvailability
            ? dependencies.archiveAvailability.withSessionAvailable(
                invocation.args[0].projectId,
                invocation.args[0].sessionId,
                () => dependencies.runtime.discardUnavailableSessionPlan(invocation.args[0])
              )
            : dependencies.runtime.discardUnavailableSessionPlan(invocation.args[0])
        )
      },
      'acp:respond-plan': (invocation) => {
        const [input] = invocation.args
        const context = invocation.callerContext
        const external =
          input.source === 'user_relay' &&
          Boolean(input.expectedBranchId) &&
          canRelayTaskInteraction(context)
        if (!external && !(input.source === undefined && canSatisfyHumanApproval(context))) {
          throw new PlanCommandError(
            'interaction-mismatch',
            'Plan responses require a current human caller or an authenticated local Task relaying a user decision.'
          )
        }
        const respond = (): ReturnType<AcpRuntimeCoordinator['respondSessionPlan']> =>
          external
            ? dependencies.runtime.respondSessionPlan(
                input,
                () => canRelayTaskInteraction(context) && invocation.callerLease.isCurrent()
              )
            : dependencies.runtime.respondSessionPlan(input)
        return preserveSessionSizeLimitCode(() =>
          dependencies.archiveAvailability
            ? dependencies.archiveAvailability.withSessionAvailable(
                input.projectId,
                input.sessionId,
                respond
              )
            : respond()
        )
      }
    })
    return scope.complete()
  } catch (error) {
    scope.rollback()
    throw error
  }
}

export { acpApplicationCommands, acpCommands, registerAcpCommands }
export type { AcpApplicationCommandDependencies, AcpApplicationCommandRuntime }
