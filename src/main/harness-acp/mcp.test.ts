import { describe, expect, it } from 'vitest'
import { collectToolArgumentIssues } from './mcp'

describe('collectToolArgumentIssues', () => {
  it('keeps reporting missing required fields by schema-owned path', () => {
    const schema = {
      type: 'object',
      properties: { value: { type: 'integer' } },
      required: ['value'],
      additionalProperties: false
    }
    expect(collectToolArgumentIssues(schema, {})).toEqual([
      { path: '$.value', expected: 'required field' }
    ])
    expect(collectToolArgumentIssues(schema, { private: 'do-not-reflect-this' })).toEqual([
      { path: '$.value', expected: 'required field' },
      { path: '$', expected: 'only fields defined by the tool schema' }
    ])
  })

  it('reports nested missing fields without reflecting input values', () => {
    const schema = {
      type: 'object',
      properties: {
        value: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }
      },
      required: ['value']
    }
    expect(
      collectToolArgumentIssues(schema, { value: { private: 'do-not-reflect-this' } })
    ).toEqual([{ path: '$.value.name', expected: 'required field' }])
  })

  it('names the expected schema type for type mismatches', () => {
    const schema = {
      type: 'object',
      properties: { groups: { type: 'array' }, note: { type: ['string', 'null'] } },
      required: ['groups', 'note']
    }
    expect(collectToolArgumentIssues(schema, { groups: 'do-not-reflect-this', note: 7 })).toEqual([
      { path: '$.groups', expected: 'array' },
      { path: '$.note', expected: 'string or null' }
    ])
  })

  it('lists schema-owned values for enum and const violations', () => {
    const schema = {
      type: 'object',
      properties: { kind: { enum: ['close', 'reschedule'] }, fixed: { const: 'close' } },
      required: ['kind', 'fixed']
    }
    expect(collectToolArgumentIssues(schema, { kind: 'delete', fixed: 'reschedule' })).toEqual([
      { path: '$.kind', expected: 'one of "close", "reschedule"' },
      { path: '$.fixed', expected: 'the value "close"' }
    ])
  })

  it('reports unexpected fields without echoing their names or values', () => {
    const schema = {
      type: 'object',
      properties: { value: { type: 'integer' } },
      required: ['value'],
      additionalProperties: false
    }
    const issues = collectToolArgumentIssues(schema, {
      value: 1,
      sneakyField: 'do-not-reflect-this'
    })
    expect(issues).toEqual([{ path: '$', expected: 'only fields defined by the tool schema' }])
    expect(JSON.stringify(issues)).not.toContain('sneakyField')
    expect(JSON.stringify(issues)).not.toContain('do-not-reflect-this')
  })

  it('names host-supplied fields from the schema instead of treating them as unexpected', () => {
    const schema = {
      type: 'object',
      properties: { scheduleId: { type: 'string' } },
      required: ['scheduleId'],
      additionalProperties: false
    }
    const issues = collectToolArgumentIssues(
      schema,
      {
        scheduleId: 's-1',
        turnRef: 'do-not-reflect-this',
        requestId: 'do-not-reflect-either'
      },
      ['turnRef', 'requestId']
    )
    expect(issues).toEqual([
      { path: '$.turnRef', expected: 'to be omitted (the host supplies it automatically)' },
      { path: '$.requestId', expected: 'to be omitted (the host supplies it automatically)' }
    ])
  })

  it('reports non-object arguments at the root', () => {
    const schema = {
      type: 'object',
      properties: { value: { type: 'integer' } },
      required: ['value']
    }
    expect(collectToolArgumentIssues(schema, '{"value":1}')).toEqual([
      { path: '$', expected: 'a JSON object of tool arguments' }
    ])
    expect(collectToolArgumentIssues(schema, ['value'])).toEqual([
      { path: '$', expected: 'a JSON object of tool arguments' }
    ])
  })

  it('walks array items to the offending element', () => {
    const schema = {
      type: 'object',
      properties: { nodes: { type: 'array', items: { type: 'string' } } },
      required: ['nodes']
    }
    expect(collectToolArgumentIssues(schema, { nodes: ['ok', 5] })).toEqual([
      { path: '$.nodes[1]', expected: 'string' }
    ])
  })

  it('leaves undiagnosable violations to the generic fallback', () => {
    const schema = {
      type: 'object',
      properties: { code: { type: 'string', pattern: '^[a-z]+$' } },
      required: ['code']
    }
    expect(collectToolArgumentIssues(schema, { code: '123' })).toEqual([])
  })

  it('caps diagnostics at eight issues', () => {
    const properties = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [`f${index}`, { type: 'string' }])
    )
    const schema = {
      type: 'object',
      properties,
      required: Object.keys(properties),
      additionalProperties: false
    }
    const issues = collectToolArgumentIssues(schema, { junk: 'do-not-reflect-this' })
    expect(issues).toHaveLength(8)
    expect(issues.every(({ expected }) => expected === 'required field')).toBe(true)
  })
})
