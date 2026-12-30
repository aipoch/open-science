// @vitest-environment jsdom
import { noteText } from '@/components/source-editor/test-helpers'
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import type { PreviewFileItem } from '@/stores/preview-workbench-store'
import { JsonPreviewBody } from './JsonPreview'

const item: PreviewFileItem = {
  id: 'json-file',
  sessionId: 'session-1',
  type: 'file',
  title: 'data.json',
  name: 'data.json',
  path: '/workspace/data.json',
  format: 'json'
}

const renderJson = (content: string, truncated = false): HTMLElement =>
  render(
    <JsonPreviewBody
      item={item}
      state={{
        status: 'ready',
        preview: { content, encoding: 'utf8', size: content.length, truncated },
        pagination: {
          pageNumber: 1,
          hasPrevious: false,
          hasNext: truncated,
          previousPage: () => undefined,
          nextPage: () => undefined
        }
      }}
    />
  ).container

const sourceText = async (container: HTMLElement): Promise<string> => {
  await waitFor(() =>
    expect(container.querySelector('.cm-content[aria-readonly="true"]')).toBeTruthy()
  )
  return noteText(container.querySelector<HTMLElement>('.cm-content')!)
}

afterEach(cleanup)

describe('JSON source fidelity', () => {
  it.each([
    ['unsafe integer', '{"id":9007199254740993}', '9007199254740993'],
    ['overflowing exponent', '{"value":1e400}', '1e400'],
    ['duplicate property', '{"sample":"first","sample":"second"}', '"first"']
  ])('preserves the original %s in the visible source', async (_name, content, value) => {
    expect(await sourceText(renderJson(content))).toContain(value)
  })

  it('does not diagnose valid deeply nested JSON as a syntax error', async () => {
    const content = '['.repeat(10_000) + '0' + ']'.repeat(10_000)
    expect(() => JSON.parse(content)).not.toThrow()
    const container = renderJson(content)
    expect(await sourceText(container)).toBe(content)
    expect(container.textContent).not.toContain('Invalid JSON')
  })

  it('retains syntax diagnostics and the source of invalid JSON', async () => {
    const content = '{"sample":}'
    const container = renderJson(content)
    expect(container.textContent).toContain('Invalid JSON')
    expect(await sourceText(container)).toBe(content)
  })

  it('preserves safe values and arrays', async () => {
    const content = '{"id":42,"values":[1,2,3]}'
    expect(JSON.parse(await sourceText(renderJson(content)))).toEqual(JSON.parse(content))
  })

  it('leaves incomplete pages unparsed', async () => {
    const content = '{"id":9007199254740993'
    const container = renderJson(content, true)
    expect(await sourceText(container)).toBe(content)
    expect(container.textContent).not.toContain('Invalid JSON')
  })
})
