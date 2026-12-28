import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { AgentFrameworkIcon, ProviderKindIcon, TypeSafeIcon } from './provider-icons'

describe('ProviderKindIcon', () => {
  it('renders the bundled Apodex provider logo', () => {
    const html = renderToStaticMarkup(<ProviderKindIcon kindKey="official:apodex" />)

    expect(html).toContain('<img')
    expect(html).toContain('%3ctitle%3eApodex%3c/title%3e')
    expect(html).toContain('%23437DC4')
    expect(html).not.toContain('text-muted-foreground')
  })

  it.each(['official:opencode-go', 'official:opencode'])(
    'reuses the OpenCode logo for %s',
    (kindKey) => {
      const html = renderToStaticMarkup(<ProviderKindIcon kindKey={kindKey} />)

      expect(html).toContain('<svg')
      expect(html).toContain('text-foreground')
      expect(html).not.toContain('text-muted-foreground')
    }
  )

  it.each(['official:tencent', 'official:tencentcodingplan', 'official:tencenttokenplan'])(
    'renders the Tencent Cloud provider logo for %s',
    (kindKey) => {
      const html = renderToStaticMarkup(<ProviderKindIcon kindKey={kindKey} />)

      expect(html).toContain('<svg')
      expect(html).toContain('<title>TencentCloud</title>')
      expect(html).toContain('#006EFF')
      expect(html).not.toContain('text-muted-foreground')
    }
  )

  it('renders the NVIDIA provider logo', () => {
    const html = renderToStaticMarkup(<ProviderKindIcon kindKey="official:nvidia" />)

    expect(html).toContain('<svg')
    expect(html).toContain('<title>Nvidia</title>')
    expect(html).toContain('#74B71B')
    expect(html).not.toContain('text-muted-foreground')
  })

  it('renders the bundled Requesty provider logo', () => {
    const html = renderToStaticMarkup(<ProviderKindIcon kindKey="official:requesty" />)

    expect(html).toContain('<img')
    expect(html).toContain('%3ctitle%3eRequesty%3c/title%3e')
    expect(html).toContain('%231677FF')
    expect(html).not.toContain('text-muted-foreground')
  })

  it('renders the bundled TrustedRouter provider logo', () => {
    const html = renderToStaticMarkup(<ProviderKindIcon kindKey="official:trustedrouter" />)

    expect(html).toContain('<img')
    expect(html).toContain('%3ctitle%3eTrustedRouter%3c/title%3e')
    expect(html).not.toContain('text-muted-foreground')
  })

  it('renders Anthropic inline so the onboarding card does not depend on an image request', () => {
    const html = renderToStaticMarkup(<ProviderKindIcon kindKey="official:anthropic" />)

    expect(html).toContain('<svg')
    expect(html).toContain('viewBox="0 0 35 24"')
    expect(html).toContain('currentColor')
    expect(html).not.toContain('<img')
  })
})

describe('AgentFrameworkIcon', () => {
  it.each([
    ['open-science-agent', 'AIPOCH', 'currentColor'],
    ['claude-code', 'Claude', '#D97757'],
    ['opencode', 'opencode', 'currentColor'],
    ['codex', 'Codex', 'currentColor']
  ] as const)('renders the internal %s mark', (frameworkId, title, fill) => {
    const html = renderToStaticMarkup(<AgentFrameworkIcon frameworkId={frameworkId} />)

    expect(html).toContain('<svg')
    expect(html).toContain(`<title>${title}</title>`)
    expect(html).toContain(fill)
  })

  it('keeps CodeBuddy on its existing bundled asset', () => {
    const html = renderToStaticMarkup(<AgentFrameworkIcon frameworkId="codebuddy" />)

    expect(html).toContain('<img')
  })
})

describe('TypeSafeIcon', () => {
  it('renders the official TypeSafe mark', () => {
    const html = renderToStaticMarkup(<TypeSafeIcon />)

    expect(html).toContain('<img')
    expect(html).toContain('%3ctitle%3eTypeSafe%20AI%3c/title%3e')
    expect(html).not.toContain('text-muted-foreground')
  })
})
