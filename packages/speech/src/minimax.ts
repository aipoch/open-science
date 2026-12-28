export function miniMaxBody(
  model: string,
  voice: string | undefined,
  text: string
): Record<string, unknown> {
  return {
    model,
    text,
    stream: false,
    voice_setting: { voice_id: voice },
    audio_setting: { sample_rate: 24000, format: 'wav', channel: 1 },
    output_format: 'hex',
    language_boost: 'auto'
  }
}

// T2A can return an application error with HTTP 200. Never forward the raw message or payload.
export function miniMaxWav(bytes: Uint8Array): Uint8Array {
  let result: {
    base_resp?: { status_code?: number }
    data?: { audio?: unknown; status?: number }
  } | null
  try {
    result = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new Error('Invalid MiniMax audio response')
  }
  switch (result?.base_resp?.status_code) {
    case 0:
      break
    case 1001:
      throw new Error('Remote speech request timed out')
    case 1004:
    case 2049:
      throw new Error('Remote speech API key rejected')
    case 1002:
    case 1045:
      throw new Error('Remote speech rate limited')
    case 1008:
    case 2053:
      throw new Error('Remote speech quota exceeded')
    case 2013:
    case 20132:
    case 2014:
    case 2022:
      throw new Error('Remote speech configuration rejected')
    default:
      throw new Error('Remote speech request failed')
  }
  const data = result.data
  const hex = data?.audio
  if (
    (data?.status !== undefined && data.status !== 2) ||
    typeof hex !== 'string' ||
    !hex.length ||
    hex.length % 2 ||
    /[^0-9a-f]/i.test(hex)
  ) {
    throw new Error('Invalid MiniMax audio response')
  }
  return Buffer.from(hex, 'hex')
}
