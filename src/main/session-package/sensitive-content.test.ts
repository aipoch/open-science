import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import {
  buildSensitiveContentEvidence,
  findSensitivePackageText,
  isPrivatePackageField,
  isPrivatePackageValue,
  PackageTextScanner
} from './sensitive-content'

describe('CLI help in notebook output', () => {
  const help =
    'OPTIONS\n      --token=<value>    Token used for lookup; falls back to the stored token'
  const execution = (text: string): string => JSON.stringify({ outputs: [{ text, type: 'text' }] })

  it('keeps nested help and later assignments distinct beyond the stream overlap', () => {
    const rows = 'Options:\n' + '    --token=<value>  Lookup token\n'.repeat(1000)
    for (const suffix of ['', 'password=Y6wV3qP9bR2sT8nD']) {
      const text = JSON.stringify({ content: execution(rows + suffix) })
      expect(Boolean(findSensitivePackageText(text))).toBe(Boolean(suffix))
      for (const size of [4096, 65536]) {
        const scanner = new PackageTextScanner()
        for (let i = 0; i < text.length; i += size) scanner.write(text.slice(i, i + size))
        expect(Boolean(scanner.finish()), 'chunk size ' + size).toBe(Boolean(suffix))
      }
    }
  })

  it.each([
    [help, false],
    [execution(help), false],
    [execution(help.replace('OPTIONS', 'OPTIONS\\')), false],
    [JSON.stringify({ content: execution(help + '\n' + help) }), false],
    [execution('Options:\n  -p, --password <PASSWORD>\tSet the password'), false],
    [
      JSON.stringify({
        content: execution('Options:\n  -p, --password <PASSWORD>\tSet the password')
      }),
      false
    ],
    [
      JSON.stringify({
        content: execution('Options:\n  -p, --password <PASSWORD>\\tSet the password')
      }),
      false
    ],
    ['Options:\n  --api-key=<api-key>  Use this key', false],
    ['run --token=<value>  now', false],
    ['--token=<value>\\tsuffix', false],
    [execution(help.replace('<value>', 'Y6wV3qP9bR2sT8nD')), true],
    [execution(help.replace('<value>', '<value>suffix')), false],
    [execution(help + '\npassword=Y6wV3qP9bR2sT8nD'), true]
  ] as const)('checks the option value in plain and serialized help: %s', (text, blocked) => {
    expect(Boolean(findSensitivePackageText(text))).toBe(blocked)
    for (let split = 0; split <= text.length; split++) {
      const scanner = new PackageTextScanner()
      scanner.write(text.slice(0, split))
      scanner.write(text.slice(split))
      expect(Boolean(scanner.finish()), `split ${split}`).toBe(blocked)
    }
  })
})

describe('streamed JSON string decoding', () => {
  it('falls back to the raw scan when a retained window starts in an escape', () => {
    const text = JSON.stringify({
      result: '\\\\'.repeat(8190) + 'password=Y6wV3qP9bR2sT8nD'
    })
    const scanner = new PackageTextScanner()

    for (let offset = 0; offset < text.length; offset += 4096)
      scanner.write(text.slice(offset, offset + 4096))

    expect(scanner.finish()).toBeDefined()
  })
})

describe('quoted punctuation in parser diagnostics', () => {
  const diagnostic = "SyntaxError: Unexpected token ':' while parsing 'LDHA'"

  it.each([
    diagnostic,
    "SyntaxError: Unexpected token '=' while parsing 'LDHA'",
    'SyntaxError: Unexpected token ":" while parsing "LDHA"',
    ...Array.from({ length: 4 }, (_, depth) => {
      let text = JSON.stringify([
        "SyntaxError: Unexpected token ':'",
        "Let's inspect protein_annotation",
        'const r = await host.mcp("protein_annotation", "hpa_tissue_expression_summary", { gene: "LDHA" });'
      ])
      for (let layer = 0; layer < depth; layer++) text = JSON.stringify({ result: text })
      return text
    })
  ])('does not interpret a quoted colon as an assignment: %s', (text) => {
    expect(findSensitivePackageText(text)).toBeUndefined()
    for (let split = 0; split <= text.length; split++) {
      const scanner = new PackageTextScanner()
      scanner.write(text.slice(0, split))
      scanner.write(text.slice(split))
      expect(scanner.finish(), `split ${split}`).toBeUndefined()
    }
  })

  it.each([
    "'token': 'Y6wV3qP9bR2sT8nD'",
    '"token": "Y6wV3qP9bR2sT8nD"',
    "token':Y6wV3qP9bR2sT8nD",
    `${diagnostic}\ntoken=Y6wV3qP9bR2sT8nD`,
    `${diagnostic}\n'password': 'Y6wV3qP9bR2sT8nD'`
  ])('continues scanning actual assignments: %s', (text) => {
    expect(findSensitivePackageText(text)).toBeDefined()
    for (let split = 0; split <= text.length; split++) {
      const scanner = new PackageTextScanner()
      scanner.write(text.slice(0, split))
      scanner.write(text.slice(split))
      expect(scanner.finish(), `split ${split}`).toBeDefined()
    }
  })

  it('preserves diagnostic handling at every retained-overlap alignment', () => {
    for (let shift = -5; shift <= 1; shift++) {
      const text =
        ' '.repeat(65536 - 8192 - diagnostic.indexOf('token') + shift) +
        diagnostic +
        ' '.repeat(8192)
      const scanner = new PackageTextScanner()
      scanner.write(text.slice(0, 65536))
      scanner.write(text.slice(65536))
      expect(scanner.finish(), `overlap shift ${shift}`).toBeUndefined()
    }
  })
})

describe('package text policy', () => {
  it.each([
    'credentials',
    'authentication',
    'authorization',
    'cookie',
    'apiKey',
    'x-api-key',
    'x-amz-security-token'
  ])('accepts boolean members at the credential position %s', (key) => {
    for (const value of ['true', 'false']) {
      for (const text of [
        `{"${key}":${value}}`,
        `{"nested":[{"${key}" : ${value},"result":"ok"}]}`,
        `{\n "${key}"\t:\r\n ${value} \t\r\n}`,
        `{"${key}":${value}}\n{"${key}":${value},"result":"ok"}\n`
      ]) {
        expect(findSensitivePackageText(text), text).toBeUndefined()
        for (let end = 1; end < text.length; end++)
          expect(
            findSensitivePackageText(text.slice(0, end), false),
            `prefix ${end}: ${text}`
          ).toBeUndefined()
      }
    }
    for (const text of [
      `{"${key}":"Y6wV3qP9bR2sT8nD"}`,
      `${key}=Y6wV3qP9bR2sT8nD`,
      `--${key} Y6wV3qP9bR2sT8nD`,
      `{"${key}":true,"password":"Y6wV3qP9bR2sT8nD"}`,
      `{"${key}":false}\npassword=Y6wV3qP9bR2sT8nD`,
      `{"${key}":false,"note":"Bearer synthetic-V5jH9nK4pL8xQ3rs"}`
    ])
      expect(findSensitivePackageText(text), text).toBeDefined()
  })

  it.each([
    '{"noCredentials":true}',
    '{"noCredentials":false,"result":"ok"}',
    '{"metadata":{"noCredentials":true},"result":"ok"}',
    '{"noCredentials":true}\n{"noCredentials":false}\n'
  ])('does not classify boolean research metadata as a credential: %s', (text) => {
    expect(findSensitivePackageText(text)).toBeUndefined()
  })
  it.each(['true', 'false'])('defers incomplete boolean metadata %s', (value) => {
    const text = `{"credentials":${value},"result":"ok"}`
    for (let length = 1; length < text.length; length++)
      expect(
        findSensitivePackageText(text.slice(0, length), false),
        `prefix length ${length}`
      ).toBeUndefined()
    expect(findSensitivePackageText(text)).toBeUndefined()
  })
  it.each([
    '{"credentials":"Y6wV3qP9bR2sT8nD"}',
    '{"credentials":true,"apiKey":"Y6wV3qP9bR2sT8nD"}',
    '{"credentials":true}\n{"apiKey":"Y6wV3qP9bR2sT8nD"}\n'
  ])('still blocks credentials alongside or in place of boolean metadata: %s', (text) => {
    expect(findSensitivePackageText(text)).toBeDefined()
  })
  it.each([
    'Authorization: Bearer [redacted]',
    '--authorization Bearer [redacted]',
    '{"authorization":"\\u005bredacted]"}',
    'password=[redacted]',
    '{"password":""}',
    "password = ''",
    'https://example.org/?token=',
    'https://example.org/?token=%5Bredacted%5D',
    'https://[example]',
    'file:///tmp/results.csv',
    '{"inputTokens":"1024"}',
    '{"estimatedTokens":71862,"difference":16335}',
    '{"tokens":0,"estimated":true}',
    '{"tokens" : 88197 }',
    '{"cacheTokens":123456}',
    '{"cachedReadTokens":123456}',
    '{"cachedWriteTokens":0}',
    'one-token bluffs. A hyphenated phrase is not a command-line flag.',
    'prefix--token value is not a standalone command-line flag.',
    'café-token valeur is not a standalone command-line flag.',
    'cafe\u0301-token valeur is not a standalone command-line flag.',
    '研究-token 内容 is not a standalone command-line flag.',
    'naïve--token example is not a standalone command-line flag.'
  ])('accepts empty, redacted or noncredential text: %s', (value) => {
    expect(findSensitivePackageText(value)).toBeUndefined()
  })
  it.each([
    'Authorization: Bearer Y6wV3qP9bR2sT8nD',
    'password:\n qV7nT9mR2kL4wP6s',
    '--token\n qV7nT9mR2kL4wP6s',
    'Bearer\n qV7nT9mR2kL4wP6s',
    'Cookie: ; session=qV7nT9mR2kL4wP6s',
    'password=Y6wV3qP9bR2sT8nD',
    '{"password":"Y6wV3qP9bR2sT8nD"}',
    'https://example.org/?token=Y6wV3qP9bR2sT8nD',
    'https://[example]/?token=Y6wV3qP9bR2sT8nD',
    'Authorization: Bearer [redacted]extra',
    'https://example.org/?key=temperature',
    '{"estimatedTokens":"ghp_syntheticprivatevalue"}',
    '{"tokens":123,"password":"Y6wV3qP9bR2sT8nD"}',
    '{"estimatedTokens":123,"tokens":"Y6wV3qP9bR2sT8nD"}',
    '{"pass\\u0077ord":"Y6wV3qP9bR2sT8nD"}',
    'curl --token Y6wV3qP9bR2sT8nD',
    'curl -token Y6wV3qP9bR2sT8nD',
    '研究：--token Y6wV3qP9bR2sT8nD',
    'https://user:Y6wV3qP9bR2sT8nD@example.org/',
    'Bearer Y6wV3qP9bR2sT8nD',
    'ghp_syntheticprivatevalue',
    'Authorization: [redacted]\npassword=Y6wV3qP9bR2sT8nD'
  ])('recognizes credentials: %s', (value) => {
    expect(findSensitivePackageText(value)).toBeDefined()
  })
  it('defers values at an unfinished chunk boundary', () => {
    expect(findSensitivePackageText('Authorization: Bearer [red', false)).toBeUndefined()
    expect(findSensitivePackageText('Authorization: Bearer [redacted]', true)).toBeUndefined()
    expect(findSensitivePackageText('Authorization: Bearer actual-value\n', false)).toBeDefined()
  })
  it('treats object-field values consistently', () => {
    expect(isPrivatePackageValue('')).toBe(false)
    expect(isPrivatePackageValue(' [redacted] ')).toBe(false)
    expect(isPrivatePackageValue('Bearer [redacted]')).toBe(false)
    expect(isPrivatePackageValue('[redacted]extra')).toBe(true)
  })
})

it.each([
  ['{"credentials":true}', false],
  ['{"credentials":false}\n{"credentials":true}\n', false],
  ['{\n "metadata": {"credentials":false}\n}', false],
  ['{"authorization":true,"cookie":false,"api-key":true}', false],
  ['{"credentials":"true"}', true],
  ['{"credentials":123}', true],
  ['{"credentials":true,"password":"Y6wV3qP9bR2sT8nD"}', true],
  ['{"password":"Y6wV3qP9bR2sT8nD","password":true}', true],
  ['{"credentials":true,"note":"password=Y6wV3qP9bR2sT8nD"}', true],
  ['{"credentials":true,"note":"ghp_syntheticprivatevalue"}', true],
  ['{"credentials":true,"note":"https://example.org/?token=true"}', true],
  ['{"credentials":true}\npassword=Y6wV3qP9bR2sT8nD', true],
  ['{"authorization":true,}', true],
  ['{"authorization":true', true],
  ['{"authorization":true} garbage', true],
  ['{"authorization":true}\n{"result":}', true]
] as const)('preserves boolean policy across every stream split: %s', (text, blocked) => {
  expect(Boolean(findSensitivePackageText(text))).toBe(blocked)
  for (let split = 0; split <= text.length; split++) {
    const scanner = new PackageTextScanner()
    scanner.write(text.slice(0, split))
    scanner.write(text.slice(split))
    expect(Boolean(scanner.finish()), `split ${split}`).toBe(blocked)
  }
})

it.each(['credentials', 'authorization', 'no-authorization', 'has-cookie', 'no-api-key'])(
  'keeps boolean %s metadata safe at every overlap alignment',
  (key) => {
    for (let shift = -key.length; shift <= 1; shift++) {
      const text =
        ' '.repeat(65536 - 8192 - 2 + shift) + `{"${key}":true,"notes":"${'a'.repeat(8192)}"}`
      expect(findSensitivePackageText(text)).toBeUndefined()
      const scanner = new PackageTextScanner()
      scanner.write(text.slice(0, 65536))
      scanner.write(text.slice(65536))
      expect(scanner.finish(), `overlap shift ${shift}`).toBeUndefined()
    }
  }
)

it.each(['true', 'false', '"true"', '"Y6wV3qP9bR2sT8nD"', '123456'])(
  'preserves the value type after an overlap-truncated key: %s',
  (value) => {
    for (const shift of [-2, 0]) {
      const prefix = ' '.repeat(65536 - 8192 - 2 + shift) + '{"credentials":'
      const text = prefix + ' '.repeat(9000) + value + '}'
      const scanner = new PackageTextScanner()
      scanner.write(text.slice(0, 65536))
      scanner.write(text.slice(65536))
      expect(Boolean(scanner.finish())).toBe(!['true', 'false'].includes(value))
    }
  }
)

it('reports the actual later credential with its original stream offset', () => {
  const prefix = '{"noCredentials":true}\n' + ' '.repeat(70000)
  const secret = '{"apiKey":"Y6wV3qP9bR2sT8nD"}\n'
  const text = prefix + secret
  const scanner = new PackageTextScanner()
  for (let start = 0; start < text.length; start += 65536)
    scanner.write(text.slice(start, start + 65536))
  const result = scanner.finish()!
  expect(result.match).toMatchObject({ rule: 'field', label: '"apiKey"' })
  expect(result.offset + result.match.offset).toBe(prefix.length + 1)
  expect(
    result.text.slice(
      result.match.valueOffset,
      result.match.valueOffset! + result.match.valueLength!
    )
  ).toBe('Y6wV3qP9bR2sT8nD')
})

it('hashes and measures the sensitive value instead of the detector span', () => {
  const text = '{"apiKey":"F7xV3pN9dL4bJ8sT"}'
  const match = findSensitivePackageText(text)
  expect(match).toMatchObject({ rule: 'field', valueLength: 'F7xV3pN9dL4bJ8sT'.length })
  expect(match).toBeDefined()
  const evidence = buildSensitiveContentEvidence(text, match!, 'records.json @0')
  expect(text.slice(match!.valueOffset, match!.valueOffset! + match!.valueLength!)).toBe(
    'F7xV3pN9dL4bJ8sT'
  )
  expect(evidence.valueLength).toBe('F7xV3pN9dL4bJ8sT'.length)
  expect(evidence.valueHash).toBe(createHash('sha256').update('F7xV3pN9dL4bJ8sT').digest('hex'))
  expect(evidence.matchLength).toBeGreaterThan(evidence.valueLength!)
})

it('locates credentials in JSON-escaped URL authorities', () => {
  const text = String.raw`https:\/\/[redacted]:F7xV3pN9dL4bJ8sT@example.org`
  const match = findSensitivePackageText(text)
  expect(match).toMatchObject({ rule: 'url', valueLength: 'F7xV3pN9dL4bJ8sT'.length })
  expect(text.slice(match!.valueOffset, match!.valueOffset! + match!.valueLength!)).toBe(
    'F7xV3pN9dL4bJ8sT'
  )
})

it.each([
  'https://example.org/#token=F7xV3pN9dL4bJ8sT',
  'https://example.org/#view?token=F7xV3pN9dL4bJ8sT'
])('scans sensitive query values in URL fragments: %s', (text) => {
  const match = findSensitivePackageText(text)
  expect(match).toMatchObject({ rule: 'url', valueLength: 'F7xV3pN9dL4bJ8sT'.length })
  expect(text.slice(match!.valueOffset, match!.valueOffset! + match!.valueLength!)).toBe(
    'F7xV3pN9dL4bJ8sT'
  )
})

it('keeps oversized detector spans within the operation contract bounds', () => {
  const text = `apiKey=${'Y6wV3qP9bR2sT8nD'.repeat(750)}`
  const match = findSensitivePackageText(text)
  expect(match).toBeDefined()
  const evidence = buildSensitiveContentEvidence(text, match!, 'objects/result.json @0')
  expect(evidence.matchLength).toBe(10_000)
  expect(evidence.valueLength).toBeUndefined()
  expect(evidence.valueHash).toMatch(/^[a-f0-9]{64}$/)
})

it('keeps matched values out of location errors', async () => {
  const { PackageSensitiveContentError } = await import('./sensitive-content')
  const error = new PackageSensitiveContentError('file?token=Y6wV3qP9bR2sT8nD', 'url')
  expect(error.message).not.toContain('Y6wV3qP9bR2sT8nD')
  expect(error.location).toContain('[redacted]')
})

it.each([
  '{"estimatedTokens":71862,"difference":16335}',
  '{"tokens":88197,"estimated":true}',
  '{"modelMaxAccessTokens":50,"quota_remaining_refresh_tokens":12}',
  '{"cacheTokens":123456,"cachedReadTokens":123456,"cachedWriteTokens":0,"contextUsedTokens":42}',
  'Authorization: Bearer [redacted]',
  '--authorization Bearer [redacted]',
  'password="\\u005bredacted]"',
  'https://example.org/?token=%5Bredacted%5D',
  'password=%5Bredacted%5D',
  'password="  [redacted]  "',
  'Authorization: Bearer   [redacted]  ',
  String.raw`{"note":"\u0042earer [redacted]"}`,
  '{"password":"  [redacted]  "}'
])('does not reject any incomplete safe prefix: %s', (value) => {
  for (let length = 1; length < value.length; length++)
    expect(
      findSensitivePackageText(value.slice(0, length), false),
      `prefix length ${length}`
    ).toBeUndefined()
  expect(findSensitivePackageText(value)).toBeUndefined()
  for (let split = 0; split <= value.length; split++) {
    const scanner = new PackageTextScanner()
    scanner.write(value.slice(0, split))
    scanner.write(value.slice(split))
    expect(scanner.finish(), `split ${split}`).toBeUndefined()
  }
})

it.each([1, 2, 3, 4])('recognizes redacted Bearer values through %i JSON layers', (depth) => {
  let text = JSON.stringify({ authorization: 'Bearer [redacted]' })
  for (let layer = 0; layer < depth; layer++) text = JSON.stringify({ result: text })
  expect(findSensitivePackageText(text)).toBeUndefined()
  for (let length = 1; length < text.length; length++)
    expect(
      findSensitivePackageText(text.slice(0, length), false),
      `prefix ${length}`
    ).toBeUndefined()

  const secret = text.replace('[redacted]', 'Y6wV3qP9bR2sT8nD')
  const match = findSensitivePackageText(secret)
  expect(match).toBeDefined()
  expect(buildSensitiveContentEvidence(secret, match!, 'records.json').context).not.toContain(
    'Y6wV3qP9bR2sT8nD'
  )
  expect(findSensitivePackageText(text + '\npassword=Y6wV3qP9bR2sT8nD')).toBeDefined()

  for (const suffix of ['suffix', '\\', '"suffix', '\\"suffix']) {
    let literal = JSON.stringify({ note: `Bearer [redacted]${suffix}` })
    for (let layer = 0; layer < depth; layer++) literal = JSON.stringify({ result: literal })
    expect(findSensitivePackageText(literal), `literal suffix ${suffix}`).toBeDefined()
  }
})

it.each([
  'Bearer [redacted]' + '\\'.repeat(7),
  'Bearer [redacted]' + '\\'.repeat(7) + 'suffix',
  JSON.stringify({ authorization: 'Bearer [redacted]\\' }),
  JSON.stringify({ note: 'Bearer [redacted]\\' }),
  JSON.stringify({ note: 'Bearer [redacted]"suffix' }),
  JSON.stringify({ result: JSON.stringify({ authorization: 'Bearer [redacted]suffix' }) })
])('does not treat literal credential suffixes as serialization: %s', (text) => {
  expect(findSensitivePackageText(text)).toBeDefined()
})

it('bounds scanning of malformed CLI quotes with long escape sequences', async () => {
  const { buildSync } = await import('esbuild')
  const { execFileSync } = await import('node:child_process')
  const { resolve } = await import('node:path')
  const bundled = buildSync({
    entryPoints: [resolve('src/main/session-package/sensitive-content.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false
  }).outputFiles[0].text
  // Exercise the real detector in a killable process: a synchronous regex can prevent a
  // Vitest timeout from firing. Include the CodeQL witness and actual credential flags.
  const probe = `${bundled}\n
const suffix = '\\\\!'.repeat(2000);
const inputs = ['-a="' + suffix + '\\n', '--password="' + suffix + '\\n', '--token "' + suffix + '"'];
process.stdout.write(JSON.stringify(inputs.map(value => Boolean(module.exports.findSensitivePackageText(value)))));
`
  expect(
    execFileSync(process.execPath, [], { input: probe, encoding: 'utf8', timeout: 5000 }).trim()
  ).toBe('[false,false,false]')
}, 15000)

it.each([
  'https://user:password@host/...',
  'http://user:password@host/...',
  '`https://user:password@host/...`',
  String.raw`https:\/\/user:password@host/...`,
  'https://%75ser:pass%77ord@host/%2E%2E%2E'
])('accepts only the canonical explanatory URL across split reads: %s', (text) => {
  expect(findSensitivePackageText(text)).toBeUndefined()
  for (let split = 1; split < text.length; split++) {
    const scanner = new PackageTextScanner()
    scanner.write(text.slice(0, split))
    scanner.write(text.slice(split))
    expect(scanner.finish(), `split ${split}`).toBeUndefined()
  }
})

it.each([
  'https://user:password@host/...extra',
  'https://user:password@host/real',
  'https://user:password@real.example/...',
  'https://user:qV7nT9mR2kL4wP6s@host/...',
  'https://actual-user:password@host/...',
  'https://user:password@host:8443/...',
  'https://user:password@host/... ?token=qV7nT9mR2kL4wP6s',
  'https://user:password@host/...?token=qV7nT9mR2kL4wP6s',
  'https://user:password@host/...#token=qV7nT9mR2kL4wP6s',
  'https://user:password@host/... Authorization: Bearer qV7nT9mR2kL4wP6s',
  'https://user:password@host/',
  'https://user:password@h'
])('still detects credentials alongside or instead of the example: %s', (text) => {
  expect(findSensitivePackageText(text)).toBeDefined()
  for (let split = 1; split < text.length; split++) {
    const scanner = new PackageTextScanner()
    scanner.write(text.slice(0, split))
    scanner.write(text.slice(split))
    expect(scanner.finish(), `split ${split}`).toBeDefined()
  }
})

describe('Python loop headers in research code', () => {
  const code = 'for token in tokens:\n    groups.setdefault(find(token), []).append(token)'
  const serialized = JSON.stringify({ content: code })

  it.each([
    code,
    serialized,
    JSON.stringify({ snapshot: serialized }),
    'for name, value in tokens:\n    print(name, value)',
    'async for item in tokens:\n    print(item)'
  ])('accepts loop syntax across every stream split: %s', (text) => {
    expect(findSensitivePackageText(text)).toBeUndefined()
    for (let split = 0; split <= text.length; split++) {
      const scanner = new PackageTextScanner()
      scanner.write(text.slice(0, split))
      scanner.write(text.slice(split))
      expect(scanner.finish(), `split ${split}`).toBeUndefined()
    }
  })

  it('retains the loop prefix when the overlap starts inside the header', () => {
    for (let shift = -code.indexOf('tokens'); shift <= 6; shift++) {
      const text =
        ' '.repeat(65536 - 8192 - code.indexOf('tokens') + shift) + code + ' '.repeat(8192)
      const scanner = new PackageTextScanner()
      scanner.write(text.slice(0, 65536))
      scanner.write(text.slice(65536))
      expect(scanner.finish(), `overlap ${shift}`).toBeUndefined()
    }
  })

  it.each([
    'tokens: Y6wV3qP9bR2sT8nD',
    'tokens=Y6wV3qP9bR2sT8nD',
    "'tokens': 'Y6wV3qP9bR2sT8nD'",
    'for token in tokens: password="Y6wV3qP9bR2sT8nD"',
    'for token in tokens:\n    password="Y6wV3qP9bR2sT8nD"',
    'for token in tokens:\n    print("ghp_syntheticprivatevalue")',
    'for token in tokens:\n    url="https://example.org/?token=Y6wV3qP9bR2sT8nD"',
    'for token in tokens:\n    tokens="Y6wV3qP9bR2sT8nD"'
  ])('still detects credentials in and around loops: %s', (code) => {
    for (const text of [code, JSON.stringify({ content: code })]) {
      expect(findSensitivePackageText(text)).toBeDefined()
      for (let split = 0; split <= text.length; split++) {
        const scanner = new PackageTextScanner()
        scanner.write(text.slice(0, split))
        scanner.write(text.slice(split))
        expect(scanner.finish(), `split ${split}`).toBeDefined()
      }
    }
  })
})

describe('noncredential syntax and metadata', () => {
  const safe = [
    'if token:\n    print(value)',
    'while tokens:\n    tokens.pop()',
    'if token:\n    print(value)\nwhile tokens:\n    tokens.pop()',
    'elif not token:\n    pass',
    'for (token, value) in tokens:\n    print(value)',
    'for (token,) in tokens:\n    print(token)',
    'for ( token , value ) in tokens:\n    print(value)',
    'token == expected',
    'token => value',
    'tokens = []',
    'tokens = []\npassword = os.environ["PASSWORD"]',
    'password["value"] = {}\npassword["value"] = os.environ["PASSWORD"]',
    'credentials = {}',
    'password = os.environ["PASSWORD"]\nprint(password)',
    'password = process.env.PASSWORD\r\nconsole.log(password)',
    'tokens = []\nprocessTokens(tokens)',
    'token == expected\nreport(token)',
    'password["value"] = {}',
    'tokens[0] = []',
    'password["value"] = os.environ["PASSWORD"]',
    'tokens[0] = process.env.API_TOKEN',
    '{"tokens":null}',
    '{"tokens":[]}',
    '{"credentials": { }}',
    '{"token_type":"Bearer"}',
    'password = os.environ["PASSWORD"]',
    "token = os.getenv('API_TOKEN')",
    'apiKey = process.env.API_KEY',
    'def parse(token: str):\n    return token',
    'const token: string;'
  ]
  it.each([...safe, ...safe.map((content) => JSON.stringify({ content }))])(
    'accepts proven noncredentials: %s',
    (text) => {
      expect(findSensitivePackageText(text)).toBeUndefined()
      for (let split = 0; split <= text.length; split++) {
        const scanner = new PackageTextScanner()
        scanner.write(text.slice(0, split))
        scanner.write(text.slice(split))
        expect(scanner.finish(), `split ${split}`).toBeUndefined()
      }
    }
  )
  it.each([
    '{"tokens":["qV7nT9mR2kL4wP6s"]}',
    '{"tokens":{"password":"qV7nT9mR2kL4wP6s"}}',
    '{"token_type":"ghp_syntheticprivatevalue"}',
    '{"secretName":"ghp_syntheticprivatevalue"}',
    'def parse(token: str = "qV7nT9mR2kL4wP6s"): pass',
    'password = os.getenv("PASSWORD", "qV7nT9mR2kL4wP6s")',
    'password = os.environ["PASSWORD"] + "qV7nT9mR2kL4wP6s"',
    'if token: password="qV7nT9mR2kL4wP6s"',
    'for (token, value) in tokens: password="qV7nT9mR2kL4wP6s"',
    'token == expected; password="qV7nT9mR2kL4wP6s"',
    'tokens = []; password="qV7nT9mR2kL4wP6s"'
  ])('keeps literal credentials visible: %s', (text) => {
    expect(findSensitivePackageText(text)).toBeDefined()
    for (let split = 0; split <= text.length; split++) {
      const scanner = new PackageTextScanner()
      scanner.write(text.slice(0, split))
      scanner.write(text.slice(split))
      expect(scanner.finish(), `split ${split}`).toBeDefined()
    }
  })
})

it('checks export metadata values independently of their field names', () => {
  const cursor = 'opaque-cursor-7M2Q'
  const secret = 'ghp_syntheticprivatevalue'
  for (const key of [
    'page_token',
    'next_page_token',
    'next_page_tokens',
    'authMan',
    'tokenizer_token_index',
    'authPanelTitle',
    'secretName',
    'apiSecretName',
    'API_SECRET_NAME',
    'NEXT_PAGE_TOKEN',
    'clientToken',
    'jobContinuationToken',
    'reportSessionToken',
    'report.session.token',
    'provider.has.api.key',
    'reportSessionTokenValue',
    'providerHasApiKeyValue',
    'authorizationHeaderName',
    'providerHasSecretToken',
    'REPORT_SESSION_TOKEN',
    'worker_session_token',
    'database_secret',
    'APP_SECRET_KEY_LABEL',
    'credential_name',
    'hasCredentials',
    'no-api-key',
    'hasDatabasePassword',
    'providerHasApiKey',
    'database_requires_password',
    'modelMaxAccessTokens',
    'quota_remaining_refresh_tokens',
    'worker-supports-refresh-tokens',
    'reportPageToken',
    'pipelineSecretKeyLabel',
    'compassWord',
    'contextUsedTokens',
    'notes'
  ]) {
    const formats = [
      (value: string) => JSON.stringify({ [key]: value }),
      (value: string) => JSON.stringify({ content: `${key}=${value}` }),
      (value: string) => `https://example.org/results?${key}=${value}`,
      (value: string) => `--${key} ${value}`
    ]
    for (const format of formats) {
      if (key.includes(' ') && format === formats[3]) continue
      expect(findSensitivePackageText(format(cursor))).toBeUndefined()
      expect(findSensitivePackageText(format(secret))).toBeDefined()
    }
  }
  const encoded = String.raw`{"notes":["\u0067hp_syntheticprivatevalue"]}`
  const match = findSensitivePackageText(encoded)!
  expect(match).toBeDefined()
  expect(buildSensitiveContentEvidence(encoded, match, 'data.json').context).not.toContain(
    'syntheticprivatevalue'
  )
  expect(
    findSensitivePackageText('https://example.org/#next_page_token=Bearer%20opaque')
  ).toBeDefined()
  for (const key of [
    'signature_value',
    'sig-value',
    'X-Amz-Credential',
    'X-Goog-Credential',
    'X-Signature'
  ]) {
    expect(
      findSensitivePackageText('https://example.org/?' + key + '=L6yD3pW9qX2tG4nK')
    ).toBeUndefined()
    expect(findSensitivePackageText('https://example.org/?' + key + '=' + secret)).toBeDefined()
  }
  expect(findSensitivePackageText('authMan["password"]="V5jH9nK4pL8xQ3rs"')?.label).toBe('password')
  expect(findSensitivePackageText(`page_token=${cursor}&password=V5jH9nK4pL8xQ3rs`)?.label).toBe(
    'password'
  )
})

it('keeps the complete metadata key when a file scan resumes inside its name', () => {
  for (const [source, sensitive] of [
    [JSON.stringify({ next_page_token: 'cursor' }), false],
    [JSON.stringify({ content: 'search\npage_token=cursor' }), false],
    ['https://example.org/?%70age_token=cursor', false],
    ['access_token=V5jH9nK4pL8xQ3rs;', true]
  ] as const) {
    const text = source + 'x'.repeat(9000)
    for (let offset = 0; offset < source.length; offset++) {
      const split = offset + 8192
      const scanner = new PackageTextScanner()
      scanner.write(text.slice(0, split))
      scanner.write(text.slice(split))
      expect(Boolean(scanner.finish()), `${source} at ${offset}`).toBe(sensitive)
    }
  }
})

it('preserves the tokens value type when the scan window starts at the key', () => {
  for (const tokens of [123, 'L6yD3pW9qX2tG4nK']) {
    const text = JSON.stringify({ tokens, notes: 'x'.repeat(9000) })
    const split = text.indexOf('tokens') + 8192
    const scanner = new PackageTextScanner()
    scanner.write(text.slice(0, split))
    scanner.write(text.slice(split))
    const expected = typeof tokens === 'string'
    expect(Boolean(findSensitivePackageText(text))).toBe(expected)
    expect(Boolean(scanner.finish())).toBe(expected)
  }
})

it('checks escapes in a long JSON string and reports the original source span', () => {
  const chunk = 64 * 1024
  const prefix = '{"notes":"'.padEnd(2 * chunk - 7, 'x') + '😀 '
  const token = String.raw`\u0067hp_syntheticprivatevalue`
  for (const escaped of [token, '\\' + token, String.raw`Bearer\u0020[redacted]`]) {
    const text = prefix + escaped + ' ' + 'x'.repeat(chunk) + '"}'
    const scanner = new PackageTextScanner()
    for (let i = 0; i < text.length; i += chunk) scanner.write(text.slice(i, i + chunk))
    const finding = scanner.finish()
    expect(Boolean(finding)).toBe(escaped === token)
    if (finding) {
      const { match, offset } = finding
      expect(offset + match.valueOffset!).toBe(prefix.length)
      expect(match.valueLength).toBe(token.length)
      expect(buildSensitiveContentEvidence(finding.text, match, 'data.json').context).not.toContain(
        'syntheticprivatevalue'
      )
    }
  }
})

it('keeps a decoded assignment through whitespace across reads in the same JSON string', () => {
  const gap = ' '.repeat(140000)
  const key = String.raw`\u0070assword`
  const opaque = String.raw`V5jH9nK4pL8xQ3r\u0073`
  for (const [content, blocked] of [
    [key + gap + '=' + gap + opaque, true],
    [key + '=' + gap + '[redacted]', false],
    [key + '=' + gap + 'process.env.PASSWORD', false],
    [key + '=' + gap + '","' + opaque, false],
    [String.raw`report.session.\u0074oken` + '=' + gap + opaque, false]
  ] as const) {
    const text = '["' + content + '"]'
    const scanner = new PackageTextScanner()
    for (let i = 0; i < text.length; i += 65536) scanner.write(text.slice(i, i + 65536))
    const finding = scanner.finish()
    expect(Boolean(finding)).toBe(blocked)
    if (finding) {
      const { match, offset } = finding
      expect(offset + match.valueOffset!).toBe(text.indexOf(opaque))
      expect(buildSensitiveContentEvidence(finding.text, match, 'data.json').valueHash).toBe(
        createHash('sha256').update(opaque).digest('hex')
      )
    }
  }
})

it('scans complete escaped JSON strings even without a raw candidate', () => {
  const text = String.raw`{"notes":["\u0067hp_syntheticprivatevalue"]}`
  expect(findSensitivePackageText(text)).toBeDefined()
  const scanner = new PackageTextScanner()
  scanner.write(text)
  expect(scanner.finish()).toBeDefined()
})

it('recognizes the value type inside JSON quoted in a long string', () => {
  const chunk = 64 * 1024
  for (const tokens of [123, 'L6yD3pW9qX2tG4nK']) {
    const text = JSON.stringify({
      notes: 'x'.repeat(125000) + ' ' + JSON.stringify({ tokens }) + ' ' + 'y'.repeat(chunk) + '\n'
    })
    const scanner = new PackageTextScanner()
    for (let i = 0; i < text.length; i += chunk) scanner.write(text.slice(i, i + chunk))
    expect(Boolean(scanner.finish())).toBe(typeof tokens === 'string')
  }
})

it('distinguishes numeric search patterns from PAT assignments across export chunks', () => {
  for (const [code, sensitive] of [
    ['const pats = ["0.59", "−0.03", "278"];', false],
    ['const pats=[redacted]"0.59","-0.03"];', false],
    ['const pats=["0.59","ghp_syntheticprivatevalue"];', true],
    ['const pats=[redacted]"0.59","ghp_syntheticprivatevalue"];', true],
    ['const pats=["0.59","278"', false],
    ['const pats=["0.59","278"] + privateValue;', false],
    ['const pats=["0.59","278"]; password="V5jH9nK4pL8xQ3rs"', true]
  ] as const) {
    for (const text of [code, JSON.stringify({ code })]) {
      for (let split = 0; split <= text.length; split++) {
        const scanner = new PackageTextScanner()
        scanner.write(text.slice(0, split))
        scanner.write(text.slice(split))
        expect(Boolean(scanner.finish()), `${code} at ${split}`).toBe(sensitive)
      }
    }
  }
})

it.each([
  ['os.environ["PASSWORD"]', ' + "qV7nT9mR2kL4wP6s"'],
  ['os.getenv("PASSWORD")', ' or "qV7nT9mR2kL4wP6s"'],
  ['process.env.PASSWORD', ' || "qV7nT9mR2kL4wP6s"'],
  ['process.env.PASSWORD\n', ' + "qV7nT9mR2kL4wP6s"'],
  ['[', '"qV7nT9mR2kL4wP6s"]']
])('retains an unfinished assignment beyond the overlap: %s', (prefix, suffix) => {
  expect(findSensitivePackageText(`password = ${prefix}` + ' '.repeat(513), false)).toBeUndefined()
  const first = ' '.repeat(65536 - `password = ${prefix}`.length) + `password = ${prefix}`
  const text = first + ' '.repeat(16384) + suffix
  expect(findSensitivePackageText(text)).toBeDefined()
  for (const size of [1, 511, 8192, 65536]) {
    const scanner = new PackageTextScanner()
    scanner.write(first)
    for (let at = first.length; at < text.length; at += size)
      scanner.write(text.slice(at, at + size))
    expect(scanner.finish(), `chunk size ${size}`).toBeDefined()
  }
})

it.each([
  'password == "qV7nT9mR2kL4wP6s"',
  'token === "qV7nT9mR2kL4wP6s"',
  'password = {}\npassword["value"] = "qV7nT9mR2kL4wP6s"',
  'tokens = []\ntokens[0] = "qV7nT9mR2kL4wP6s"',
  'password["nested"]["value"] = "qV7nT9mR2kL4wP6s"'
])('detects literal comparison operands and sensitive indexed writes: %s', (code) => {
  for (const text of [code, JSON.stringify({ content: code })]) {
    expect(findSensitivePackageText(text)).toBeDefined()
    for (let split = 0; split <= text.length; split++) {
      const scanner = new PackageTextScanner()
      scanner.write(text.slice(0, split))
      scanner.write(text.slice(split))
      expect(scanner.finish(), `split ${split}`).toBeDefined()
    }
  }
})

it.each([
  'password = process.env.PASSWORD',
  'password = os.environ["PASSWORD"]',
  'password = []',
  'credentials = {}',
  'token == expected'
])('retains literal expression continuations: %s', (prefix) => {
  for (const suffix of [
    '\n + "qV7nT9mR2kL4wP6s"',
    '\r\n + "qV7nT9mR2kL4wP6s"',
    ', "qV7nT9mR2kL4wP6s"'
  ]) {
    const code = prefix + suffix
    for (const text of [code, JSON.stringify({ content: code })]) {
      expect(findSensitivePackageText(text)).toBeDefined()
      for (let split = 0; split <= text.length; split++) {
        const scanner = new PackageTextScanner()
        scanner.write(text.slice(0, split))
        scanner.write(text.slice(split))
        expect(scanner.finish(), `split ${split}`).toBeDefined()
      }
    }
  }
})

it.each([
  'and ("qV7nT9mR2kL4wP6s")',
  'or ("qV7nT9mR2kL4wP6s")',
  'if (condition) else "qV7nT9mR2kL4wP6s"',
  'in ("qV7nT9mR2kL4wP6s",)',
  'is ("qV7nT9mR2kL4wP6s")',
  'instanceof ("qV7nT9mR2kL4wP6s")',
  'as ("qV7nT9mR2kL4wP6s")',
  'satisfies ("qV7nT9mR2kL4wP6s")',
  '("qV7nT9mR2kL4wP6s")',
  '["qV7nT9mR2kL4wP6s"]',
  '`qV7nT9mR2kL4wP6s`',
  'print(password); password = "qV7nT9mR2kL4wP6s"'
])('keeps credentials after a newline visible: %s', (suffix) => {
  const code = 'password = process.env.PASSWORD\n' + suffix
  for (const text of [code, JSON.stringify({ content: code })]) {
    expect(findSensitivePackageText(text)).toBeDefined()
    for (let split = 0; split <= text.length; split++) {
      const scanner = new PackageTextScanner()
      scanner.write(text.slice(0, split))
      scanner.write(text.slice(split))
      expect(scanner.finish(), `split ${split}`).toBeDefined()
    }
  }
})

it('checks direct credential scalars without applying the text heuristic to JSON', () => {
  expect(isPrivatePackageField('password', 'spring')).toBe(true)
  expect(isPrivatePackageField('token', 0)).toBe(true)
  expect(isPrivatePackageField('tokens', 123)).toBe(false)
  expect(isPrivatePackageField('credentials', 123)).toBe(true)
})

it('distinguishes long JSON credentials from snippets inside a long script', () => {
  const padding = 'a'.repeat(100000)
  for (const [entry, expected] of [
    [{ password: padding }, true],
    [{ script: 'let config = {"password":"abc"}; //' + padding }, false]
  ] as const) {
    const text = JSON.stringify(entry)
    const scanner = new PackageTextScanner()
    scanner.write(text.slice(0, 65536))
    scanner.write(text.slice(65536))
    expect(Boolean(scanner.finish())).toBe(expected)
    expect(Boolean(findSensitivePackageText(text))).toBe(expected)
  }
})

it('preserves the source span of a numeric credential across a JSON stream boundary', () => {
  const value = '-123.456e+10'
  const text = '{"name":"' + 'x'.repeat(65510) + '","password":' + value + '}'
  const scanner = new PackageTextScanner()
  scanner.write(text.slice(0, 65536))
  scanner.write(text.slice(65536))
  const finding = scanner.finish()!
  expect(finding.offset + finding.match.valueOffset!).toBe(text.indexOf(value))
  expect(finding.match.valueLength).toBe(value.length)
  expect(
    buildSensitiveContentEvidence(finding.text, finding.match, 'config.json').context
  ).toContain('"password":[redacted]}')
})

it('distinguishes authentication metadata from credential positions', () => {
  expect(isPrivatePackageField('auth_mode', 'custom-mode')).toBe(false)
  for (const key of ['api_key', 'clientSecret', 'OPENAI_API_KEY', 'accessToken', 'password'])
    expect(isPrivatePackageField(key, 'L6yD3pW9qX2tG4nK')).toBe(true)
})

it.each(['api key', 'access token', 'client secret'])(
  'recognizes spaced credential key %s',
  (key) => {
    expect(isPrivatePackageField(key, 'L6yD3pW9qX2tG4nK')).toBe(true)
    for (const text of [
      JSON.stringify({ [key]: 'L6yD3pW9qX2tG4nK' }),
      key + '=L6yD3pW9qX2tG4nK',
      'https://example.org/?' + encodeURIComponent(key) + '=L6yD3pW9qX2tG4nK'
    ]) {
      expect(findSensitivePackageText(text)).toBeDefined()
    }
  }
)

it.each([
  'apiSecret',
  'api_secret',
  'api-secret',
  'API_SECRET',
  'ACME_SECRET_KEY',
  'sessionToken',
  'AWS_SESSION_TOKEN',
  'tenantOAuthSessionToken',
  'oauth.token',
  'my.oauth.token',
  'cookieValue',
  'db_password_value',
  'oauth-token-value',
  'authorizationHeader',
  'proxy.authorization.header',
  'req.headers.authorization',
  'JWT_SECRET',
  'tenantSigningSecret',
  'oauth_signature',
  'oidcSignature',
  'authenticationToken',
  'authorizationToken',
  'openai_api_key',
  'db_password',
  'warehouseAPIKey',
  'service-client-secret',
  'archive_private_key',
  'tenantRefreshToken',
  'tenantRefreshTokens',
  'secretToken',
  'DEPLOY_SECRET_TOKEN',
  'service-secret-tokens',
  'accessTokens',
  'githubToken',
  'hf_token',
  'backupPassphrase'
])('recognizes %s as a credential position', (key) => {
  expect(isPrivatePackageField(key, 'L6yD3pW9qX2tG4nK')).toBe(true)
  const scanner = new PackageTextScanner()
  scanner.write(`{"${key}`)
  scanner.write('":"L6yD3pW9qX2tG4nK"}')
  expect(scanner.finish()).toBeDefined()
  for (const text of [
    JSON.stringify({ [key]: 'L6yD3pW9qX2tG4nK' }),
    `${key}=L6yD3pW9qX2tG4nK`,
    `https://example.org/?${key}=L6yD3pW9qX2tG4nK`,
    `--${key} L6yD3pW9qX2tG4nK`
  ]) {
    expect(findSensitivePackageText(text)).toBeDefined()
  }
})

describe('positive credential evidence', () => {
  const cursor = 'token=r.next_page_token||null'
  const value = 'G9dV5nQ2pR7kT4sM'
  const lowercase = 'abcjqnwleopkmdxeizfyhgtvus'
  const cases: [string, boolean][] = [
    [JSON.stringify({ apiKey: lowercase }), true],
    [String.raw`{"api\u004bey":"abcde"}`, true],
    [`clientSecret='${lowercase}'`, true],
    [`SERVICE_API_KEY=${lowercase}`, true],
    [`--api-key ${lowercase}`, true],
    [`apiKey = process.env.API_KEY || "${lowercase}"`, true],
    [`config["apiKey"] = "${lowercase}"`, true],
    ['{"apiKey":false,"accessToken":null}', false],
    ['{"apiKey":"[redacted]","clientSecret":""}', false],
    ['apiKey = os.getenv("API_KEY")', false],
    ['apiKey = os.environ["API_KEY"]', false],
    ['apiKey = process.env.API_KEY || null', false],
    ['--api-key <value>', false],
    ['{"next_page_token":"abcjqnwleopkmdxeizfyhgtvus"}', false],
    [cursor, false],
    [cursor + '; return {dups:ids.length-unique:uniq.length}', false],
    ['token=r.next_page_token ?? getNext(offset)', false],
    ['token=process.env.API_TOKEN && fetchPage()', false],
    [`token=${value}.next_page_token`, false],
    [`token=${value} && next()`, false],
    ['{"token":"process.env.API_TOKEN"}', false],
    ['{"token":"r.next_page_token||null"}', false],
    ['token=opaque; password=123; secret=example; api_key=changeme', false],
    ['{"password":"placeholder","token":"aaaaaaaaaaaaabbb1"}', true],
    ['{"password":"spring"}', true],
    ['{"token":"opaque"}', true],
    ['{"credentials":"abc123"}', true],
    ['{"nested":[{"password":123}]}', true],
    ['{"token":0}', true],
    ['{"credentials":-1.23e+4}', true],
    ['{"password":false,"token":null,"credentials":"[redacted]"}', false],
    ['{"tokens":124,"contextUsedTokens":450,"next_page_token":"opaque"}', false],
    ['password=123; token=opaque; credentials=abc123', false],
    ['password="A1A1A1A1A1A1A1A1"', false],
    [`const token=${value}`, true],
    [`token=r.next_page_token || "${value}"`, true],
    [`${cursor};password="${value}"`, true],
    [`{"api_key":"${value}"}`, true],
    [String.raw`{"pass\u0077ord":"G9dV5nQ2pR7kT4s\u004d"}`, true],
    ['Proxy-Authorization: Basic YTpi', true],
    ['用环境变量 DEMO_SERVICE_TOKEN 作 Bearer 鉴权，请获取测试数据。', false],
    ["headers:{Authorization:'Bearer '+token}", false],
    [JSON.stringify({ script: 'headers:{Authorization:"Bearer "+key}' }), false],
    [`headers:{Authorization:'Bearer ' + '${value}'}`, true],
    ["headers:{Authorization:'Bearer ' + 'abc'}", true],
    ['Authorization: Bearer abc', true],
    ['use Bearer token', false],
    ['Bearer authentication', false],
    ['Bearer auth', false],
    ['Bearer Y6wV3qP9bR2sT8nD', true],
    ['Bearer ghp_aaaaaaaa', true],
    ['https://user:pw@example.org/', true],
    ['https://example.org/#token=abc', true],
    ['-----BEGIN ENCRYPTED PRIVATE KEY-----', true],
    ['eyJabcde.abcde.abcde', true],
    ['AKIA0123456789ABCDEF', true],
    ...['sk-', 'ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'].map<[string, boolean]>(
      (prefix) => [prefix + 'aaaaaaaaaaaa', true]
    )
  ]

  it.each(cases)('checks literals and signatures across reads: %s', (code, expected) => {
    for (const text of [code, JSON.stringify({ content: code })]) {
      expect(Boolean(findSensitivePackageText(text)), text).toBe(expected)
      for (let i = 0; i <= text.length; i++) {
        const scanner = new PackageTextScanner()
        scanner.write(text.slice(0, i))
        scanner.write(text.slice(i))
        expect(Boolean(scanner.finish()), 'split ' + i).toBe(expected)
      }
      const padded = ' '.repeat(65536 - Math.floor(text.length / 2)) + text + ' '.repeat(9000)
      const scanner = new PackageTextScanner()
      scanner.write(padded.slice(0, 65536))
      scanner.write(padded.slice(65536))
      expect(Boolean(scanner.finish()), '64 KiB').toBe(expected)
    }
  })

  it('reports the exact fallback even if the overlap starts inside another JSON string', () => {
    const text = JSON.stringify({
      before: 'x'.repeat(66000),
      script: `token=r.next_page_token||"${value}"`,
      after: 'x'.repeat(9000)
    })
    const scanner = new PackageTextScanner()
    scanner.write(text.slice(0, 65536))
    scanner.write(text.slice(65536))
    const { match, offset, text: window } = scanner.finish()!
    expect(offset + match.valueOffset!).toBe(text.indexOf(value))
    expect(match.valueLength).toBe(value.length)
    expect(buildSensitiveContentEvidence(window, match, 'run.json').context).not.toContain(value)
  })

  it('keeps private key material out of the review context', () => {
    const text = `-----BEGIN RSA PRIVATE KEY-----\n${value}\n-----END RSA PRIVATE KEY-----`
    const match = findSensitivePackageText(text)!
    expect(buildSensitiveContentEvidence(text, match, 'data.txt').context).not.toContain(value)
  })
})
