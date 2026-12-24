import { describe, expect, it } from 'vitest'

import {
  getPreviewFormat,
  getPreviewFormatForFile,
  hasPreviewRenderer,
  getPreviewThumbnailReadEncoding
} from './preview-support'

describe('preview support format detection', () => {
  it.each([
    ['png', undefined, 'image'],
    ['jpg', undefined, 'image'],
    ['jpeg', undefined, 'image'],
    ['gif', undefined, 'image'],
    ['webp', undefined, 'image'],
    ['svg', undefined, 'image'],
    ['tif', undefined, 'tiff'],
    ['tiff', undefined, 'tiff'],
    ['mp4', undefined, 'video'],
    ['m4v', 'application/octet-stream', 'video'],
    ['webm', undefined, 'video'],
    ['iqtree', undefined, 'text'],
    ['nwk', undefined, 'text'],
    ['state', undefined, 'text'],
    ['tree', undefined, 'text'],
    ['treefile', undefined, 'text'],
    ['txt', undefined, 'text'],
    ['log', undefined, 'text'],
    ['md', undefined, 'markdown'],
    ['markdown', undefined, 'markdown'],
    ['csv', undefined, 'csv'],
    ['tsv', undefined, 'csv'],
    ['fasta', undefined, 'fasta'],
    ['fa', undefined, 'fasta'],
    ['fna', undefined, 'fasta'],
    ['faa', undefined, 'fasta'],
    ['json', undefined, 'json'],
    ['pdb', undefined, 'pdb'],
    ['mol', undefined, 'molecule'],
    ['sdf', undefined, 'molecule'],
    ['smi', undefined, 'molecule'],
    ['smiles', undefined, 'molecule'],
    ['rxn', undefined, 'molecule'],
    ['docx', undefined, 'word'],
    ['xls', undefined, 'spreadsheet'],
    ['xlsx', undefined, 'spreadsheet'],
    ['pptx', undefined, 'presentation'],
    ['html', undefined, 'html'],
    ['htm', undefined, 'html'],
    ['tex', undefined, 'code'],
    ['bib', undefined, 'code'],
    ['bibtex', undefined, 'code'],
    ['py', undefined, 'code'],
    ['r', undefined, 'code'],
    ['js', undefined, 'code'],
    ['ts', undefined, 'code'],
    ['tsx', undefined, 'code'],
    ['css', undefined, 'code'],
    ['sh', undefined, 'code'],
    ['bash', undefined, 'code']
  ])('maps .%s files to %s previews', (extension, mimeType, expectedFormat) => {
    expect(getPreviewFormat(extension, mimeType)).toBe(expectedFormat)
  })

  it.each([
    ['application/json', 'json'],
    ['text/html', 'html'],
    ['text/csv', 'csv'],
    ['image/png', 'image'],
    ['image/tiff', 'tiff'],
    ['image/x-tiff', 'tiff'],
    ['video/mp4', 'video'],
    ['video/webm', 'video'],
    ['text/markdown', 'markdown'],
    ['chemical/x-pdb', 'pdb'],
    ['chemical/x-mdl-rxnfile', 'molecule'],
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'word'],
    ['application/vnd.ms-excel', 'spreadsheet'],
    ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'spreadsheet'],
    ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'presentation'],
    ['application/xml', 'text'],
    ['application/atom+xml', 'text'],
    ['text/plain', 'text']
  ])('uses mime type %s when the extension is not enough', (mimeType, expectedFormat) => {
    expect(getPreviewFormat('', mimeType)).toBe(expectedFormat)
  })

  it('falls back to unknown for unsupported extensions and legacy Word documents', () => {
    expect(getPreviewFormat('zip', 'application/zip')).toBe('unknown')
    expect(getPreviewFormat('avi', 'video/x-msvideo')).toBe('unknown')
    expect(getPreviewFormat('doc')).toBe('unknown')
    expect(
      getPreviewFormat(
        'doc',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      )
    ).toBe('unknown')
    expect(getPreviewFormat('', 'application/msword')).toBe('unknown')
    expect(
      getPreviewFormat(
        'ppt',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation'
      )
    ).toBe('unknown')
  })

  it('derives the preview format from source-neutral file metadata', () => {
    expect(hasPreviewRenderer({ name: 'data', mimeType: 'text/csv' })).toBe(true)
    expect(hasPreviewRenderer({ name: 'plot.constructor' })).toBe(false)
    expect(hasPreviewRenderer({ name: 'example.zip' })).toBe(false)
    expect(getPreviewFormatForFile({ name: 'results.csv', mimeType: 'text/plain' })).toBe('csv')
    expect(getPreviewFormatForFile({ name: 'analysis.treefile' })).toBe('text')
    expect(getPreviewFormatForFile({ name: 'analysis.R' })).toBe('code')
  })

  it.each([
    ['image', undefined],
    ['csv', 'utf8'],
    ['fasta', 'utf8'],
    ['code', 'utf8'],
    ['text', 'utf8'],
    ['pdf', undefined],
    ['word', undefined],
    ['spreadsheet', undefined],
    ['presentation', undefined],
    ['unknown', undefined]
  ] as const)('uses %s preview encoding %s', (format, expectedEncoding) => {
    expect(getPreviewThumbnailReadEncoding(format)).toBe(expectedEncoding)
  })
})
