import { renderSessionPlanFileInstructions } from '../../shared/agent-context/primary-system'

const SESSION_PLAN_FILE_ROOT_FIELDS = [
  'active',
  'approval',
  'lifecycle',
  'artifactVersionId',
  'revision'
] as const
const SESSION_PLAN_FILE_DOCUMENT_FIELDS = ['task_summary', 'phases', 'desired_outputs'] as const
const SESSION_PLAN_FILE_WORK_PATH = 'document.phases[].delegations[].steps[]'

// Session-stable instructions: progress changes only update the file, never this prefix.
const SESSION_PLAN_FILE_SYSTEM_PROMPT_APPEND = renderSessionPlanFileInstructions({
  rootFields: SESSION_PLAN_FILE_ROOT_FIELDS.join(', '),
  documentFields: SESSION_PLAN_FILE_DOCUMENT_FIELDS.map((field) => `document.${field}`).join(', '),
  workPath: SESSION_PLAN_FILE_WORK_PATH
})

const SESSION_PLAN_FILE_REFERENCE =
  'Plan record: session-plan/current.json under OPEN_SCIENCE_INPUT_DIR in `bash_execute` (read-only; availability does not imply approval or active execution).'

const SESSION_PLAN_FILE_UNAVAILABLE =
  'The Plan file is unavailable; earlier file contents may be stale and must not be relied on. This does not undo committed Plan changes: do not repeat generation, approval, or a status update to repair the file. Continue only from known approved requirements; report missing blockers.'

const SESSION_PLAN_FILE_CHANGED_DURING_PREPARATION =
  'The Plan changed during request preparation, so its file snapshot is unverified for this request. Read the file header and check its identity by comparing both artifactVersionId and revision with the expected identity in protected Plan context. If either differs, do not rely on that file to execute Plan work and do not repeat generation, approval, or a status update; continue only from requirements already known to be approved, and report any missing requirements.'

export {
  SESSION_PLAN_FILE_DOCUMENT_FIELDS,
  SESSION_PLAN_FILE_ROOT_FIELDS,
  SESSION_PLAN_FILE_SYSTEM_PROMPT_APPEND,
  SESSION_PLAN_FILE_WORK_PATH,
  SESSION_PLAN_FILE_REFERENCE,
  SESSION_PLAN_FILE_UNAVAILABLE,
  SESSION_PLAN_FILE_CHANGED_DURING_PREPARATION
}
