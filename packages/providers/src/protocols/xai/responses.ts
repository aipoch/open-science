type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export const sanitizeXaiResponsesRequest = (body: Json): Json => {
  const sanitized = Object.fromEntries(
    Object.entries(body).filter(
      ([key, value]) =>
        value !== null &&
        key !== 'prompt_cache_retention' &&
        key !== 'safety_identifier' &&
        key !== 'external_web_access'
    )
  )
  if (Array.isArray(sanitized.additional_tools)) {
    sanitized.tools = [
      ...(Array.isArray(sanitized.tools) ? sanitized.tools : []),
      ...sanitized.additional_tools
    ]
    delete sanitized.additional_tools
  }
  if (Array.isArray(sanitized.tools)) {
    const forcesWebSearch =
      isObject(sanitized.tool_choice) && sanitized.tool_choice.type === 'web_search'
    sanitized.tools = sanitized.tools.flatMap((tool: unknown) => {
      if (
        !isObject(tool) ||
        tool.type !== 'web_search' ||
        !Object.hasOwn(tool, 'external_web_access')
      ) {
        return [tool]
      }
      const { external_web_access: externalWebAccess, ...nativeTool } = tool
      // xAI offers live search only. Explicitly selected cached search must fail upstream.
      if (externalWebAccess === false) return forcesWebSearch ? [tool] : []
      return [nativeTool]
    })
  }
  if (Array.isArray(sanitized.input)) {
    sanitized.input = sanitized.input.map((item: unknown) => {
      if (
        !isObject(item) ||
        item.type !== 'reasoning' ||
        item.content !== null ||
        typeof item.encrypted_content !== 'string' ||
        item.encrypted_content.length === 0
      ) {
        return item
      }
      // Codex adds this null on replay. xAI requires the original encrypted reasoning item shape.
      const nativeItem = { ...item }
      delete nativeItem.content
      return nativeItem
    })
  }
  return sanitized
}
