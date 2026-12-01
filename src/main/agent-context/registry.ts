// Registry of model-facing text centralized in the shared Agent Context directory.

import {
  AGENT_BEHAVIOR_SYSTEM_PROMPT_APPEND,
  ARTIFACT_FILE_SYSTEM_PROMPT_APPEND,
  AUTHORIZED_DIRECTORIES_PROMPT,
  IMAGE_TOOL_GUIDANCE,
  LARGE_DATA_FILE_SYSTEM_PROMPT_APPEND,
  NOTEBOOK_SYSTEM_PROMPT_APPEND,
  REMOTE_COMPUTE_AWARENESS_SYSTEM_PROMPT_APPEND,
  SESSION_PLAN_SYSTEM_PROMPT_APPEND,
  SKILL_IMPORT_SYSTEM_PROMPT_APPEND,
  TURN_CONTINUITY_SYSTEM_PROMPT_APPEND,
  renderProjectAgentContext,
  renderSessionPlanFileInstructions,
  renderShellRuntimeInstructions,
  renderShellRuntimeSessionInstruction,
  renderSpecialistIdentity,
  renderUserSkillDirectories
} from '../../shared/agent-context/primary-system'

/** Where the segment lands in the provider request after framework adaptation. */
export type ContextSlot = 'instructions' | 'messages' | 'tools' | 'tool-results' | 'side-channel'

/** How often the fact changes. Determines where it may live and when it is re-sent. */
export type ContextLifetime = 'static' | 'session' | 'turn' | 'event'

/** Who authors the fact, which also decides whether it is an instruction or data. */
export type ContextSource = 'harness' | 'host-app' | 'user' | 'tool' | 'environment' | 'model'

/** How the fact reaches the model. */
export type ContextMode = 'pushed' | 'on-demand'

export type ContextSegment = Readonly<{
  id: string
  slot: ContextSlot | readonly [ContextSlot, ContextSlot, ...ContextSlot[]]
  lifetime: ContextLifetime
  source: ContextSource
  mode: ContextMode
  /** One sentence describing when the segment is included. */
  when: string
  content: string | ((...args: never[]) => string)
}>

const SESSION_INSTRUCTION_SLOTS = Object.freeze(['instructions', 'messages'] as const)

export const CONTEXT_SEGMENTS: readonly ContextSegment[] = Object.freeze([
  {
    id: 'primary.system.agent-behavior',
    slot: SESSION_INSTRUCTION_SLOTS,
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'Every primary session, independent of tooling.',
    content: AGENT_BEHAVIOR_SYSTEM_PROMPT_APPEND
  },
  {
    id: 'primary.system.authorized-directories-rule',
    slot: SESSION_INSTRUCTION_SLOTS,
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'Included as part of the primary Agent behavior instructions.',
    content: AUTHORIZED_DIRECTORIES_PROMPT
  },
  {
    id: 'primary.system.turn-continuity',
    slot: SESSION_INSTRUCTION_SLOTS,
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'Every primary session, independent of tooling.',
    content: TURN_CONTINUITY_SYSTEM_PROMPT_APPEND
  },
  {
    id: 'primary.system.large-file',
    slot: SESSION_INSTRUCTION_SLOTS,
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'Every primary session, independent of tooling.',
    content: LARGE_DATA_FILE_SYSTEM_PROMPT_APPEND
  },
  {
    id: 'primary.system.remote-compute',
    slot: SESSION_INSTRUCTION_SLOTS,
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'Every primary session, whether or not a Compute Host is configured.',
    content: REMOTE_COMPUTE_AWARENESS_SYSTEM_PROMPT_APPEND
  },
  {
    id: 'primary.system.artifact',
    slot: SESSION_INSTRUCTION_SLOTS,
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'Primary session tooling includes artifacts.',
    content: ARTIFACT_FILE_SYSTEM_PROMPT_APPEND
  },
  {
    id: 'primary.system.notebook',
    slot: SESSION_INSTRUCTION_SLOTS,
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'Primary session tooling includes Notebook tools.',
    content: NOTEBOOK_SYSTEM_PROMPT_APPEND
  },
  {
    id: 'primary.system.image-tools',
    slot: ['instructions', 'messages', 'tools'],
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'Primary sessions with image tools receive this guidance and the generate_image tool description includes the same text.',
    content: IMAGE_TOOL_GUIDANCE
  },
  {
    id: 'primary.system.skill-import',
    slot: SESSION_INSTRUCTION_SLOTS,
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'Primary session tooling includes the Skill import action.',
    content: SKILL_IMPORT_SYSTEM_PROMPT_APPEND
  },
  {
    id: 'primary.system.session-plan',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'The built-in Agent, Codex, CodeBuddy, and OpenCode receive these instructions when a primary session has a Plan service.',
    content: SESSION_PLAN_SYSTEM_PROMPT_APPEND
  },
  {
    id: 'primary.system.plan-file',
    slot: 'instructions',
    lifetime: 'static',
    source: 'host-app',
    mode: 'pushed',
    when: 'The built-in Agent, Codex, CodeBuddy, and OpenCode receive these instructions when a primary session has a Plan service, Notebook tools, and an Artifact data root.',
    content: renderSessionPlanFileInstructions
  },
  {
    id: 'primary.system.shell-runtime',
    slot: SESSION_INSTRUCTION_SLOTS,
    lifetime: 'session',
    source: 'host-app',
    mode: 'pushed',
    when: 'Primary session with notebook tools and a resolved shell runtime contract.',
    content: renderShellRuntimeInstructions
  },
  {
    id: 'framework.shell.runtime',
    slot: SESSION_INSTRUCTION_SLOTS,
    lifetime: 'session',
    source: 'host-app',
    mode: 'pushed',
    when: 'Primary Notebook session setup includes the instructions for the resolved Shell binding.',
    content: renderShellRuntimeSessionInstruction
  },
  {
    id: 'primary.system.project-agent-context',
    slot: SESSION_INSTRUCTION_SLOTS,
    lifetime: 'session',
    source: 'host-app',
    mode: 'pushed',
    when: 'The project supplies non-empty Agent Context.',
    content: renderProjectAgentContext
  },
  {
    id: 'primary.system.specialist-identity',
    slot: SESSION_INSTRUCTION_SLOTS,
    lifetime: 'session',
    source: 'host-app',
    mode: 'pushed',
    when: 'An enabled, bound Specialist with a non-empty system prompt is sent in Claude Code session instruction appends and prefixed to each outgoing prompt on other frameworks.',
    content: renderSpecialistIdentity
  },
  {
    id: 'primary.system.user-skill-directories',
    slot: 'instructions',
    lifetime: 'session',
    source: 'host-app',
    mode: 'pushed',
    when: 'Claude Code, Codex, CodeBuddy, and OpenCode receive these instructions when backend resolution includes Skill and connector context.',
    content: renderUserSkillDirectories
  }
])
