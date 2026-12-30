import type { FetchedSkillFile } from '@aipoch/skills/sources'
import { PACKAGE_INTRODUCTION_HTML_MAX_BYTES } from '../../shared/package-attachment'

const utf8 = new TextDecoder('utf-8', { fatal: true })

// The built-in template has no marketplace archive.
export const researchPreview = `<!doctype html><html lang="en"><meta charset="utf-8">
<style>
body{margin:0;background:#f8f8f4;color:#183d37;font:16px/1.55 system-ui}
main{max-width:860px;margin:auto;padding:7vw}
h1{font:normal clamp(38px,7vw,76px)/1.1 Georgia;margin:.35em 0}
header{border-top:3px solid;padding-top:1em}
article{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:1em;margin-top:3em}
section{padding:1.3em;border-radius:12px;background:white;border:1px solid #dce6e1}
small{letter-spacing:.15em;font-weight:600}h2{font:normal 24px Georgia}
</style><body><main><header><small>RESEARCH OVERVIEW</small>
<h1>Urban trees and summer heat</h1>
<p>How does shade change the temperature of a street throughout the day?</p></header>
<article><section>01<h2>Study design</h2>Compare shaded and exposed sections of the same street.</section>
<section>02<h2>Observations</h2>Track air temperature at the same locations from morning to sunset.</section>
<section>03<h2>Materials</h2>Site map, field notes and sensor readings.</section></article>
</main></body></html>`

function json(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c')
}

// Course Lab ships an offline player with a six-slot document instead of a finished
// HTML file. Fill the slots as data, without invoking the archive's build scripts.
function coursePreview(files: Map<string, Buffer>, title: string, description: string): string {
  function asset(path: string): Buffer {
    const bytes = files.get('assets/' + path)
    if (!bytes?.length) throw new Error('Missing course asset')
    return bytes
  }
  const page = utf8.decode(asset('course/page.in'))
  const credits = Object.fromEntries(
    Array.from(files)
      .filter(([path]) => path.startsWith('assets/') && /LICENSE|SOURCES|data\.md$/.test(path))
      .map(([path, content]) => [path.slice('assets/'.length), utf8.decode(content)])
  )
  const sample = {
    id: 'preview',
    title,
    subtitle: description,
    category: 'knowledge',
    space: { kind: 'study', name: title, task: description },
    apps: {
      roadmap: [{ id: 'intro', title, body: description }],
      knowledge: [{ id: 'overview', title, body: description }],
      references: [],
      atlas: [],
      videos: []
    },
    media: {},
    edges: [],
    approvedLessons: []
  }
  const slots = new Map([
    ['TITLE', title.replaceAll('&', '&amp;').replaceAll('<', '&lt;')],
    ['STYLE', utf8.decode(asset('course/style.css'))],
    ['FRAME', 'data:image/png;base64,' + asset('course/frame.png').toString('base64')],
    ['COURSES', json([sample])],
    ['NOTICES', json(credits)],
    ['PLAYER', utf8.decode(asset('player.js')).replace(/<\/script/gi, '<\\/script')]
  ])
  const result = page.replace(/%%([A-Z]+)%%/g, (_, key: string) => {
    const value = slots.get(key)
    if (value === undefined) throw new Error('Unknown or duplicate course slot')
    slots.delete(key)
    return value
  })
  if (slots.size) throw new Error('Incomplete course page')
  return result
}

export function templatePreview(
  files: FetchedSkillFile[],
  title: string,
  description: string
): string {
  const entries = new Map(files.map(({ relativePath, content }) => [relativePath, content]))
  const document = entries.get('preview.html') ?? entries.get('introduction.html')
  const html = document ? utf8.decode(document) : coursePreview(entries, title, description)
  if (!html.trim() || Buffer.byteLength(html) > PACKAGE_INTRODUCTION_HTML_MAX_BYTES)
    throw new Error('Invalid template preview')
  return html
}
