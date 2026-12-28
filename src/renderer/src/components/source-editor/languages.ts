import { StreamLanguage } from '@codemirror/language'
import type { Extension } from '@codemirror/state'
import type { SourceLanguage } from './source-language'

export async function loadLanguage(language: SourceLanguage): Promise<Extension> {
  switch (language) {
    case 'text':
      return []
    case 'html':
      return (await import('@codemirror/lang-html')).htmlLanguage
    case 'markdown':
      return (await import('@codemirror/lang-markdown')).markdownLanguage
    case 'skill': {
      const [yaml, md] = await Promise.all([
        import('@codemirror/lang-yaml'),
        import('@codemirror/lang-markdown')
      ])
      return yaml.yamlFrontmatter({ content: md.markdownLanguage })
    }
    case 'javascript':
    case 'jsx':
    case 'typescript':
    case 'tsx':
      return (await import('@codemirror/lang-javascript')).javascript({
        typescript: language === 'typescript' || language === 'tsx',
        jsx: language === 'jsx' || language === 'tsx'
      }).language
    case 'json':
      return (await import('@codemirror/lang-json')).jsonLanguage
    case 'python':
      return (await import('@codemirror/lang-python')).pythonLanguage
    case 'yaml':
      return (await import('@codemirror/lang-yaml')).yamlLanguage
    case 'xml':
      return (await import('@codemirror/lang-xml')).xmlLanguage
    case 'css':
      return (await import('@codemirror/lang-css')).cssLanguage
    case 'sql':
      return (await import('@codemirror/lang-sql')).StandardSQL.language
    case 'r':
      return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/r')).r)
    case 'shell':
      return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/shell')).shell)
    case 'powershell':
      return StreamLanguage.define(
        (await import('@codemirror/legacy-modes/mode/powershell')).powerShell
      )
    case 'properties':
      return StreamLanguage.define(
        (await import('@codemirror/legacy-modes/mode/properties')).properties
      )
    case 'tex':
      return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/stex')).stex)
    case 'toml':
      return StreamLanguage.define((await import('@codemirror/legacy-modes/mode/toml')).toml)
  }
}
