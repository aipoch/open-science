import '@/assets/main.css'
import { createRoot } from 'react-dom/client'
import ManuscriptEditor from '@/pages/workspace/previews/manuscript/ManuscriptEditor'
import { initI18n } from '@/i18n'

initI18n('en')
createRoot(document.getElementById('root')!).render(
  <main style={{ height: 500, paddingTop: 20 }}>
    <ManuscriptEditor
      initialMarkdown={'First paragraph\n\nSelect this passage'}
      documentName="Draft.md"
    />
  </main>
)
