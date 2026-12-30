import { open, realpath } from 'node:fs/promises'
import { isAbsolute, join, sep } from 'node:path'
import { z } from 'zod'
import { researchPreview, templatePreview } from './template-preview'
import { MAX_DECODED_IMAGE_PIXELS, isAnimatedPng } from '../raster-image-safety'
import { verifyMarketplacePackage } from '../skill-marketplace/package'
import {
  INTRODUCTION_TEMPLATE_MARKETPLACE_URL,
  type IntroductionTemplate
} from '../../shared/introduction-template'

const maxArchive = 16 * 1024 * 1024
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const entry = z
  .strictObject({
    type: z.literal('introduction-html'),
    id: z
      .string()
      .max(64)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    version: z
      .string()
      .max(32)
      .regex(/^\d+\.\d+\.\d+$/),
    title: z.string().trim().min(1).max(100),
    description: z.string().trim().min(1).max(500),
    archiveRoot: z.string(),
    archive: z.strictObject({
      key: z.string(),
      bytes: z.int().positive().max(maxArchive),
      sha256: digest,
      contentSha256: digest,
      fileCount: z.int().positive().max(2048),
      uncompressedBytes: z
        .int()
        .positive()
        .max(2 * maxArchive)
    }),
    output: z.strictObject({
      entry: z.literal('introduction.html'),
      assetMode: z.literal('package-relative')
    })
  })
  .refine(
    (item) =>
      item.archiveRoot === item.id &&
      item.archive.key === ['templates', item.id, item.version, 'template.zip'].join('/')
  )

const catalog = z
  .strictObject({
    schemaVersion: z.literal(1),
    templates: z.array(entry).min(1).max(100)
  })
  .refine(({ templates }) => new Set(templates.map((item) => item.id)).size === templates.length)

async function readObject(
  root: string,
  key: string,
  limit: number,
  signal: AbortSignal
): Promise<Buffer> {
  signal.throwIfAborted()
  if (isAbsolute(root)) {
    const base = await realpath(root)
    const path = await realpath(join(base, key))
    if (!path.startsWith(base + sep)) throw new Error('Invalid template path')
    const file = await open(path, 'r')
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > limit) throw new Error('Invalid template file')
      const bytes = Buffer.alloc(stat.size)
      const result = await file.read(bytes)
      if (result.bytesRead !== stat.size) throw new Error('Incomplete template file')
      return bytes
    } finally {
      await file.close()
    }
  }
  const url = new URL(key, root.endsWith('/') ? root : root + '/')
  if (url.protocol !== 'https:') throw new Error('HTTPS required')
  const response = await fetch(url, { signal, redirect: 'error' })
  if (!response.ok || !response.body) throw new Error('Template unavailable')
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.length
    if (total > limit) throw new Error('Template exceeds limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

type Loaded = {
  template: IntroductionTemplate
  cover?: (signal: AbortSignal) => Promise<string>
  preview: (signal: AbortSignal) => Promise<string>
  instructions: (signal: AbortSignal) => Promise<string>
}

export function createTemplateCatalog(root = INTRODUCTION_TEMPLATE_MARKETPLACE_URL) {
  let cached: { hash: string; text: string } | undefined
  return async (signal: AbortSignal): Promise<Loaded[]> => {
    if (!root)
      return [
        {
          template: {
            id: 'research-overview',
            version: '1.0.0',
            title: 'Research overview',
            description: 'Present the research question, key findings and supporting materials.',
            bytes: 0
          },
          preview: async () => researchPreview,
          instructions: async () =>
            'Design an editorial research overview. Use a prominent title, concise summary, section links and a responsive grid of resource cards. Omit unknown findings.'
        }
      ]
    const raw = await readObject(root, 'templates/catalog.json', 256 * 1024, signal)
    const { templates } = catalog.parse(JSON.parse(raw.toString('utf8')))
    return templates.map(({ id, version, title, description, archive }) => {
      const loadFiles = async (
        signal: AbortSignal
      ): Promise<ReturnType<typeof verifyMarketplacePackage>> => {
        const bytes = await readObject(root, archive.key, archive.bytes, signal)
        return verifyMarketplacePackage(
          bytes,
          id,
          { ...archive, skill_path: id },
          { ...archive, singleRoot: true }
        )
      }
      return {
        preview: async (signal) => templatePreview(await loadFiles(signal), title, description),
        template: { id, version, title, description, bytes: archive.bytes },
        cover: async (signal) => {
          const png = await readObject(
            root,
            `templates/${id}/${version}/cover.png`,
            16 * 1024 * 1024,
            signal
          )
          if (
            !png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
            isAnimatedPng(png)
          )
            throw new Error('Invalid template cover')
          const { default: sharp } = await import('sharp')
          signal.throwIfAborted()
          const thumbnail = await sharp(png, { limitInputPixels: MAX_DECODED_IMAGE_PIXELS })
            .resize(640, 360, { fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 85 })
            .toBuffer()
          return `data:image/webp;base64,${thumbnail.toString('base64')}`
        },
        instructions: async (signal) => {
          const hash = [id, version, archive.sha256, archive.contentSha256].join('/')
          if (cached?.hash === hash) return cached.text
          const files = await loadFiles(signal)
          const document = files.find((file) => file.relativePath === 'SKILL.md')!
          const text = new TextDecoder('utf-8', { fatal: true })
            .decode(document.content)
            .slice(0, 16384)
          cached = { hash, text }
          return text
        }
      }
    })
  }
}
