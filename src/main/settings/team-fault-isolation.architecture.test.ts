import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// Fault isolation is the core safety property of the optional Team provider: a broken Team connection
// may only surface inside its own settings panel and its own provider. These checks keep a future
// change from reintroducing a blocking dialog, a second HTTP client, or a renderer-side credential.

const SETTINGS_DIR = join(process.cwd(), 'src/main/settings')
const LITERATURE_DIR = join(process.cwd(), 'src/main/literature')
const RENDERER_DIR = join(process.cwd(), 'src/renderer/src')

const teamSources = (): Array<{ file: string; source: string }> =>
  [SETTINGS_DIR, LITERATURE_DIR].flatMap((directory) =>
    readdirSync(directory)
      .filter(
        (file) => file.startsWith('team-') && file.endsWith('.ts') && !file.endsWith('.test.ts')
      )
      .map((file) => ({ file, source: readFileSync(join(directory, file), 'utf8') }))
  )

const rendererSources = (): string[] => {
  const files: string[] = []
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) visit(path)
      else if (/\.(ts|tsx)$/u.test(entry.name)) files.push(readFileSync(path, 'utf8'))
    }
  }
  visit(RENDERER_DIR)
  return files
}

describe('Team provider fault isolation', () => {
  it('never opens a blocking dialog or a browser prompt from the Team owner modules', () => {
    for (const { file, source } of teamSources()) {
      expect(source, file).not.toMatch(/\bshowMessageBox\b|\bshowErrorBox\b|\bdialog\.show/u)
      expect(source, file).not.toMatch(/\bwindow\.alert\b|(^|[^.\w])alert\(/u)
    }
  })

  it('keeps every Team HTTP request inside team-api.ts', () => {
    for (const { file, source } of teamSources()) {
      if (file === 'team-api.ts') continue
      expect(source, file).not.toMatch(
        /\bfetchProviderRequest\b|\bnetFetchStandard\b|(^|[^.\w])fetch\(/u
      )
    }
  })

  it('never imports the Team owner modules from the renderer', () => {
    for (const source of rendererSources()) {
      expect(source).not.toMatch(
        /\b(?:from\s+|import\s+|(?:import|require)\s*\(\s*)['"][^'"]*main\/settings\/team-/u
      )
    }
  })

  it('keeps the Team OAuth callback on an explicit 127.0.0.1 port', () => {
    const oauth = teamSources().find(({ file }) => file === 'team-oauth.ts')
    expect(oauth?.source).toContain("server.listen(0, '127.0.0.1'")
    expect(oauth?.source).toContain('http://127.0.0.1:${address.port}')
    expect(oauth?.source).not.toContain("server.listen(0, '0.0.0.0'")
  })
})
