// CLI 与 MCP 共用档位列表。CLI 启动时可以直接读取它，无需加载 Zod。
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
