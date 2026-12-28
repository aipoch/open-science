import type { SecretCommand, SecretSnapshot } from '../../shared/session-secrets'
import type { SettingsFileCommands } from './file-commands'
import type { CredentialRequestBroker } from '../connectors/credential-request-broker'
import type {
  ConversationSkillImportApprovalResponse,
  RespondConnectorCredentialRequest,
  RespondApprovalRequest
} from '../../shared/settings'
import {
  defineApplicationCommand,
  defineApplicationCommandGroup,
  type ApplicationCommandInstallation,
  type ApplicationCommandRegistrar
} from '../application-command-router'
import {
  canSatisfyHumanApproval,
  requireLocalCaller,
  requireLocalHumanCaller
} from '../caller-context'
import type { ApprovalBroker } from '../connectors/approval-broker'
import type { SkillImportApprovalBroker } from '../skills/conversation-import'
import { readConversationSkillImportEnabled } from './transport-validation'
import type { SettingsSnapshotCommitOwner } from './settings-snapshot-commit-owner'
import type { ConnectorSettingsWorkflows } from './workflows/connectors'
import type { SkillSettingsWorkflows } from './workflows/skills'

type SkillIntegrationWorkflows = Pick<
  SkillSettingsWorkflows,
  | 'setConversationSkillImportEnabled'
  | 'setSkillEnabled'
  | 'setSkillsEnabled'
  | 'createSkill'
  | 'updateSkill'
  | 'deleteSkill'
  | 'importSkill'
  | 'importSkillZip'
  | 'installSkillMarketplace'
  | 'executeTeamSkill'
  | 'startSkillMarketplaceBatch'
  | 'importSkillZipBatch'
  | 'importAgentHomeSkills'
>

type ConnectorIntegrationWorkflows = Pick<
  ConnectorSettingsWorkflows,
  | 'listDeviceCredentials'
  | 'createDeviceCredential'
  | 'updateDeviceCredential'
  | 'removeDeviceCredential'
  | 'authenticateDeviceCredential'
  | 'cancelDeviceCredentialAuthentication'
  | 'disconnectDeviceCredential'
  | 'setConnectorEnabled'
  | 'setConnectorAutoAllow'
  | 'setToolPermission'
  | 'setNcbiCredentials'
  | 'setOpenAlexCredential'
  | 'validateOpenAlexCredential'
  | 'addCustomServer'
  | 'setCustomServerEnabled'
  | 'removeCustomServer'
  | 'updateCustomServer'
  | 'authenticateCustomServer'
  | 'cancelCustomServerAuthentication'
  | 'disconnectCustomServer'
  | 'retryConnectorProjection'
  | 'retryCustomServer'
  | 'testCustomServer'
>

type OwnerArgs<Owner, Method extends keyof Owner> = Owner[Method] extends (
  ...args: infer Args
) => unknown
  ? Readonly<Args>
  : never

type OwnerResult<Owner, Method extends keyof Owner> = Owner[Method] extends (
  ...args: never[]
) => infer Result
  ? Awaited<Result>
  : never

const settingsIntegrationApplicationCommands = Object.freeze({
  exportSkill: defineApplicationCommand<
    'settings:export-skill',
    Parameters<SettingsFileCommands['exportSkill']>[0]['args'],
    Awaited<ReturnType<SettingsFileCommands['exportSkill']>>
  >('settings:export-skill'),
  selectTemplate: defineApplicationCommand<
    'settings:select-custom-server-template',
    Parameters<SettingsFileCommands['selectTemplate']>[0]['args'],
    Awaited<ReturnType<SettingsFileCommands['selectTemplate']>>
  >('settings:select-custom-server-template'),
  exportTemplate: defineApplicationCommand<
    'settings:export-custom-server-template',
    Parameters<SettingsFileCommands['exportTemplate']>[0]['args'],
    Awaited<ReturnType<SettingsFileCommands['exportTemplate']>>
  >('settings:export-custom-server-template'),

  importAgentHomeSkills: defineApplicationCommand<
    'settings:import-agent-home-skills',
    OwnerArgs<SkillIntegrationWorkflows, 'importAgentHomeSkills'>,
    OwnerResult<SkillIntegrationWorkflows, 'importAgentHomeSkills'>
  >('settings:import-agent-home-skills'),
  sessionSecrets: defineApplicationCommand<
    'settings:session-secrets',
    readonly [SecretCommand],
    SecretSnapshot
  >('settings:session-secrets'),
  respondConnectorCredential: defineApplicationCommand<
    'connectors:credential-respond',
    readonly [RespondConnectorCredentialRequest],
    void
  >('connectors:credential-respond'),
  replayPendingConnectorCredentials: defineApplicationCommand<
    'connectors:credential-replay-pending',
    readonly [],
    void
  >('connectors:credential-replay-pending'),
  testCustomServer: defineApplicationCommand<
    'settings:test-custom-server',
    OwnerArgs<ConnectorIntegrationWorkflows, 'testCustomServer'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'testCustomServer'>
  >('settings:test-custom-server'),
  listDeviceCredentials: defineApplicationCommand<
    'settings:list-device-credentials',
    OwnerArgs<ConnectorIntegrationWorkflows, 'listDeviceCredentials'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'listDeviceCredentials'>
  >('settings:list-device-credentials'),
  createDeviceCredential: defineApplicationCommand<
    'settings:create-device-credential',
    OwnerArgs<ConnectorIntegrationWorkflows, 'createDeviceCredential'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'createDeviceCredential'>
  >('settings:create-device-credential'),
  updateDeviceCredential: defineApplicationCommand<
    'settings:update-device-credential',
    OwnerArgs<ConnectorIntegrationWorkflows, 'updateDeviceCredential'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'updateDeviceCredential'>
  >('settings:update-device-credential'),
  removeDeviceCredential: defineApplicationCommand<
    'settings:remove-device-credential',
    OwnerArgs<ConnectorIntegrationWorkflows, 'removeDeviceCredential'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'removeDeviceCredential'>
  >('settings:remove-device-credential'),
  authenticateDeviceCredential: defineApplicationCommand<
    'settings:authenticate-device-credential',
    OwnerArgs<ConnectorIntegrationWorkflows, 'authenticateDeviceCredential'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'authenticateDeviceCredential'>
  >('settings:authenticate-device-credential'),
  cancelDeviceCredentialAuthentication: defineApplicationCommand<
    'settings:cancel-device-credential-authentication',
    OwnerArgs<ConnectorIntegrationWorkflows, 'cancelDeviceCredentialAuthentication'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'cancelDeviceCredentialAuthentication'>
  >('settings:cancel-device-credential-authentication'),
  disconnectDeviceCredential: defineApplicationCommand<
    'settings:disconnect-device-credential',
    OwnerArgs<ConnectorIntegrationWorkflows, 'disconnectDeviceCredential'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'disconnectDeviceCredential'>
  >('settings:disconnect-device-credential'),
  setConversationSkillImportEnabled: defineApplicationCommand<
    'settings:set-conversation-skill-import-enabled',
    OwnerArgs<SkillIntegrationWorkflows, 'setConversationSkillImportEnabled'>,
    OwnerResult<SkillIntegrationWorkflows, 'setConversationSkillImportEnabled'>
  >('settings:set-conversation-skill-import-enabled'),
  setSkillEnabled: defineApplicationCommand<
    'settings:set-skill-enabled',
    OwnerArgs<SkillIntegrationWorkflows, 'setSkillEnabled'>,
    OwnerResult<SkillIntegrationWorkflows, 'setSkillEnabled'>
  >('settings:set-skill-enabled'),
  setSkillsEnabled: defineApplicationCommand<
    'settings:set-skills-enabled',
    OwnerArgs<SkillIntegrationWorkflows, 'setSkillsEnabled'>,
    OwnerResult<SkillIntegrationWorkflows, 'setSkillsEnabled'>
  >('settings:set-skills-enabled'),
  createSkill: defineApplicationCommand<
    'settings:create-skill',
    OwnerArgs<SkillIntegrationWorkflows, 'createSkill'>,
    OwnerResult<SkillIntegrationWorkflows, 'createSkill'>
  >('settings:create-skill'),
  updateSkill: defineApplicationCommand<
    'settings:update-skill',
    OwnerArgs<SkillIntegrationWorkflows, 'updateSkill'>,
    OwnerResult<SkillIntegrationWorkflows, 'updateSkill'>
  >('settings:update-skill'),
  deleteSkill: defineApplicationCommand<
    'settings:delete-skill',
    OwnerArgs<SkillIntegrationWorkflows, 'deleteSkill'>,
    OwnerResult<SkillIntegrationWorkflows, 'deleteSkill'>
  >('settings:delete-skill'),
  importSkill: defineApplicationCommand<
    'settings:import-skill',
    OwnerArgs<SkillIntegrationWorkflows, 'importSkill'>,
    OwnerResult<SkillIntegrationWorkflows, 'importSkill'>
  >('settings:import-skill'),
  importSkillZip: defineApplicationCommand<
    'settings:import-skill-zip',
    OwnerArgs<SkillIntegrationWorkflows, 'importSkillZip'>,
    OwnerResult<SkillIntegrationWorkflows, 'importSkillZip'>
  >('settings:import-skill-zip'),
  installSkillMarketplace: defineApplicationCommand<
    'settings:install-skill-marketplace',
    OwnerArgs<SkillIntegrationWorkflows, 'installSkillMarketplace'>,
    OwnerResult<SkillIntegrationWorkflows, 'installSkillMarketplace'>
  >('settings:install-skill-marketplace'),
  teamSkill: defineApplicationCommand<
    'settings:organization-skill',
    readonly [
      Parameters<SkillIntegrationWorkflows['executeTeamSkill']>[0],
      Parameters<SkillIntegrationWorkflows['executeTeamSkill']>[1]
    ],
    OwnerResult<SkillIntegrationWorkflows, 'executeTeamSkill'>
  >('settings:organization-skill'),
  startSkillMarketplaceBatch: defineApplicationCommand<
    'settings:start-skill-marketplace-batch',
    OwnerArgs<SkillIntegrationWorkflows, 'startSkillMarketplaceBatch'>,
    OwnerResult<SkillIntegrationWorkflows, 'startSkillMarketplaceBatch'>
  >('settings:start-skill-marketplace-batch'),
  importSkillZipBatch: defineApplicationCommand<
    'settings:import-skill-zip-batch',
    OwnerArgs<SkillIntegrationWorkflows, 'importSkillZipBatch'>,
    OwnerResult<SkillIntegrationWorkflows, 'importSkillZipBatch'>
  >('settings:import-skill-zip-batch'),
  setConnectorEnabled: defineApplicationCommand<
    'settings:set-connector-enabled',
    OwnerArgs<ConnectorIntegrationWorkflows, 'setConnectorEnabled'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'setConnectorEnabled'>
  >('settings:set-connector-enabled'),
  setConnectorAutoAllow: defineApplicationCommand<
    'settings:set-connector-auto-allow',
    OwnerArgs<ConnectorIntegrationWorkflows, 'setConnectorAutoAllow'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'setConnectorAutoAllow'>
  >('settings:set-connector-auto-allow'),
  setToolPermission: defineApplicationCommand<
    'settings:set-tool-permission',
    OwnerArgs<ConnectorIntegrationWorkflows, 'setToolPermission'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'setToolPermission'>
  >('settings:set-tool-permission'),
  setNcbiCredentials: defineApplicationCommand<
    'settings:set-ncbi-credentials',
    OwnerArgs<ConnectorIntegrationWorkflows, 'setNcbiCredentials'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'setNcbiCredentials'>
  >('settings:set-ncbi-credentials'),
  setOpenAlexCredential: defineApplicationCommand<
    'settings:set-openalex-credential',
    OwnerArgs<ConnectorIntegrationWorkflows, 'setOpenAlexCredential'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'setOpenAlexCredential'>
  >('settings:set-openalex-credential'),
  validateOpenAlexCredential: defineApplicationCommand<
    'settings:validate-openalex-credential',
    OwnerArgs<ConnectorIntegrationWorkflows, 'validateOpenAlexCredential'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'validateOpenAlexCredential'>
  >('settings:validate-openalex-credential'),
  addCustomServer: defineApplicationCommand<
    'settings:add-custom-server',
    OwnerArgs<ConnectorIntegrationWorkflows, 'addCustomServer'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'addCustomServer'>
  >('settings:add-custom-server'),
  setCustomServerEnabled: defineApplicationCommand<
    'settings:set-custom-server-enabled',
    OwnerArgs<ConnectorIntegrationWorkflows, 'setCustomServerEnabled'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'setCustomServerEnabled'>
  >('settings:set-custom-server-enabled'),
  removeCustomServer: defineApplicationCommand<
    'settings:remove-custom-server',
    OwnerArgs<ConnectorIntegrationWorkflows, 'removeCustomServer'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'removeCustomServer'>
  >('settings:remove-custom-server'),
  updateCustomServer: defineApplicationCommand<
    'settings:update-custom-server',
    OwnerArgs<ConnectorIntegrationWorkflows, 'updateCustomServer'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'updateCustomServer'>
  >('settings:update-custom-server'),
  authenticateCustomServer: defineApplicationCommand<
    'settings:authenticate-custom-server',
    OwnerArgs<ConnectorIntegrationWorkflows, 'authenticateCustomServer'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'authenticateCustomServer'>
  >('settings:authenticate-custom-server'),
  cancelCustomServerAuthentication: defineApplicationCommand<
    'settings:cancel-custom-server-authentication',
    OwnerArgs<ConnectorIntegrationWorkflows, 'cancelCustomServerAuthentication'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'cancelCustomServerAuthentication'>
  >('settings:cancel-custom-server-authentication'),
  disconnectCustomServer: defineApplicationCommand<
    'settings:disconnect-custom-server',
    OwnerArgs<ConnectorIntegrationWorkflows, 'disconnectCustomServer'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'disconnectCustomServer'>
  >('settings:disconnect-custom-server'),
  retryConnectorProjection: defineApplicationCommand<
    'settings:retry-connector-projection',
    OwnerArgs<ConnectorIntegrationWorkflows, 'retryConnectorProjection'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'retryConnectorProjection'>
  >('settings:retry-connector-projection'),
  retryCustomServer: defineApplicationCommand<
    'settings:retry-custom-server',
    OwnerArgs<ConnectorIntegrationWorkflows, 'retryCustomServer'>,
    OwnerResult<ConnectorIntegrationWorkflows, 'retryCustomServer'>
  >('settings:retry-custom-server'),
  respondConnectorApproval: defineApplicationCommand<
    'connectors:approval-respond',
    readonly [request: RespondApprovalRequest],
    ReturnType<ApprovalBroker['respond']>
  >('connectors:approval-respond'),
  replayConnectorApproval: defineApplicationCommand<
    'connectors:approval-replay',
    readonly [id: string],
    ReturnType<ApprovalBroker['getPending']>
  >('connectors:approval-replay'),
  replayPendingConnectorApprovals: defineApplicationCommand<
    'connectors:approval-replay-pending',
    readonly [],
    ReturnType<ApprovalBroker['replayPending']>
  >('connectors:approval-replay-pending'),
  respondSkillImportApproval: defineApplicationCommand<
    'skills:conversation-import-respond',
    readonly [response: ConversationSkillImportApprovalResponse],
    ReturnType<SkillImportApprovalBroker['respond']>
  >('skills:conversation-import-respond'),
  replayPendingSkillImportApprovals: defineApplicationCommand<
    'skills:conversation-import-replay-pending',
    readonly [],
    ReturnType<SkillImportApprovalBroker['replayPending']>
  >('skills:conversation-import-replay-pending')
})

const settingsSkillApplicationCommandGroup = defineApplicationCommandGroup('settings-skills', [
  settingsIntegrationApplicationCommands.setConversationSkillImportEnabled,
  settingsIntegrationApplicationCommands.setSkillEnabled,
  settingsIntegrationApplicationCommands.setSkillsEnabled,
  settingsIntegrationApplicationCommands.createSkill,
  settingsIntegrationApplicationCommands.updateSkill,
  settingsIntegrationApplicationCommands.deleteSkill,
  settingsIntegrationApplicationCommands.importSkill,
  settingsIntegrationApplicationCommands.importSkillZip,
  settingsIntegrationApplicationCommands.installSkillMarketplace,
  settingsIntegrationApplicationCommands.startSkillMarketplaceBatch,
  settingsIntegrationApplicationCommands.importSkillZipBatch,
  settingsIntegrationApplicationCommands.importAgentHomeSkills,
  settingsIntegrationApplicationCommands.exportSkill,
  settingsIntegrationApplicationCommands.teamSkill
] as const)

const settingsConnectorApplicationCommandGroup = defineApplicationCommandGroup(
  'settings-connectors',
  [
    settingsIntegrationApplicationCommands.selectTemplate,
    settingsIntegrationApplicationCommands.exportTemplate,
    settingsIntegrationApplicationCommands.testCustomServer,
    settingsIntegrationApplicationCommands.listDeviceCredentials,
    settingsIntegrationApplicationCommands.createDeviceCredential,
    settingsIntegrationApplicationCommands.updateDeviceCredential,
    settingsIntegrationApplicationCommands.removeDeviceCredential,
    settingsIntegrationApplicationCommands.authenticateDeviceCredential,
    settingsIntegrationApplicationCommands.cancelDeviceCredentialAuthentication,
    settingsIntegrationApplicationCommands.disconnectDeviceCredential,
    settingsIntegrationApplicationCommands.setConnectorEnabled,
    settingsIntegrationApplicationCommands.setConnectorAutoAllow,
    settingsIntegrationApplicationCommands.setToolPermission,
    settingsIntegrationApplicationCommands.setNcbiCredentials,
    settingsIntegrationApplicationCommands.setOpenAlexCredential,
    settingsIntegrationApplicationCommands.validateOpenAlexCredential,
    settingsIntegrationApplicationCommands.addCustomServer,
    settingsIntegrationApplicationCommands.setCustomServerEnabled,
    settingsIntegrationApplicationCommands.removeCustomServer,
    settingsIntegrationApplicationCommands.updateCustomServer,
    settingsIntegrationApplicationCommands.authenticateCustomServer,
    settingsIntegrationApplicationCommands.cancelCustomServerAuthentication,
    settingsIntegrationApplicationCommands.disconnectCustomServer,
    settingsIntegrationApplicationCommands.retryConnectorProjection,
    settingsIntegrationApplicationCommands.retryCustomServer
  ] as const
)

const settingsApprovalApplicationCommandGroup = defineApplicationCommandGroup(
  'settings-approvals',
  [
    settingsIntegrationApplicationCommands.sessionSecrets,
    settingsIntegrationApplicationCommands.respondConnectorCredential,
    settingsIntegrationApplicationCommands.replayPendingConnectorCredentials,
    settingsIntegrationApplicationCommands.respondConnectorApproval,
    settingsIntegrationApplicationCommands.replayConnectorApproval,
    settingsIntegrationApplicationCommands.replayPendingConnectorApprovals,
    settingsIntegrationApplicationCommands.respondSkillImportApproval,
    settingsIntegrationApplicationCommands.replayPendingSkillImportApprovals
  ] as const
)

type IntegrationSettingsApplicationCommandDependencies = Readonly<{
  skills: SkillIntegrationWorkflows
  files: SettingsFileCommands
  connectors: ConnectorIntegrationWorkflows
  snapshotCommits: SettingsSnapshotCommitOwner
  sessionSecrets?: Pick<import('../session-secrets').SessionSecretRequestBroker, 'command'>
  connectorCredentials: Pick<CredentialRequestBroker, 'respond' | 'replayPending'>
  connectorApprovals: Pick<ApprovalBroker, 'getPending' | 'replayPending' | 'respond'>
  skillImportApprovals: Pick<SkillImportApprovalBroker, 'respond' | 'replayPending'>
}>

const registerIntegrationSettingsApplicationCommands = (
  registrar: ApplicationCommandRegistrar,
  dependencies: IntegrationSettingsApplicationCommandDependencies
): ApplicationCommandInstallation => {
  const scope = registrar.createScope()

  try {
    scope.registerGroup(settingsSkillApplicationCommandGroup, {
      'settings:export-skill': (invocation) => dependencies.files.exportSkill(invocation),
      'settings:organization-skill': ({ args, callerContext, callerLease }) => {
        requireLocalHumanCaller(callerContext)
        return dependencies.skills.executeTeamSkill(args[0], args[1], callerLease.signal)
      },
      'settings:import-agent-home-skills': ({ args, callerContext }) => {
        requireLocalHumanCaller(callerContext)
        return dependencies.skills.importAgentHomeSkills(args[0])
      },
      'settings:set-conversation-skill-import-enabled': ({ args }) =>
        dependencies.snapshotCommits.currentSnapshotAfter(
          dependencies.skills.setConversationSkillImportEnabled({
            enabled: readConversationSkillImportEnabled(args[0])
          })
        ),
      'settings:set-skill-enabled': ({ args }) => dependencies.skills.setSkillEnabled(args[0]),
      'settings:set-skills-enabled': ({ args }) => dependencies.skills.setSkillsEnabled(args[0]),
      'settings:create-skill': ({ args }) => dependencies.skills.createSkill(args[0]),
      'settings:update-skill': ({ args }) => dependencies.skills.updateSkill(args[0]),
      'settings:delete-skill': ({ args }) => dependencies.skills.deleteSkill(args[0]),
      'settings:import-skill': ({ args }) => dependencies.skills.importSkill(args[0]),
      'settings:import-skill-zip': ({ args }) => dependencies.skills.importSkillZip(args[0]),
      'settings:install-skill-marketplace': ({ args }) =>
        dependencies.skills.installSkillMarketplace(args[0]),
      'settings:start-skill-marketplace-batch': ({ args }) =>
        dependencies.skills.startSkillMarketplaceBatch(args[0]),
      'settings:import-skill-zip-batch': ({ args }) =>
        dependencies.skills.importSkillZipBatch(args[0])
    })
    scope.registerGroup(settingsConnectorApplicationCommandGroup, {
      'settings:select-custom-server-template': (invocation) =>
        dependencies.files.selectTemplate(invocation),
      'settings:export-custom-server-template': (invocation) =>
        dependencies.files.exportTemplate(invocation),
      'settings:test-custom-server': ({ args, callerContext, callerLease }) => {
        requireLocalCaller(callerContext, 'settings:test-custom-server')
        return dependencies.connectors.testCustomServer(args[0], callerLease.signal)
      },
      'settings:list-device-credentials': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:list-device-credentials')
        return dependencies.connectors.listDeviceCredentials()
      },
      'settings:create-device-credential': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:create-device-credential')
        return dependencies.connectors.createDeviceCredential(args[0])
      },
      'settings:update-device-credential': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:update-device-credential')
        return dependencies.connectors.updateDeviceCredential(args[0])
      },
      'settings:remove-device-credential': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:remove-device-credential')
        return dependencies.connectors.removeDeviceCredential(args[0])
      },
      'settings:authenticate-device-credential': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:authenticate-device-credential')
        return dependencies.connectors.authenticateDeviceCredential(args[0])
      },
      'settings:cancel-device-credential-authentication': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:cancel-device-credential-authentication')
        return dependencies.connectors.cancelDeviceCredentialAuthentication(args[0])
      },
      'settings:disconnect-device-credential': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:disconnect-device-credential')
        return dependencies.connectors.disconnectDeviceCredential(args[0])
      },
      'settings:set-connector-enabled': ({ args }) =>
        dependencies.connectors.setConnectorEnabled(args[0]),
      'settings:set-connector-auto-allow': ({ args }) =>
        dependencies.connectors.setConnectorAutoAllow(args[0]),
      'settings:set-tool-permission': ({ args }) =>
        dependencies.connectors.setToolPermission(args[0]),
      'settings:set-ncbi-credentials': ({ args }) =>
        dependencies.connectors.setNcbiCredentials(args[0]),
      'settings:set-openalex-credential': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:set-openalex-credential')
        return dependencies.connectors.setOpenAlexCredential(args[0])
      },
      'settings:validate-openalex-credential': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:validate-openalex-credential')
        return dependencies.connectors.validateOpenAlexCredential(args[0])
      },
      'settings:add-custom-server': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:add-custom-server')
        return dependencies.connectors.addCustomServer(args[0])
      },
      'settings:set-custom-server-enabled': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:set-custom-server-enabled')
        return dependencies.connectors.setCustomServerEnabled(args[0])
      },
      'settings:remove-custom-server': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:remove-custom-server')
        return dependencies.connectors.removeCustomServer(args[0])
      },
      'settings:update-custom-server': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:update-custom-server')
        return dependencies.connectors.updateCustomServer(args[0])
      },
      'settings:authenticate-custom-server': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:authenticate-custom-server')
        return dependencies.connectors.authenticateCustomServer(args[0])
      },
      'settings:cancel-custom-server-authentication': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:cancel-custom-server-authentication')
        return dependencies.connectors.cancelCustomServerAuthentication(args[0])
      },
      'settings:disconnect-custom-server': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:disconnect-custom-server')
        return dependencies.connectors.disconnectCustomServer(args[0])
      },
      'settings:retry-connector-projection': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:retry-connector-projection')
        return dependencies.connectors.retryConnectorProjection()
      },
      'settings:retry-custom-server': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:retry-custom-server')
        return dependencies.connectors.retryCustomServer(args[0])
      }
    })
    scope.registerGroup(settingsApprovalApplicationCommandGroup, {
      'settings:session-secrets': ({ args, callerContext }) => {
        requireLocalHumanCaller(callerContext)
        if (callerContext.surface !== 'electron' || !dependencies.sessionSecrets)
          throw new Error('Session credentials require the desktop app.')
        return dependencies.sessionSecrets.command(args[0])
      },
      'connectors:credential-respond': ({ args, callerContext }) => {
        requireLocalHumanCaller(callerContext)
        const request = args[0]
        if (!request || typeof request.id !== 'string' || typeof request.configured !== 'boolean')
          throw new Error('Invalid Connector credential response.')
        return dependencies.connectorCredentials.respond(request.id, request.configured)
      },
      'connectors:credential-replay-pending': ({ callerContext }) => {
        requireLocalHumanCaller(callerContext)
        return dependencies.connectorCredentials.replayPending()
      },
      'connectors:approval-respond': ({ args, callerContext }) => {
        if (!canSatisfyHumanApproval(callerContext)) {
          throw new Error('Only a current human caller can respond to connector approval requests.')
        }
        return dependencies.connectorApprovals.respond(args[0].id, args[0].decision)
      },
      'connectors:approval-replay': ({ args, callerContext }) => {
        if (!canSatisfyHumanApproval(callerContext)) {
          throw new Error('Only a current human caller can reopen connector approval requests.')
        }
        return dependencies.connectorApprovals.getPending(args[0])
      },
      'connectors:approval-replay-pending': ({ callerContext }) => {
        if (!canSatisfyHumanApproval(callerContext)) {
          throw new Error('Only a current human caller can reopen connector approval requests.')
        }
        return dependencies.connectorApprovals.replayPending()
      },
      'skills:conversation-import-respond': ({ args, callerContext }) => {
        if (!canSatisfyHumanApproval(callerContext)) {
          throw new Error(
            'Only a current human caller can respond to Skill import approval requests.'
          )
        }
        return dependencies.skillImportApprovals.respond(args[0])
      },
      'skills:conversation-import-replay-pending': () =>
        dependencies.skillImportApprovals.replayPending()
    })
    return scope.complete()
  } catch (error) {
    scope.rollback()
    throw error
  }
}

export {
  registerIntegrationSettingsApplicationCommands,
  settingsApprovalApplicationCommandGroup,
  settingsConnectorApplicationCommandGroup,
  settingsIntegrationApplicationCommands,
  settingsSkillApplicationCommandGroup
}
export type {
  ConnectorIntegrationWorkflows,
  IntegrationSettingsApplicationCommandDependencies,
  SkillIntegrationWorkflows
}
