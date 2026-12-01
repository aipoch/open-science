import type { LocatedContextSegment } from './registry'

const hostHelpTopics = [
  'agents',
  'agents.attachConnector',
  'agents.attachSkill',
  'agents.create',
  'agents.delete',
  'agents.detachConnector',
  'agents.detachSkill',
  'agents.get',
  'agents.list',
  'agents.listConnectors',
  'agents.listSkills',
  'agents.switch',
  'agents.update',
  'artifactPath',
  'artifacts',
  'capabilities',
  'children',
  'collect',
  'compute',
  'compute.attachJob',
  'compute.callCommand',
  'compute.cancel',
  'compute.create',
  'compute.details',
  'compute.list',
  'compute.listCompute',
  'compute.listHosts',
  'compute.listPreferred',
  'compute.listRegistered',
  'compute.result',
  'compute.setConcurrencyLimit',
  'compute.status',
  'compute.submitJob',
  'currentModel',
  'delegate',
  'frames',
  'frames.get',
  'frames.list',
  'help',
  'lineage',
  'lineage.get',
  'lineage.graph',
  'listModels',
  'llm',
  'mcp',
  'messageReceipt',
  'resolveMessage',
  'sendFrameMessage',
  'sessions',
  'sessions.inspect',
  'sessions.list',
  'sessions.read',
  'skills',
  'skills.delete',
  'skills.edit',
  'skills.list',
  'skills.publish',
  'skills.read',
  'skills.validate',
  'stopChild',
  'submitOutput',
  'viewImage'
].map((topic): LocatedContextSegment => ({
  id: `task.host-help.topic.${topic.toLowerCase()}`,
  slot: 'tool-results',
  lifetime: 'static',
  source: 'host-app',
  mode: 'on-demand',
  location: 'src/main/host-sdk/help.ts',
  when: `A REPL caller requests the host.${topic} help topic.`
}))

export const LOCATED_CONTEXT_SEGMENTS = [
  // Session and framework context
  {
    id: 'primary.system.connector-conventions',
    slot: 'instructions',
    lifetime: 'session',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/connectors/skill-document-renderer.ts',
    when: 'Backend resolution includes connector context for the built-in Agent, Claude Code, Codex, CodeBuddy, OpenCode, or Pi, with a catalog only for callers that pass names.'
  },
  {
    id: 'framework.codex.skill-routing',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/agent-framework/codex.ts',
    when: 'Codex presents the known turn Skill scope and its loader.'
  },
  {
    id: 'framework.codebuddy.data-routing',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/agent-framework/codebuddy.ts',
    when: 'CodeBuddy builds a turn prefix with application-owned data routing guidance.'
  },
  {
    id: 'framework.codebuddy.skill-loading',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/agent-framework/codebuddy.ts',
    when: 'CodeBuddy emits guidance for its Skill loader.'
  },
  {
    id: 'framework.shell.runtime',
    slot: 'instructions',
    lifetime: 'session',
    source: 'environment',
    mode: 'pushed',
    location: 'src/main/notebook/shell-runtime.ts',
    when: 'Session setup supplies the runtime contract for the selected shell dialect.'
  },
  {
    id: 'task.skills.native-responses-selector',
    slot: 'instructions',
    lifetime: 'session',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/settings/native-responses-compatibility.ts',
    when: 'Native Responses asks the model to choose applicable Skills from the current catalog.'
  },
  // Turn reminders and preparation
  {
    id: 'turn.reminder.unattended',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/prompt-preparation-owner.ts',
    when: 'The current turn runs without interactive approvals or questions.'
  },
  {
    id: 'turn.reminder.repl-state',
    slot: 'messages',
    lifetime: 'turn',
    source: 'environment',
    mode: 'pushed',
    location: 'src/main/acp/prompt-preparation-owner.ts',
    when: 'The turn has no retained REPL namespace at preparation.'
  },
  {
    id: 'turn.reminder.compute-target',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/session-presentation-policy.ts',
    when: 'The session has one or more selected Compute Hosts.'
  },
  {
    id: 'turn.reminder.authorized-directories-changed',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/local-fs/authorized-directories.ts',
    when: 'The authorized directories changed since the Agent last received the list.'
  },
  {
    id: 'turn.reminder.authorized-directories-resume',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/session-presentation-policy.ts',
    when: 'Framework session setup includes Notebook tooling.'
  },
  {
    id: 'turn.reminder.plan-first',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/session-plan/guidance.ts',
    when: 'An eligible turn starts with the project Plan preference enabled.'
  },
  {
    id: 'turn.plan.protected-context',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/shared/session-plan/contract.ts',
    when: 'The turn receives authoritative Plan state or pending revision context.'
  },
  {
    id: 'turn.plan.file-reference',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/session-plan/plan-context-guidance.ts',
    when: 'The current Plan file is available for direct inspection.'
  },
  {
    id: 'turn.plan.file-unavailable',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/session-plan/plan-context-guidance.ts',
    when: 'The current Plan file could not be prepared.'
  },
  {
    id: 'turn.plan.file-changed',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/session-plan/plan-context-guidance.ts',
    when: 'The Plan changed while its file snapshot was being prepared.'
  },
  {
    id: 'turn.skills.specialist-scope',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/turn-skill-owner.ts',
    when: 'The turn has a resolved Specialist Skill allowlist.'
  },
  {
    id: 'turn.skills.main-scope',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/turn-skill-owner.ts',
    when: 'A primary Agent turn needs an explicit Skill scope after a role transition.'
  },
  {
    id: 'turn.skills.codebuddy-route',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/turn-skill-owner.ts',
    when: 'CodeBuddy receives routing guidance and wrappers for selected Skill documents.'
  },
  {
    id: 'turn.skills.codebuddy-loaded-document',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/turn-skill-owner.ts',
    when: 'CodeBuddy receives the resource roots and wrappers for any loaded Skill documents.'
  },
  {
    id: 'turn.skills.codebuddy-empty-route',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/turn-skill-owner.ts',
    when: 'No Skill is selected for a CodeBuddy turn.'
  },
  {
    id: 'turn.skills.selector-verification',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/turn-skill-owner.ts',
    when: 'An empty first Skill selection triggers a second routing pass.'
  },
  {
    id: 'turn.skills.selected-names',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/session-presentation-policy.ts',
    when: 'The framework presents selected Skill names as text.'
  },
  // Turn inputs
  {
    id: 'input.pdf.current-reading',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/prompt-content-owner.ts',
    when: 'The turn is linked to an active PDF reading context.'
  },
  {
    id: 'input.pdf.literature-route',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/prompt-content-owner.ts',
    when: 'A referenced literature PDF needs the managed PDF reader.'
  },
  {
    id: 'input.pdf.attachment-route',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/prompt-content-owner.ts',
    when: 'An attached PDF needs the managed PDF reader.'
  },
  {
    id: 'input.attachment.large-preview',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/attachment-content.ts',
    when: 'A large text attachment is supplied as a preview with a scoped file reference.'
  },
  {
    id: 'input.attachment.tabular',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/attachment-content.ts',
    when: 'An attachment is represented as a tabular file reference.'
  },
  {
    id: 'input.attachment.binary',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/attachment-content.ts',
    when: 'A binary attachment is presented as a file reference.'
  },
  {
    id: 'input.attachment.deferred-media',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/attachment-content.ts',
    when: 'An attached image or PDF exceeds the in-memory limit and is supplied as a linked resource.'
  },
  {
    id: 'input.vision.evidence-guidance',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/image-input-compatibility-owner.ts',
    when: 'A text-only model receives derived image evidence.'
  },
  {
    id: 'input.vision.attached-evidence',
    slot: 'messages',
    lifetime: 'turn',
    source: 'model',
    mode: 'pushed',
    location: 'src/main/acp/image-input-compatibility-owner.ts',
    when: 'An attached image is represented by evidence produced by the vision model.'
  },
  {
    id: 'input.session.references',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/session-reference-prompt.ts',
    when: 'The user links another Session in the current turn.'
  },
  {
    id: 'input.session.reading',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/session-replay/session-reading.ts',
    when: 'The turn gets source-reading guidance for a linked replay or a frozen source Session.'
  },
  {
    id: 'input.literature.references',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/literature-reference-prompt.ts',
    when: 'The turn includes literature references.'
  },
  {
    id: 'input.replay.link-label',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/replay-reference-prompt.ts',
    when: 'A replay reference is included in the prompt.'
  },
  {
    id: 'input.memory.recall',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/memory/service.ts',
    when: 'A recall operation includes matching memories in the current turn.'
  },
  {
    id: 'input.notebook.continuity',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/prompt-preparation-owner.ts',
    when: 'Notebook continuity is available after a runtime handoff.'
  },
  {
    id: 'input.notebook.inputs',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/prompt-preparation-owner.ts',
    when: 'Notebook input files were materialized for this turn.'
  },
  // Application turns and continuity
  {
    id: 'app-turn.background.result',
    slot: 'messages',
    lifetime: 'event',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/background-result-delivery/owner.ts',
    when: 'The application delivers newly observed background outcomes.'
  },
  {
    id: 'app-turn.background.agent-result',
    slot: 'messages',
    lifetime: 'event',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/background-result-delivery/continuation.ts',
    when: 'The application continues the Agent after a background Agent result.'
  },
  {
    id: 'app-turn.plan.feedback',
    slot: 'messages',
    lifetime: 'event',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/plan-continuation-workflow.ts',
    when: 'The application delivers feedback or requests revision of a Plan.'
  },
  {
    id: 'app-turn.plan.rejected',
    slot: 'messages',
    lifetime: 'event',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/plan-continuation-workflow.ts',
    when: 'The application delivers the user decision to reject the pending Plan.'
  },
  {
    id: 'app-turn.plan.approved',
    slot: 'messages',
    lifetime: 'event',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/plan-continuation-workflow.ts',
    when: 'The application starts execution after Plan approval.'
  },
  {
    id: 'app-turn.plan.decision-result',
    slot: 'tool-results',
    lifetime: 'event',
    source: 'host-app',
    mode: 'on-demand',
    location: 'src/main/acp/runtime-plan-composition.ts',
    when: 'A Plan call returns decision or delivery status to the Agent.'
  },
  {
    id: 'app-turn.interrupted.resume',
    slot: 'messages',
    lifetime: 'event',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/interrupted-turn-continuation.ts',
    when: 'The application resumes an interrupted turn.'
  },
  {
    id: 'app-turn.save-skill',
    slot: 'messages',
    lifetime: 'event',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/interrupted-turn-continuation.ts',
    when: 'The user starts the Save as Skill workflow.'
  },
  {
    id: 'app-turn.side-chat.advisory',
    slot: 'messages',
    lifetime: 'event',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/side-chat/main-prompt-relay.ts',
    when: 'A requested Side chat advisory is delivered to Main.'
  },
  {
    id: 'app-turn.history.preamble',
    slot: 'messages',
    lifetime: 'session',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/shared/history-preamble.ts',
    when: 'A resumed or transferred conversation needs bounded earlier history.'
  },
  {
    id: 'app-turn.handoff.continuation',
    slot: 'messages',
    lifetime: 'event',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/session-presentation-policy.ts',
    when: 'A continuation carries the original request and completed outer-tool outcome.'
  },
  {
    id: 'app-turn.handoff.codex',
    slot: 'messages',
    lifetime: 'event',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/codex-completion-handoff.ts',
    when: 'An approved Specialist handoff continues in Codex.'
  },
  {
    id: 'app-turn.handoff.history',
    slot: 'messages',
    lifetime: 'event',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/handoff-continuity-owner.ts',
    when: 'A replacement session receives bounded handoff history and continuation guidance.'
  },
  {
    id: 'app-turn.handoff.completion',
    slot: 'messages',
    lifetime: 'event',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/agents/production-completion-handoff.ts',
    when: 'An approved completion handoff continues with its captured tool result.'
  },
  {
    id: 'app-turn.handoff.application',
    slot: 'messages',
    lifetime: 'event',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/agents/app-handoff-runtime.ts',
    when: 'The application starts a continuation after an approved handoff.'
  },
  {
    id: 'app-turn.delegation.settlement',
    slot: 'messages',
    lifetime: 'event',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/delegation/delegation-settlement-wake-owner.ts',
    when: 'A delegated work settlement wakes the parent Agent.'
  },
  {
    id: 'app-turn.artifact.publication',
    slot: 'messages',
    lifetime: 'event',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/artifact-publication-continuation.ts',
    when: 'Completed work produced user-facing files that still need publication.'
  },
  // Independent tasks and on-demand guidance
  {
    id: 'task.reviewer.rubric',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/reviewer/rubric.ts',
    when: 'The Reviewer receives the assessment rubric and output rules.'
  },
  {
    id: 'task.reviewer.assessment',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/reviewer/review-assessment-owner.ts',
    when: 'The Reviewer receives evidence and assessment guidance.'
  },
  {
    id: 'task.side-chat.role',
    slot: 'instructions',
    lifetime: 'session',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/side-chat/runtime-owner.ts',
    when: 'A Side chat runtime session is initialized.'
  },
  {
    id: 'task.side-chat.truncated-history',
    slot: 'messages',
    lifetime: 'session',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/side-chat/runtime-owner.ts',
    when: 'Restored Side chat message content was truncated.'
  },
  {
    id: 'task.session-details.instructions',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/session-details/owner.ts',
    when: 'The session-details model generates metadata from the first message.'
  },
  {
    id: 'task.session-details.first-message',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/session-details/owner.ts',
    when: 'The first message is wrapped for session-details generation.'
  },
  {
    id: 'task.literature-overview.instructions',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/literature/overview.ts',
    when: 'Literature overview inference receives its role and output contract.'
  },
  {
    id: 'task.literature-overview.evidence',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/literature/overview.ts',
    when: 'Literature metadata or text is wrapped as evidence for the overview.'
  },
  {
    id: 'task.prompt-optimization.default',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/shared/prompt-optimization.ts',
    when: 'Prompt optimization uses the built-in instructions when no custom instructions are supplied.'
  },
  {
    id: 'task.prompt-optimization.draft',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/projects/prompt-optimization.ts',
    when: 'The current draft is presented to the prompt optimization Agent.'
  },
  {
    id: 'task.code-reconstruction.instructions',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/artifact-code-reconstruction-runner.ts',
    when: 'The artifact reconstruction Agent receives its role and execution constraints.'
  },
  {
    id: 'task.code-reconstruction.evidence',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/artifacts/code-reconstruction.ts',
    when: 'Artifact provenance and execution evidence are wrapped for code reconstruction.'
  },
  {
    id: 'task.delegation.role',
    slot: 'instructions',
    lifetime: 'session',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/delegation/production-framework-runtime.ts',
    when: 'A delegated child session receives its role and capability boundaries.'
  },
  {
    id: 'task.delegation.acp-request',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/delegation/acp-execution.ts',
    when: 'An ACP child receives the delegated task and output contract.'
  },
  {
    id: 'task.vision.instructions',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/acp/image-input-compatibility-owner.ts',
    when: 'The vision model produces evidence for a text-only Session model.'
  },
  {
    id: 'task.notebook.host-model',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/notebook/host-model-service.ts',
    when: 'A Notebook program calls the host model for bounded inference.'
  },
  {
    id: 'task.customize.agent-response',
    slot: 'tool-results',
    lifetime: 'event',
    source: 'host-app',
    mode: 'on-demand',
    location: 'src/main/agents/customize/workflow.ts',
    when: 'Customization reports a profile, approval, or continuation to the calling Agent.'
  },
  {
    id: 'task.skills.selector',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/settings/chat-skill-selector.ts',
    when: 'The routing model selects Skills from the current catalog.'
  },
  {
    id: 'task.host-help.catalog',
    slot: 'tool-results',
    lifetime: 'static',
    source: 'host-app',
    mode: 'on-demand',
    location: 'src/main/host-sdk/help.ts',
    when: 'A REPL caller requests the SDK help catalog.'
  },
  {
    id: 'task.host-help.unrecognized-topic',
    slot: 'tool-results',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'on-demand',
    location: 'src/main/host-sdk/help.ts',
    when: 'A REPL caller requests an unrecognized help topic.'
  },
  ...hostHelpTopics,
  {
    id: 'task.connector.skill-wrapper',
    slot: 'tool-results',
    lifetime: 'session',
    source: 'host-app',
    mode: 'on-demand',
    location: 'src/main/connectors/skill-document-renderer.ts',
    when: 'A generated Connector Skill document is loaded.'
  },
  {
    id: 'task.image.edit-evidence',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/shared/image-edit-contract.ts',
    when: 'An image edit request carries spatial references or annotations.'
  },
  {
    id: 'task.harness.history-summary',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/settings/harness-turn.ts',
    when: 'The host invokes the model to summarize earlier conversation sources during compaction.'
  },
  // Content retained at its current location
  {
    id: 'fixed.codex.native-instructions',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/agent-framework/codex-native-model-instructions.md',
    when: 'Native Codex models receive the managed base instructions.'
  },
  {
    id: 'fixed.harness.compaction',
    slot: 'messages',
    lifetime: 'event',
    source: 'harness',
    mode: 'pushed',
    location: 'packages/agent-harness/src/session.ts',
    when: 'The harness requests a conversation summary at compaction.'
  },
  {
    id: 'fixed.pdf-translation.standard',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'packages/pdf-translation/src/translation/prompts.ts',
    when: 'The pipeline sends base instructions for a translation batch.'
  },
  {
    id: 'fixed.pdf-translation.numeric-retry',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'packages/pdf-translation/src/translation/prompts.ts',
    when: 'The pipeline retries a batch after numeric validation fails.'
  },
  {
    id: 'fixed.pdf-translation.formula-placeholder',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'packages/pdf-translation/src/translation/prompts.ts',
    when: 'A translation request includes preserved formula placeholders.'
  },
  {
    id: 'fixed.pdf-translation.batch-input',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'packages/pdf-translation/src/translation/inference.ts',
    when: 'The pipeline wraps source paragraphs and corrective evidence for a batch.'
  },
  {
    id: 'fixed.research-film.source-excerpt',
    slot: 'messages',
    lifetime: 'turn',
    source: 'host-app',
    mode: 'pushed',
    location: 'src/main/research-video/input-context.ts',
    when: 'The frozen source is shortened to fit a Research Film model request.'
  },
  {
    id: 'fixed.research-film.replay',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'packages/research-film/src/replay-case.ts',
    when: 'Research Film asks for an operation replay from frozen evidence.'
  },
  {
    id: 'fixed.research-film.screenplay',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'packages/research-film/src/screenplay.ts',
    when: 'Research Film generates a research explanation and screenplay.'
  },
  {
    id: 'fixed.research-film.animation',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'packages/research-film/src/screenplay.ts',
    when: 'Research Film generates an animation file.'
  },
  {
    id: 'fixed.research-film.review',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'packages/research-film/src/script-review.ts',
    when: 'Research Film reviews narration against the frozen session and scoring criteria.'
  },
  {
    id: 'fixed.research-film.scene-exhibits',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'packages/research-film/src/scene-adapter.ts',
    when: 'Research Film generates a narrated tour of existing scene exhibits.'
  },
  {
    id: 'fixed.research-film.scene-video',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'packages/research-film/src/scene-video.ts',
    when: 'Research Film authors the scene video timeline and narration.'
  },
  {
    id: 'fixed.research-film.scene-world',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    location: 'packages/research-film/src/scene-video.ts',
    when: 'Research Film builds scene geometry from the findings.'
  }
] satisfies readonly LocatedContextSegment[]
