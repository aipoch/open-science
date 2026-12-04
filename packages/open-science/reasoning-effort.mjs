// CLI and MCP share these values. Keep this list dependency-free so the CLI can start without Zod.
export const REASONING_EFFORT_VALUES = Object.freeze([
  'default',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'model:none',
  'model:minimal',
  'model:low',
  'model:medium',
  'model:high',
  'model:xhigh',
  'model:max',
  'model:ultra'
])
