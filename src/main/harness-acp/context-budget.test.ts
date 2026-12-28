import { describe, expect, it } from 'vitest'
import type { AgentMessage, ContentBlock, ModelRequest } from '@aipoch/agent-harness'

import { createContextMeter, createToolResultClearing } from './agent'

const request = (id: string, messages: AgentMessage[]): ModelRequest => ({
  requestId: id,
  instructions: 'x'.repeat(40_000),
  tools: [],
  messages,
  maxOutputTokens: 1024
})
const user = (id: string, text: string): AgentMessage => ({
  id,
  role: 'user',
  content: [{ type: 'text', text }]
})
const exchange = (index: number, size: number): AgentMessage[] => [
  {
    id: `a${index}`,
    role: 'assistant',
    content: [],
    calls: [{ id: `c${index}`, name: 'tool', arguments: {} }]
  },
  {
    id: `t${index}`,
    role: 'tool',
    invocationId: `a${index}/c${index}`,
    content: [{ type: 'text', text: 'r'.repeat(size) }]
  }
]

const png = (width: number, height: number, bytes = 33): ContentBlock => {
  const data = Buffer.alloc(bytes)
  data.write('89504e470d0a1a0a0000000d49484452', 'hex')
  data.writeUInt32BE(width, 16)
  data.writeUInt32BE(height, 20)
  return {
    type: 'image',
    mimeType: 'image/png',
    source: 'data:image/png;base64,' + data.toString('base64')
  }
}

describe('context meter', () => {
  it('admits eight inline images under the 650K first-turn budget regardless of encoded size', () => {
    const meter = createContextMeter()
    const prompt = user('u1', 'compare all images')
    prompt.content.push(...Array(8).fill(png(1024, 1024, 460_800)))
    const first = request('r1', [prompt])
    expect(meter.measure(first)).toBeLessThan(650_000)
    const small = { ...prompt, content: [prompt.content[0], ...Array(8).fill(png(1024, 1024))] }
    expect(meter.measure(first)).toBe(meter.measure(request('r2', [small])))
    expect(meter.messageTokens(prompt)).toBe(meter.messageTokens(small))
  })

  it('keeps extreme raster dimensions over budget without invalidating the measurement', () => {
    const meter = createContextMeter()
    const webp = Buffer.alloc(30)
    webp.write('RIFF')
    webp.write('WEBPVP8X', 8)
    webp.fill(0xff, 24, 30)
    const prompt = user('u', 'compare images')
    prompt.content.push(png(0xffffffff, 0xffffffff), png(0xffffffff, 0xffffffff), {
      type: 'image',
      mimeType: 'image/webp',
      source: 'data:image/webp;base64,' + webp.toString('base64')
    })
    const first = request('r1', [prompt])
    for (const tokens of [
      meter.messageTokens(prompt),
      meter.measure(first),
      meter.measureForCompaction(first, 650_000)
    ]) {
      expect(Number.isSafeInteger(tokens)).toBe(true)
      expect(tokens).toBeGreaterThan(650_000)
      expect(tokens).toBeLessThan(49_000_000) // Three capped images plus text.
    }
  })

  it('reuses mixed usage only for an identical prefix and keeps text pricing independent', () => {
    const meter = createContextMeter()
    const first = request('r1', [{ ...user('u', ''), content: [png(512, 512)] }])
    const text = request('text', [user('t', 'hello')])
    const before = meter.measure(text)
    meter.admitted(first)
    meter.reported('r1', { inputTokens: 20_000, outputTokens: 10 })
    expect(meter.measure(first)).toBe(20_000)
    expect(meter.measure(text)).toBe(before)
    const edited = { ...first.messages[0], content: [png(512, 512, 34)] }
    expect(meter.measure(request('edited', [edited]))).toBeLessThan(11_000)
    const appended = (image: ContentBlock): number =>
      meter.measure(request('next', [...first.messages, { ...user('v', ''), content: [image] }]))
    expect(appended(png(1025, 1024)) - appended(png(512, 512))).toBe(800)
    expect(appended(png(0, 0)) - appended(png(512, 512))).toBe(2144)
  })

  it('reuses the reported prefix and estimates only appended messages conservatively', () => {
    const meter = createContextMeter()
    const first = request('r1', [user('u1', 'hello')])
    meter.admitted(first)
    meter.reported('r1', { inputTokens: 10_000, outputTokens: 10 })

    const appended = 'y'.repeat(8_000)
    const next = request('r2', [...first.messages, user('u2', appended)])
    const delta = meter.measure(next) - 10_000
    const deltaBytes = Buffer.byteLength(JSON.stringify(next.messages[1]))
    expect(delta).toBeGreaterThan(Math.ceil(deltaBytes / 4))

    // A changed prefix cannot reuse the report and falls back to the calibrated whole estimate.
    const changed = request('r3', [user('u1', 'edited'), next.messages[1]])
    expect(meter.measure(changed)).toBeLessThan(meter.measure(next))
  })

  it('ignores implausible usage and prices an overflow rejection above the window', () => {
    const meter = createContextMeter()
    const rejected = request('r1', [user('u1', 'z'.repeat(80_000))])
    meter.admitted(rejected)
    meter.reported('r1', { inputTokens: 100, outputTokens: 1 })
    expect(meter.measure(rejected)).toBeGreaterThan(20_000)

    meter.admitted(rejected)
    meter.overflowed(16_000)
    expect(meter.measure(rejected)).toBeGreaterThan(16_000)
    expect(meter.measure(request('r2', [user('u1', 'short')]))).toBeLessThan(16_000 * 0.9)
  })

  it('remembers a mixed overflow without inflating unrelated text', () => {
    const meter = createContextMeter()
    const text = request('text', [user('t', 'hello')])
    const before = meter.measure(text)
    const rejected = request('r1', [{ ...user('u', ''), content: [png(512, 512)] }])
    meter.admitted(rejected)
    meter.overflowed(100_000)
    expect(meter.measure(rejected)).toBeGreaterThan(100_000)
    expect(meter.measure(text)).toBe(before)
  })

  it('rechecks the conversation parameter bytes when a summary override is rejected', () => {
    const meter = createContextMeter(32 * 1024 * 1024)
    const summary = request('summary', [user('u', 'summarize')])
    expect(() => meter.summarizing(summary, 100)).not.toThrow()
    expect(() => meter.summarizing(summary)).toThrow('Summary exceeds the request byte budget')
  })

  it('prices a rejected compaction summary after the main request was reported', () => {
    const meter = createContextMeter()
    meter.admitted(request('r1', [user('u1', 'hello')]))
    meter.reported('r1', { inputTokens: 10_000, outputTokens: 10 })

    const summary = request('s1', [user('u1', 'hello'), user('u2', 'summarize')])
    expect(meter.measure(summary)).toBeLessThan(16_000)
    meter.summarizing(summary)
    meter.overflowed(16_000)
    expect(meter.measure(summary)).toBeGreaterThan(16_000)
  })
})

describe('tool result clearing', () => {
  it('keeps recent results, clears older large ones by reference, and stays cleared', () => {
    const meter = createContextMeter()
    const messages = [
      user('u', 'go'),
      ...Array.from({ length: 10 }, (_, i) => exchange(i, 8_000)).flat()
    ]
    meter.admitted(request('r', messages))
    const clearing = createToolResultClearing(40_000, meter)

    expect(clearing.project(messages, true)[2].content).toEqual([
      { type: 'text', text: expect.stringContaining('read_tool_result') }
    ])
    expect(clearing.project(messages.slice(0, 3))[2]).toBe(messages[2])

    const view = clearing.project(messages)
    const results = view.filter((message) => message.role === 'tool')
    const cleared = results.filter((message) =>
      JSON.stringify(message.content).includes('read_tool_result')
    )
    expect(cleared.length).toBeGreaterThan(0)
    expect(results.slice(-6).every((message) => !cleared.includes(message))).toBe(true)
    expect(JSON.stringify(cleared[0].content)).toContain('invocationId=\\"a0/c0\\"')
    expect(messages[2].content[0]).toEqual({ type: 'text', text: 'r'.repeat(8_000) })

    // A later, smaller history keeps the earlier batch cleared so the projected prefix is stable.
    const again = clearing.project(messages.slice(0, 5))
    expect(JSON.stringify(again[2].content)).toContain('read_tool_result')
  })

  it('keeps old results that contain media, which read_tool_result cannot return', () => {
    const meter = createContextMeter()
    const exchanges = Array.from({ length: 10 }, (_, i) => exchange(i, 8_000))
    exchanges[0][1].content.push({
      type: 'image',
      mimeType: 'image/png',
      source: 'data:image/png;base64,AA=='
    })
    const messages = [user('u', 'go'), ...exchanges.flat()]
    meter.admitted(request('r', messages))

    const view = createToolResultClearing(40_000, meter).project(messages)

    expect(view[2]).toBe(messages[2])
    expect(JSON.stringify(view[4].content)).toContain('read_tool_result')
  })
})
