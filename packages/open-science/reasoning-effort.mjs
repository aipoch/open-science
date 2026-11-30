import { z } from 'zod'

// SDK 独立发布，接受与桌面端一致的相对档位和模型精确档位。
export const reasoningEffortSchema = z.enum([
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
