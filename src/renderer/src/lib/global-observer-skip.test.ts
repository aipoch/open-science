// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'

import { observedMutations } from './global-observer-skip'

const record = async (mutate: () => void): Promise<MutationRecord[]> => {
  const records: MutationRecord[] = []
  const observer = new MutationObserver((mutations) => records.push(...mutations))
  observer.observe(document.body, { childList: true, subtree: true, attributes: true })
  mutate()
  await Promise.resolve()
  observer.disconnect()
  return records
}

afterEach(() => {
  document.body.replaceChildren()
})

describe('observedMutations', () => {
  it('drops row churn inside a skipped subtree and keeps everything else', async () => {
    const list = document.createElement('div')
    list.setAttribute('data-global-observer-skip', '')
    const outside = document.createElement('section')
    document.body.append(list, outside)

    const records = await record(() => {
      const row = document.createElement('div')
      list.append(row)
      row.append(document.createElement('pre'))
      row.setAttribute('data-state', 'open')
      outside.append(document.createElement('div'))
    })

    expect(records).toHaveLength(4)
    expect(observedMutations(records).map((mutation) => mutation.target)).toEqual([outside])
  })

  it('still reports removal of the skipped container itself', async () => {
    const list = document.createElement('div')
    list.setAttribute('data-global-observer-skip', '')
    document.body.append(list)

    const records = await record(() => list.remove())

    expect(observedMutations(records)).toEqual(records)
  })
})
