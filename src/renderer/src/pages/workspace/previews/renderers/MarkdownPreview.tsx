import { parseSkillDocumentWithStatus } from '@aipoch/skills/document'
import { ChevronRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

import { PackageNoteMarkdown } from '@/components/PackageNoteMarkdown'
import { AgentMarkdown } from '@/components/streamdown/AgentMarkdown'
import {
  PACKAGE_NOTE_FILENAME,
  packageAttachmentPreviewPath,
  resolvePackageNoteLink
} from '../../../../../../shared/package-attachment'

import {
  openPackageAttachment,
  openPackageResourceReference
} from '@/lib/package-attachments/package-attachment-actions'
import { usePackageAttachments } from '@/lib/package-attachments/use-package-attachments'
import { PreviewErrorCard, PreviewLoadingContent } from '../PreviewFallback'
import type { PreviewFileRendererProps } from '../preview-types'
import {
  usePreviewFileContent,
  type PackageNoteCodeContext,
  type PackageNotePageBoundary
} from '../usePreviewFileContent'
import { PreviewTextAnnotationSurface } from '../PreviewTextAnnotationSurface'
import { SourcePreviewContent } from './SourcePreview'

const markdownParser = unified().use(remarkParse)
const fenceMarker = /^(`{3,}|~{3,})/

function closesFence(line: string, fence: { marker: string; length: number }): boolean {
  const marker = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1]
  return marker?.[0] === fence.marker && marker.length >= fence.length
}

function splitPackageNotePage(
  content: string,
  { code, startsMidLine, endsMidLine }: PackageNotePageBoundary
): { literal: string; markdown: string; continuingCode?: PackageNoteCodeContext } {
  if (!code) {
    // A continued line can contain an intact generated link, but cannot start a new block.
    return { literal: '', markdown: startsMidLine ? '\u200b' + content : content }
  }
  if (code !== 'unknown') {
    let start = startsMidLine ? content.indexOf('\n') + 1 : 0
    while ((!startsMidLine || start > 0) && start < content.length) {
      const newline = content.indexOf('\n', start)
      const end = newline < 0 ? content.length : newline
      const line = content.slice(start, end)
      // A fenced block inside a list or quote cannot absorb a new unindented root block.
      const resumes =
        code === 'nested'
          ? /^[^ \t>]/.test(line)
          : (newline >= 0 || !endsMidLine) && closesFence(line, code)
      if (resumes) {
        const split = code === 'nested' ? start : newline < 0 ? end : newline + 1
        return { literal: content.slice(0, split), markdown: content.slice(split) }
      }
      if (newline < 0) break
      start = newline + 1
    }
  }
  return { literal: content, markdown: '', continuingCode: code }
}

function normalizePackageNotePage(content: string): string {
  return content.replace(/\0/g, '').replace(/\r\n?/g, '\n')
}

function getPackageNoteCodeAfter(
  content: string,
  boundary: PackageNotePageBoundary
): PackageNoteCodeContext | undefined {
  const { markdown, continuingCode } = splitPackageNotePage(
    normalizePackageNotePage(content),
    boundary
  )
  if (continuingCode) return continuingCode

  // Let CommonMark identify the trailing code block, including fences in lists and quotes.
  let block = markdownParser.parse(markdown).children.at(-1)
  let nested = false
  while (block?.type === 'blockquote' || block?.type === 'list' || block?.type === 'listItem') {
    nested = true
    block = block.children.at(-1)
  }
  if (block?.type !== 'code' || !block.position) return undefined
  const { start, end } = block.position
  const marker = fenceMarker.exec(markdown.slice(start.offset))?.[1]
  // shortcut: continued container and indented code stay literal until a root block begins.
  if (nested || !marker) return 'nested'

  const fence = { marker: marker[0], length: marker.length }
  const lastLine = markdown.slice(markdown.lastIndexOf('\n', end.offset! - 1) + 1, end.offset)
  return end.line > start.line &&
    (!boundary.endsMidLine || end.offset !== markdown.length) &&
    closesFence(lastLine, fence)
    ? undefined
    : fence
}

export const MarkdownPreviewRenderer = (props: PreviewFileRendererProps): React.JSX.Element => {
  const { item } = props
  const { t } = useTranslation()
  // Older tabs persisted only the display name. Check their pinned file against the package index.
  const noteCandidate =
    item.source === 'packageAttachment' &&
    (item.isPackageNote ?? item.name === PACKAGE_NOTE_FILENAME)
  const { groups } = usePackageAttachments(noteCandidate ? item.projectId : undefined)
  const noteGroup = groups.find(
    ({ index }) =>
      index.projectId === item.projectId &&
      index.sessionId === item.sessionId &&
      index.files.some(
        (file) =>
          file.name === PACKAGE_NOTE_FILENAME &&
          packageAttachmentPreviewPath(file.id, file.sha256) === item.path
      )
  )
  const isPackageNote =
    item.source === 'caseAttachment'
      ? Boolean(item.isPackageNote)
      : noteCandidate && (item.isPackageNote ?? Boolean(noteGroup))
  const openNoteLink =
    props.onOpenPackageNoteLink ??
    ((destination: string): boolean => {
      const target = noteGroup && resolvePackageNoteLink(noteGroup.index, destination)
      if (!noteGroup || !target) return false
      if ('file' in target) openPackageAttachment(noteGroup, target.file)
      else openPackageResourceReference(noteGroup, target.resource)
      return true
    })
  const state = usePreviewFileContent({ ...item, isPackageNote, getPackageNoteCodeAfter })

  if (state.status === 'loading') return <PreviewLoadingContent />

  if (state.status === 'error' || state.preview.encoding !== 'utf8') {
    return (
      <PreviewErrorCard
        name={item.name}
        error={state.status === 'error' ? state.error : undefined}
        fallbackMessage={t("Markdown couldn't be read for preview")}
      />
    )
  }

  if (state.preview.truncated || state.pagination.pageNumber > 1) {
    const { pagination } = state
    const boundary = {
      code: pagination.packageNoteCode,
      startsMidLine: Boolean(pagination.startsMidLine),
      endsMidLine: false
    }
    return (
      <PreviewTextAnnotationSurface {...props}>
        <SourcePreviewContent
          content={
            isPackageNote ? normalizePackageNotePage(state.preview.content) : state.preview.content
          }
          pagination={pagination}
          renderPage={
            isPackageNote
              ? (content, preceding, endsMidLine) => {
                  const { literal, markdown } = splitPackageNotePage(content, {
                    code: preceding ? getPackageNoteCodeAfter(preceding, boundary) : boundary.code,
                    startsMidLine: !preceding && boundary.startsMidLine,
                    endsMidLine
                  })
                  return (
                    <>
                      {literal && (
                        <pre className="whitespace-pre-wrap wrap-anywhere font-mono text-sm">
                          {literal}
                        </pre>
                      )}
                      {markdown && (
                        <PackageNoteMarkdown onOpenLink={openNoteLink} content={markdown} />
                      )}
                    </>
                  )
                }
              : undefined
          }
        />
      </PreviewTextAnnotationSurface>
    )
  }

  const isArchiveMember = item.source === 'packageAttachment' && item.path.includes('/')
  const source = state.preview.content
  const skill =
    isArchiveMember && item.name === 'SKILL.md' ? parseSkillDocumentWithStatus(source) : undefined
  const normalized =
    skill?.hasFrontmatter && skill.frontmatterValid ? source.replace(/\r\n?/g, '\n') : undefined
  const metadata =
    normalized && skill
      ? normalized.slice(0, normalized.length - skill.body.length).trimEnd()
      : undefined

  return (
    <PreviewTextAnnotationSurface {...props}>
      <div
        className={
          props.presentation === 'search'
            ? 'relative w-full'
            : 'relative size-full overflow-auto bg-bg-10 p-4'
        }
      >
        {isPackageNote ? (
          <PackageNoteMarkdown onOpenLink={openNoteLink} content={state.preview.content} />
        ) : (
          <>
            {metadata && (
              <details className="group/metadata mb-3 text-xs text-muted-foreground">
                <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-md hover:text-foreground focus-visible:keyboard-focus [&::-webkit-details-marker]:hidden">
                  <ChevronRight
                    className="size-3.5 motion-safe:transition-transform group-open/metadata:rotate-90"
                    aria-hidden="true"
                  />
                  {t('Metadata')}
                </summary>
                <pre className="mt-2 overflow-auto rounded-md bg-muted p-2">{metadata}</pre>
              </details>
            )}
            <AgentMarkdown
              content={metadata && skill ? skill.body : source}
              allowMedia={!isArchiveMember}
            />
          </>
        )}
      </div>
    </PreviewTextAnnotationSurface>
  )
}
