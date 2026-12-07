const SKILL_IMPORT_MCP_SERVER_NAME = 'open-science-skills'
const REQUEST_SKILL_IMPORT_TOOL_NAME = 'request_skill_import'
const REQUEST_SKILL_IMPORT_TOOL_DESCRIPTION = [
  'Open the application preview for an explicit user request to import or install an external Skill.',
  'Pass github_url alone, or attachment_uri with turn_token. Never guess a source or token.',
  'The application fetches GitHub sources and imports only after user confirmation. Imported Skills become available on the next user turn after the runtime reloads.'
].join(' ')

export {
  REQUEST_SKILL_IMPORT_TOOL_DESCRIPTION,
  REQUEST_SKILL_IMPORT_TOOL_NAME,
  SKILL_IMPORT_MCP_SERVER_NAME
}
