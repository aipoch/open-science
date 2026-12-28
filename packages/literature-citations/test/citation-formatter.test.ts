import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { LITERATURE_CITATION_STYLES } from '../src/contracts.js'
import { type BibliographicRecord } from '../src/contracts.js'
import { LiteratureCitationFormatter } from '../src/index.js'
import { toCslItem } from '../src/csl.js'
import { importRisFields } from '../src/citation-exchange.js'
import {
  citationResourceDirectory,
  LiteratureCitationStyleLibrary
} from '../src/citation-style-library.js'

const reference: BibliographicRecord = {
  itemType: 'journalArticle',
  title: 'Corrective Retrieval Augmented Generation',
  abstract: '',
  issuedText: '2024',
  issuedYear: 2024,
  containerTitle: 'arXiv',
  shortTitle: '',
  language: 'en',
  rights: '',
  url: '',
  extra: '',
  typeFields: { volume: '2401', pages: '15884' },
  creators: [
    { nameMode: 'person', givenName: 'Shi-Qi', familyName: 'Yan', creatorType: 'author' },
    { nameMode: 'person', givenName: 'Jia-Chen', familyName: 'Gu', creatorType: 'author' },
    { nameMode: 'person', givenName: 'Yun', familyName: 'Zhu', creatorType: 'author' },
    { nameMode: 'person', givenName: 'Zhen-Hua', familyName: 'Ling', creatorType: 'author' }
  ],
  identifiers: [{ scheme: 'doi', value: '10.48550/arXiv.2401.15884', isPrimary: true }]
}

describe('LiteratureCitationFormatter', () => {
  it.each([
    ['PT  - Preprint', 'preprint'],
    ['PT  - Journal Article\nPT  - Preprint', 'preprint'],
    ['PT  - Review\nPT  - Preprint', 'preprint'],
    ['PT  - Review', 'review'],
    ['PT  - Journal Article', 'journalArticle'],
    ['PT  - review', 'review'],
    ['', 'journalArticle']
  ])('preserves PubMed publication type for %s', async (publicationTypes, itemType) => {
    const parsed = await new LiteratureCitationFormatter().parseReferences(
      `PMID- 12345\nTI  - Publication type fixture\n${publicationTypes}\n`
    )
    expect(parsed.errors).toEqual([])
    expect(parsed.items[0]?.itemType).toBe(itemType)
  })

  it('retains surname particles in BibTeX imports, citations and RIS round trips', async () => {
    const formatter = new LiteratureCitationFormatter()
    const parsed = await formatter.parseReferences(
      '@article{names, title={Name preservation}, author={van Dijk, Jan and de la Cruz, Ana}, journal={Journal}, year={2024}}'
    )
    expect(parsed.errors).toEqual([])
    const item = parsed.items[0]!
    expect(item.creators).toMatchObject([
      { givenName: 'Jan', familyName: 'van Dijk' },
      { givenName: 'Ana', familyName: 'de la Cruz' }
    ])
    const references = [{ id: 'names', item }]
    const [formatted] = await formatter.formatReferences(references, 'vancouver', 'en-US')
    // The style can move particles after the initials; the name parts must survive.
    expect(formatted?.reference).toContain('Dijk')
    expect(formatted?.reference).toContain('van')
    expect(formatted?.reference).toContain('Cruz')
    expect(formatted?.reference).toContain('de la')
    const reimported = await formatter.parseReferences(
      await formatter.exportReferences(references, 'ris')
    )
    expect(reimported.errors).toEqual([])
    expect(reimported.items[0]?.creators).toEqual(item.creators)
  })

  it('preserves PubMed journal abbreviations through RIS export and reimport', async () => {
    const formatter = new LiteratureCitationFormatter()
    const parsed = await formatter.parseReferences(
      'PMID- 12345\nTI  - Useful paper\nJT  - Journal of Useful Results\nTA  - J Useful Results\n'
    )
    const ris = await formatter.exportReferences([{ id: 'paper', item: parsed.items[0]! }], 'ris')
    expect(ris).toContain('J2  - J Useful Results\n')
    const reimported = await formatter.parseReferences(ris)
    expect(reimported.errors).toEqual([])
    expect(reimported.items[0]).toMatchObject({
      containerTitle: 'Journal of Useful Results',
      shortTitle: '',
      typeFields: { journalAbbreviation: 'J Useful Results' }
    })
  })

  it('imports RIS journal abbreviations separately from article short titles and adjacent records', async () => {
    expect(
      importRisFields('J2  - J Useful Results\nER  - \n', {
        'title-short': 'Short paper title'
      })
    ).toMatchObject({
      'title-short': 'Short paper title',
      'container-title-short': 'J Useful Results'
    })
    const parsed = await new LiteratureCitationFormatter().parseReferences(
      'TY  - JOUR\nTI  - Useful paper\nJO  - Journal of Useful Results\nJ2  - J Useful Results\nER  - \n\n' +
        'TY  - JOUR\nTI  - Another paper\nJO  - Another Journal\nER  - \n'
    )
    expect(parsed.errors).toEqual([])
    expect(parsed.items).toHaveLength(2)
    expect(parsed.items[0]).toMatchObject({
      containerTitle: 'Journal of Useful Results',
      shortTitle: '',
      typeFields: { journalAbbreviation: 'J Useful Results' }
    })
    expect(parsed.items[1]?.typeFields).not.toHaveProperty('journalAbbreviation')
  })

  it('renders the journal abbreviation without replacing the article title in a short-title style', async () => {
    const root = await mkdtemp(join(tmpdir(), 'open-science-pubmed-csl-'))
    try {
      const styles = new LiteratureCitationStyleLibrary(join(root, 'styles'))
      const styleId = await styles.import(`<?xml version="1.0"?>
<style xmlns="http://purl.org/net/xbiblio/csl" version="1.0" class="in-text">
  <info><title>PubMed metadata regression</title><id>https://example.test/pubmed</id></info>
  <citation><layout><choose><if variable="title-short"><text variable="title-short"/></if><else><text variable="title"/></else></choose></layout></citation>
  <bibliography><layout><group delimiter=" | "><text variable="title"/><text variable="container-title-short"/></group></layout></bibliography>
</style>`)
      const formatter = new LiteratureCitationFormatter(styles)
      const { items } = await formatter.parseReferences(
        'PMID- 12345678\nTI  - A useful paper\nJT  - Journal of Useful Results\nTA  - J Useful Results\n'
      )
      const [formatted] = await formatter.formatReferences(
        [{ id: 'paper', item: items[0]! }],
        styleId,
        'en-US'
      )
      expect(formatted?.inText).toBe('A useful paper')
      expect(formatted?.reference).toContain('J Useful Results')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('preserves a PubMed day through RIS export and reimport', async () => {
    const formatter = new LiteratureCitationFormatter()
    const { items } = await formatter.parseReferences(
      'PMID- 12345678\nTI  - Dated paper\nDP  - 2024 Jan 15\n'
    )
    const ris = await formatter.exportReferences([{ id: 'dated', item: items[0]! }], 'ris')
    const imported = await formatter.parseReferences(ris)
    expect(imported.errors).toEqual([])
    expect(imported.items[0]?.issuedText).toBe('2024-1-15')
  })

  it('projects PubMed publication dates and journal abbreviations into the correct citation fields', async () => {
    const parsed = await new LiteratureCitationFormatter().parseReferences(
      'PMID- 12345678\nTI  - A useful paper\nDP  - 2024 Jan 15\nJT  - Journal of Useful Results\nTA  - J Useful Results\n'
    )
    const record = parsed.items[0]!
    expect(record.issuedText).toBe('2024 Jan 15')
    expect(record.shortTitle).toBe('')
    expect(toCslItem('paper', record)).toMatchObject({
      issued: { 'date-parts': [[2024, 1, 15]] },
      'container-title': 'Journal of Useful Results',
      'container-title-short': 'J Useful Results'
    })
    expect(toCslItem('paper', record)).not.toHaveProperty('title-short')
  })

  it.each([
    [
      'CN  - Research Consortium',
      [{ nameMode: 'organization', literalName: 'Research Consortium', creatorType: 'author' }]
    ],
    [
      'AU  - Smith JA',
      [{ nameMode: 'person', familyName: 'Smith', givenName: 'J. A.', creatorType: 'author' }]
    ],
    [
      'FAU - Smith, Jane Ann\nAU  - Smith JA\nCN  - Research Consortium\nFAU - Jones, Mary\nAU  - Jones M',
      [
        { nameMode: 'person', familyName: 'Smith', givenName: 'Jane Ann', creatorType: 'author' },
        { nameMode: 'organization', literalName: 'Research Consortium', creatorType: 'author' },
        { nameMode: 'person', familyName: 'Jones', givenName: 'Mary', creatorType: 'author' }
      ]
    ]
  ])('preserves NBIB author semantics and sequence for %s', async (authors, expected) => {
    const result = await new LiteratureCitationFormatter().parseReferences(
      `PMID- 12345\nTI  - Group authored paper\nDP  - 2024\n${authors}\n`
    )
    expect(result.errors).toEqual([])
    expect(result.items[0].creators).toEqual(expected)
  })

  it('preserves uncertain personal names and warns without dropping the record', async () => {
    const parsed = await new LiteratureCitationFormatter().parseReferences(
      'PMID- 12345\nTI  - Paper\nFAU - Unsplit Name\n'
    )
    expect(parsed.errors).toEqual([])
    expect(parsed.warnings).toEqual([['uncertain-author-name']])
    expect(parsed.items[0]).toMatchObject({
      creators: [{ nameMode: 'person', familyName: 'Unsplit Name', givenName: '' }],
      extra: 'FAU - Unsplit Name'
    })
  })

  it('does not drop unmatched abbreviated authors or collapse repeated people', async () => {
    const parsed = await new LiteratureCitationFormatter().parseReferences(
      'PMID- 12345\nTI  - Paper\nAU  - Smith JA\nFAU - Jones, Mary\nAU  - Jones M\nFAU - Jones, Mary\nAU  - Jones M\n'
    )
    expect(parsed.items[0].creators).toEqual([
      { nameMode: 'person', familyName: 'Smith', givenName: 'J. A.', creatorType: 'author' },
      { nameMode: 'person', familyName: 'Jones', givenName: 'Mary', creatorType: 'author' },
      { nameMode: 'person', familyName: 'Jones', givenName: 'Mary', creatorType: 'author' }
    ])
  })

  it('keeps adjacent people with the same surname and different initials distinct', async () => {
    const parsed = await new LiteratureCitationFormatter().parseReferences(
      'PMID- 12345\nTI  - Paper\nAU  - Smith JA\nFAU - Smith, Mary\nAU  - Smith M\n'
    )
    expect(parsed.items[0].creators).toHaveLength(2)
    expect(parsed.items[0].creators[0]).toMatchObject({ familyName: 'Smith', givenName: 'J. A.' })
    expect(parsed.items[0].creators[1]).toMatchObject({ familyName: 'Smith', givenName: 'Mary' })
  })

  it('preserves all abbreviated personal initials in formatted citations', async () => {
    const formatter = new LiteratureCitationFormatter()
    const parsed = await formatter.parseReferences(
      'PMID- 12345\nTI  - Older personal author paper\nDP  - 1998\nAU  - Smith JA\n'
    )
    const [formatted] = await formatter.formatReferences(
      [{ id: 'paper', item: parsed.items[0] }],
      'vancouver',
      'en-US'
    )
    expect(formatted.reference).toContain('Smith JA')
  })

  it('formats every pinned built-in style without network access', async () => {
    const formatter = new LiteratureCitationFormatter()

    const [apa] = await formatter.formatReferences(
      [{ id: 'crag', item: reference }],
      'apa',
      'zh-CN'
    )
    const [vancouver] = await formatter.formatReferences(
      [{ id: 'crag', item: reference }],
      'vancouver',
      'en-US'
    )
    const [mla] = await formatter.formatReferences(
      [{ id: 'crag', item: reference }],
      'mla',
      'en-US'
    )

    expect(apa).toMatchObject({
      inText: '(Yan 等, 2024)',
      reference: expect.stringContaining('Corrective Retrieval Augmented Generation')
    })
    expect(vancouver).toMatchObject({
      inText: '[1]',
      reference: expect.stringContaining('Yan S-Q')
    })
    expect(mla).toMatchObject({
      inText: expect.stringContaining('Yan'),
      reference: expect.stringContaining('Corrective Retrieval Augmented Generation')
    })

    await expect(formatter.formatStyleExample('apa')).resolves.toMatchObject({
      inText: '(Rivera & Chen, 2024)',
      reference: expect.stringContaining('Genome Editing in Human Cells')
    })

    for (const style of LITERATURE_CITATION_STYLES.filter(
      (candidate) => candidate !== 'apa' && candidate !== 'mla' && candidate !== 'vancouver'
    )) {
      await expect(
        formatter.formatReferences([{ id: 'crag', item: reference }], style, 'en-US')
      ).resolves.toEqual([
        expect.objectContaining({
          itemId: 'crag',
          inText: expect.any(String),
          reference: expect.stringContaining('Corrective Retrieval Augmented Generation')
        })
      ])
    }
  })

  it('formats references with an imported CSL style', async () => {
    const root = await mkdtemp(join(tmpdir(), 'open-science-formatter-csl-'))
    try {
      const styles = new LiteratureCitationStyleLibrary(join(root, 'styles'))
      const styleId = await styles.import(
        await readFile(join(citationResourceDirectory(), 'apa.csl'), 'utf8')
      )
      const formatter = new LiteratureCitationFormatter(styles)

      await expect(
        formatter.formatReferences([{ id: 'crag', item: reference }], styleId, 'en-US')
      ).resolves.toEqual([
        expect.objectContaining({
          itemId: 'crag',
          reference: expect.stringContaining('Corrective Retrieval Augmented Generation')
        })
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('exports the same CSL projection as BibTeX and RIS', async () => {
    const formatter = new LiteratureCitationFormatter()
    const references = [{ id: 'crag', item: reference }]

    await expect(formatter.exportReferences(references, 'bibtex')).resolves.toContain(
      '@article{crag'
    )
    await expect(formatter.exportReferences(references, 'ris')).resolves.toContain('TY  - JOUR')
  })

  it('keeps duplicate keys observable to the complete export owner instead of silently renaming them', async () => {
    const formatter = new LiteratureCitationFormatter()
    const content = await formatter.exportReferences(
      [
        { id: 'first', item: { ...reference, citationKey: 'SameKey' } },
        { id: 'second', item: { ...reference, title: 'Another paper', citationKey: 'SameKey' } }
      ],
      'bibtex'
    )
    expect(content.match(/@article\{SameKey,/gu)).toHaveLength(2)
    expect(content).not.toContain('@article{SameKeya,')
    await expect(
      formatter.exportReferences(
        [
          { id: 'first', item: { ...reference, citationKey: 'SameKey' } },
          { id: 'second', item: { ...reference, citationKey: 'SameKey' } }
        ],
        'ris'
      )
    ).resolves.toContain('TY  - JOUR')
  })

  it('isolates an invalid stored custom style from formatting, export, and record import', async () => {
    const root = await mkdtemp(join(tmpdir(), 'open-science-invalid-csl-'))
    try {
      const directory = join(root, 'styles')
      await mkdir(directory)
      const digest = 'a'.repeat(64)
      await writeFile(
        join(directory, `${digest}.csl`),
        '<style xmlns="http://purl.org/net/xbiblio/csl" version="1.0" class="in-text"><info><title>Broken style</title><id>https://example.test/styles/broken</id></info></style>'
      )
      const styles = new LiteratureCitationStyleLibrary(directory)
      const formatter = new LiteratureCitationFormatter(styles)
      const references = [{ id: 'crag', item: reference }]

      await expect(formatter.formatStyleExample(`custom:${digest}`)).rejects.toThrow()
      await expect(formatter.formatReferences(references, 'apa', 'en-US')).resolves.toEqual([
        expect.objectContaining({ inText: '(Yan et al., 2024)' })
      ])
      await expect(formatter.exportReferences(references, 'bibtex')).resolves.toContain(
        '@article{crag'
      )
      await expect(formatter.exportReferences(references, 'ris')).resolves.toContain('TY  - JOUR')
      await expect(
        formatter.parseReferences('@article{example, title={A useful paper}, year={2024}}')
      ).resolves.toMatchObject({ items: [expect.objectContaining({ title: 'A useful paper' })] })
      expect((await styles.list()).some(({ id }) => id === `custom:${digest}`)).toBe(false)
      await styles.delete(`custom:${digest}`)
      expect((await styles.list()).some(({ id }) => id === `custom:${digest}`)).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('parses BibTeX and RIS into the same Literature model', async () => {
    const formatter = new LiteratureCitationFormatter()

    await expect(
      formatter.parseReferences(`
        @article{yan2024,
          title={Corrective Retrieval Augmented Generation},
          author={Yan, Shi-Qi and Gu, Jia-Chen},
          year={2024},
          journal={arXiv},
          doi={10.48550/arXiv.2401.15884}
        }
      `)
    ).resolves.toMatchObject({
      format: 'bibtex',
      items: [
        {
          title: 'Corrective Retrieval Augmented Generation',
          issuedYear: 2024,
          citationKey: 'yan2024',
          identifiers: [{ scheme: 'doi', value: '10.48550/arXiv.2401.15884' }]
        }
      ],
      errors: [],
      truncated: false,
      scannedEntries: 1
    })

    await expect(
      formatter.parseReferences(
        'TY  - JOUR\nTI  - A useful paper\nAU  - Smith, Jane\nPY  - 2023\nER  -'
      )
    ).resolves.toMatchObject({
      format: 'ris',
      items: [{ title: 'A useful paper', issuedYear: 2023 }],
      errors: []
    })
  })

  it('preserves leading-zero BibTeX page and article numbers through imports and citations', async () => {
    const formatter = new LiteratureCitationFormatter()
    const parsed = await formatter.parseReferences(`
      @article{page-number,
        title={A page-number paper},
        author={Doe, Jane},
        year={2024},
        journal={Journal},
        pages={01234}
      }
      @article{article-number,
        title={An article-number paper},
        author={Doe, Jane},
        year={2024},
        journal={Journal},
        article-number={00567}
      }
      @article{lettered-article-number,
        title={A lettered article-number paper},
        author={Doe, Jane},
        year={2024},
        journal={Journal},
        pages={e077310}
      }
    `)

    expect(parsed.errors).toEqual([])
    expect(parsed.items).toMatchObject([
      { citationKey: 'page-number', typeFields: { pages: '01234' } },
      { citationKey: 'article-number', typeFields: { pages: '00567' } },
      { citationKey: 'lettered-article-number', typeFields: { pages: 'e077310' } }
    ])

    const references = parsed.items.map((item, index) => ({ id: `item-${index}`, item }))
    const bibtex = await formatter.exportReferences(references, 'bibtex')
    expect(bibtex).toContain('pages = {01234}')
    expect(bibtex).toContain('pages = {00567}')
    expect(bibtex).toContain('pages = {e077310}')

    const ris = await formatter.exportReferences(references, 'ris')
    expect(ris).toContain('SP  - 01234')
    expect(ris).toContain('SP  - 00567')
    expect(ris).toContain('SP  - e077310')

    const formatted = await formatter.formatReferences(
      [{ id: 'page-number', item: parsed.items[0]! }],
      'vancouver',
      'en-US'
    )
    expect(formatted[0]?.reference).toContain(':01234.')

    const letteredFormatted = await formatter.formatReferences(
      [{ id: 'lettered-article-number', item: parsed.items[2]! }],
      'vancouver',
      'en-US'
    )
    expect(letteredFormatted[0]?.reference).toContain(':e077310.')
  })

  it('parses PubMed NBIB downloads into the Literature model', async () => {
    const formatter = new LiteratureCitationFormatter()

    await expect(
      formatter.parseReferences(`PMID- 12345678
OWN - NLM
STAT- MEDLINE
PT  - Review
DP  - 2024 Jan
TI  - A useful PubMed paper
AB  - The first line of the abstract.
      The second line continues it.
FAU - Smith, Jane A
CN  - Research Consortium
JT  - Journal of Useful Results
TA  - J Useful Results
VI  - 12
IP  - 3
PG  - 44-58
LID - 10.1234/example.2024.1 [doi]
IS  - 1234-5678 (Electronic)
LA  - eng
PMC - PMC1234567
`)
    ).resolves.toMatchObject({
      format: 'nbib',
      items: [
        {
          itemType: 'review',
          title: 'A useful PubMed paper',
          abstract: 'The first line of the abstract. The second line continues it.',
          issuedText: '2024 Jan',
          issuedYear: 2024,
          containerTitle: 'Journal of Useful Results',
          shortTitle: '',
          language: 'eng',
          url: 'https://pubmed.ncbi.nlm.nih.gov/12345678/',
          typeFields: {
            volume: '12',
            issue: '3',
            pages: '44-58',
            journalAbbreviation: 'J Useful Results'
          },
          creators: [
            {
              nameMode: 'person',
              familyName: 'Smith',
              givenName: 'Jane A',
              creatorType: 'author'
            },
            {
              nameMode: 'organization',
              literalName: 'Research Consortium',
              creatorType: 'author'
            }
          ],
          identifiers: [
            { scheme: 'pmid', value: '12345678', isPrimary: true },
            { scheme: 'doi', value: '10.1234/example.2024.1', isPrimary: false },
            { scheme: 'pmcid', value: 'PMC1234567', isPrimary: false },
            { scheme: 'issn', value: '1234-5678', isPrimary: false }
          ]
        }
      ],
      errors: [],
      truncated: false,
      scannedEntries: 1
    })
  })

  it('keeps consecutive PubMed NBIB records independent', async () => {
    const formatter = new LiteratureCitationFormatter()

    await expect(
      formatter.parseReferences(`PMID- 11111111
TI  - First PubMed paper
FAU - Example, Alice
DP  - 2023
JT  - First Journal

PMID- 22222222
TI  - Second PubMed paper
FAU - Example, Bob
DP  - 2024
JT  - Second Journal
`)
    ).resolves.toMatchObject({
      format: 'nbib',
      items: [
        {
          title: 'First PubMed paper',
          issuedYear: 2023,
          containerTitle: 'First Journal',
          identifiers: [{ scheme: 'pmid', value: '11111111', isPrimary: true }]
        },
        {
          title: 'Second PubMed paper',
          issuedYear: 2024,
          containerTitle: 'Second Journal',
          identifiers: [{ scheme: 'pmid', value: '22222222', isPrimary: true }]
        }
      ],
      scannedEntries: 2
    })
  })

  it('imports at most one thousand PubMed records and reports the remaining records', async () => {
    const formatter = new LiteratureCitationFormatter()
    const content = Array.from(
      { length: 1_001 },
      (_, index) => `PMID- ${String(index + 1).padStart(8, '0')}\nTI  - Paper ${index + 1}\n`
    ).join('\n')

    const parsed = await formatter.parseReferences(content)

    expect(parsed.items).toHaveLength(1_000)
    expect(parsed.items.at(-1)?.title).toBe('Paper 1000')
    expect(parsed.scannedEntries).toBe(1_001)
    expect(parsed.truncated).toBe(true)
  })
})

it('lists and formats read-only team styles and releases them on team switch and logout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'open-science-team-csl-'))
  try {
    let active: string | null = join(root, 'team-one')
    const other = join(root, 'team-two')
    await Promise.all([mkdir(active), mkdir(other)])
    const apa = await readFile(join(citationResourceDirectory(), 'apa.csl'), 'utf8')
    const mla = await readFile(join(citationResourceDirectory(), 'mla.csl'), 'utf8')
    await Promise.all([
      writeFile(join(active, 'apa.csl'), apa),
      writeFile(join(active, 'broken.csl'), '<style>'),
      writeFile(join(other, 'mla.csl'), mla)
    ])
    const styles = new LiteratureCitationStyleLibrary(join(root, 'custom'), {
      getTeamStylesDir: () => active
    })
    const formatter = new LiteratureCitationFormatter(styles)
    const [first, ...extra] = (await styles.list()).filter(({ source }) => source === 'team')
    expect(extra).toEqual([])
    expect(first.id).toMatch(/^team:[a-f0-9]{64}$/u)
    await expect(formatter.formatStyleExample(first.id)).resolves.toMatchObject({
      reference: expect.any(String)
    })
    await expect(styles.delete(first.id)).rejects.toThrow('Only imported CSL styles')
    await expect(styles.import(apa + '\n')).rejects.toThrow('managed by the team')

    active = other
    const [second] = (await styles.list()).filter(({ source }) => source === 'team')
    expect(second.id).not.toBe(first.id)
    await expect(formatter.formatStyleExample(first.id)).rejects.toThrow()
    await expect(formatter.formatStyleExample(second.id)).resolves.toMatchObject({
      reference: expect.any(String)
    })
    active = null
    expect((await styles.list()).some(({ source }) => source === 'team')).toBe(false)
    await expect(formatter.formatStyleExample(second.id)).rejects.toThrow()
    await expect(styles.import(apa)).resolves.toMatch(/^custom:/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
