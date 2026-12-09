import { readFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import { externalAcpAvailable } from '../test/acp-agent-runtime'
import { compactDesktopPackageModules } from './desktop-package-modules.mjs'
import { shareDesktopPdfLibPako } from './desktop-pdf-lib.mjs'
import {
  assertBackendImports,
  assertNoInstalledElectron,
  backendDependencyIncludes,
  createDesktopDependencyFilter,
  desktopBackendDependencies,
  desktopBackendPeerDependencies,
  desktopBundledDependencies,
  desktopExternalClosure,
  generatedPrismaIncludes,
  isElectronPackage,
  isBackendRuntimeDependency,
  isShippableDependencyPath,
  inlineDesktopDependencyMaps,
  prismaEngineFilenames
} from './backend-dependencies.mjs'

it('distinguishes driver source from a nested installed Electron package', async () => {
  const root = await mkdtemp(join(tmpdir(), 'archive-electron-'))
  try {
    const driver = join(root, 'node_modules', 'playwright-core')
    await mkdir(join(driver, 'lib', 'server', 'electron'), { recursive: true })
    await assertNoInstalledElectron(root)
    const dependency = join(driver, 'node_modules', '@electron', 'remote')
    await mkdir(dependency, { recursive: true })
    await expect(assertNoInstalledElectron(root)).rejects.toThrow(dependency)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('stages dynamically loaded connector providers in the desktop backend', () => {
  const external = desktopExternalClosure(process.cwd())
  expect(external).toContain('@aipoch/connector-builtins')
  expect(external).toContain('@modelcontextprotocol/sdk')
  expect(external).toContain('diff')
})

it('bundles desktop JS while preserving incoming type references and ambient declarations', async () => {
  const stage = await mkdtemp(join(await realpath(tmpdir()), 'desktop-module-stage-'))
  const pkg = join(stage, 'node_modules/@aipoch/pdf-translation')
  const dist = join(pkg, 'dist')
  try {
    await mkdir(dist, { recursive: true })
    await writeFile(
      join(pkg, 'package.json'),
      JSON.stringify({
        name: '@aipoch/pdf-translation',
        type: 'module',
        exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } }
      })
    )
    for (const [file, contents] of Object.entries({
      'index.js': "export { answer } from './internal.js'",
      'internal.js': 'export const answer = 42',
      'checkpoint-store.js': 'export {}',
      'local-contract.js': 'export {}',
      'index.d.ts': "export type { Answer } from './public.js'",
      'public.d.ts': 'export type Answer = number',
      'internal.d.ts': 'export declare const answer: number',
      'referenced.d.ts': 'export type External = string',
      'ambient.d.ts': 'interface DesktopGlobal {}'
    }))
      await writeFile(join(dist, file), contents)
    await writeFile(
      join(stage, 'consumer.d.ts'),
      "export type { External } from './node_modules/@aipoch/pdf-translation/dist/referenced.js'"
    )
    await compactDesktopPackageModules(stage, new Map([[pkg, '1']]))
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "import { answer } from '@aipoch/pdf-translation'; console.log(answer)"
      ],
      { cwd: stage }
    )
    expect(stdout.trim()).toBe('42')
    const files = await readdir(dist)
    expect(files).toEqual(
      expect.arrayContaining([
        'index.d.ts',
        'public.d.ts',
        'referenced.d.ts',
        'ambient.d.ts',
        'local-contract.js',
        'checkpoint-store.js'
      ])
    )
    expect(files).not.toContain('internal.d.ts')
    expect(files).not.toContain('internal.js')
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
})

describe('generated native Prisma payload', () => {
  it.each(['/', '\\'])('preserves native runtime and SDK types (%s)', (separator) => {
    for (const platform of ['darwin', 'linux', 'win32']) {
      for (const arch of platform === 'win32' ? ['x64'] : ['x64', 'arm64']) {
        const target = { platform, arch }
        for (const desktop of [false, true]) {
          const options = { ...target, desktop }
          expect(generatedPrismaIncludes('query_engine_bg.wasm', options)).toBe(false)
          for (const file of ['index.d.ts', 'default.d.ts', 'nested/client.d.ts.map'])
            expect(generatedPrismaIncludes(file.replaceAll('/', separator), options)).toBe(!desktop)
          for (const file of [
            'index.js',
            'default.js',
            'package.json',
            'schema.prisma',
            'LICENSE',
            'query_engine_bg.js',
            'unknown.wasm',
            'nested/runtime.js',
            ...prismaEngineFilenames(platform, arch)
          ])
            expect(generatedPrismaIncludes(file.replaceAll('/', separator), options)).toBe(true)
          expect(generatedPrismaIncludes('libquery_engine-foreign.so.node', options)).toBe(false)
        }
      }
    }
  })
})

it('embeds audited dependency maps without changing executable bytes or mapped exceptions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-inline-map-'))
  try {
    const manifest = { name: 'ajv', version: '8.20.0' }
    const code = 'throw new Error("mapped fixture")\n//# sourceMappingURL=entry.cjs.map\n'
    const map = JSON.stringify({
      version: 3,
      sources: ['original.ts'],
      sourcesContent: ['throw new Error("mapped fixture")'],
      names: [],
      mappings: 'AAAA'
    })
    await writeFile(join(root, 'entry.cjs'), code)
    await writeFile(join(root, 'entry.cjs.map'), map)
    const stack = async (): Promise<string> => {
      try {
        await promisify(execFile)(process.execPath, [
          '--enable-source-maps',
          join(root, 'entry.cjs')
        ])
        throw new Error('Expected fixture failure')
      } catch (error) {
        return (error as { stderr: string }).stderr
      }
    }
    const before = await stack()
    expect(before).toContain('original.ts:1:1')
    expect(await inlineDesktopDependencyMaps({ ...manifest, version: '8.20.1' }, root)).toBe(0)
    expect(await readFile(join(root, 'entry.cjs'), 'utf8')).toBe(code)
    expect(await inlineDesktopDependencyMaps(manifest, root)).toBe(1)
    expect(await stack()).toBe(before)
    const after = await readFile(join(root, 'entry.cjs'), 'utf8')
    expect(after).toBe(
      code.replace(
        'entry.cjs.map',
        `data:application/json;base64,${Buffer.from(map).toString('base64')}`
      )
    )
    expect(await readdir(root)).toEqual(['entry.cjs'])
    expect(await inlineDesktopDependencyMaps(manifest, root)).toBe(0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('preserves every real audited module and diagnostic map byte when embedding maps', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-real-maps-'))
  try {
    for (const [name, count] of [
      ['@modelcontextprotocol/sdk', 174],
      ['ajv', 106],
      ['tar', 62],
      ['@agentclientprotocol/sdk', 55]
    ] as const) {
      const source = join(process.cwd(), 'node_modules', name)
      const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
      const target = join(root, name)
      const includes = createDesktopDependencyFilter(manifest)
      await cp(source, target, {
        recursive: true,
        dereference: true,
        filter: async (file) => {
          const path = relative(source, file)
          return (
            backendDependencyIncludes(manifest, path) &&
            includes(path, (await stat(file)).isDirectory())
          )
        }
      })
      const before = new Map<string, Buffer>()
      for (const file of await readdir(target, { recursive: true })) {
        if ((await stat(join(target, file))).isFile())
          before.set(file, await readFile(join(target, file)))
      }
      expect(await inlineDesktopDependencyMaps(manifest, target)).toBe(count)
      let changed = 0
      for (const [file, bytes] of before) {
        const current = await readFile(join(target, file)).catch((error) => {
          if (error.code !== 'ENOENT') throw error
          return undefined
        })
        if (!current) {
          expect(file).toMatch(/\.(?:js|mjs|cjs)\.map$/)
          expect(before.has(file.slice(0, -4))).toBe(true)
          continue
        }
        if (current.equals(bytes)) continue
        const code = bytes.toString('utf8')
        const map = before.get(`${file}.map`)!
        const match = code.match(/\/\/# sourceMappingURL=([^\s]+)(\r?\n)?$/)!
        expect(current.toString('utf8')).toBe(
          code.slice(0, match.index) +
            match[0].replace(match[1], `data:application/json;base64,${map.toString('base64')}`)
        )
        changed++
      }
      expect(changed).toBe(count)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30000)

it('preserves unsupported and non-adjacent maps and untouched package versions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-map-fallback-'))
  try {
    for (const [file, text] of Object.entries({
      'remote.js': '//# sourceMappingURL=https://example.test/remote.js.map',
      'parent.js': '//# sourceMappingURL=../parent.js.map',
      'missing.js': '//# sourceMappingURL=missing.js.map',
      'indexed.js': '//# sourceMappingURL=indexed.js.map',
      'indexed.js.map': JSON.stringify({ version: 3, sections: [] }),
      'invalid.js': '//# sourceMappingURL=invalid.js.map',
      'invalid.js.map': '{}',
      'malformed.js': '//# sourceMappingURL=malformed.js.map',
      'malformed.js.map': 'not JSON',
      'null.js': '//# sourceMappingURL=null.js.map',
      'null.js.map': 'null',
      'LICENSE.map': 'redistribution notice'
    }))
      await writeFile(join(root, file), text)
    const snapshot = await Promise.all(
      (await readdir(root)).map(async (file) => [file, await readFile(join(root, file), 'utf8')])
    )
    expect(
      await inlineDesktopDependencyMaps({ name: '@aipoch/test', version: '8.20.0' }, root)
    ).toBe(0)
    expect(await inlineDesktopDependencyMaps({ name: 'ajv', version: '8.20.0' }, root)).toBe(0)
    expect(
      await Promise.all(
        (await readdir(root)).map(async (file) => [file, await readFile(join(root, file), 'utf8')])
      )
    ).toEqual(snapshot)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

describe('desktop-only dependency contents', () => {
  it('shares identical PDF compression code without changing backend root resolution', async () => {
    const stage = await realpath(await mkdtemp(join(tmpdir(), 'desktop-pako-')))
    const modules = join(stage, 'node_modules')
    const fonts = join(modules, '@pdf-lib/standard-fonts')
    const upng = join(modules, '@pdf-lib/upng')
    const copies = [fonts, upng].map((dir) => join(dir, 'node_modules/pako'))
    const installed = new Map([
      [fonts, '1.0.0'],
      [upng, '1.0.1']
    ])
    const resolvePako = (dir: string): string =>
      createRequire(join(dir, 'index.cjs')).resolve('pako')
    try {
      for (const dir of [...copies, join(modules, 'pako')]) {
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, 'index.js'), 'original')
      }
      for (const copy of copies) installed.set(copy, '1.0.11')
      await writeFile(join(copies[1], 'index.js'), 'modified')
      await shareDesktopPdfLibPako(stage, installed)
      expect(await readFile(join(copies[1], 'index.js'), 'utf8')).toBe('modified')
      await writeFile(join(copies[1], 'index.js'), 'original')
      const sibling = join(modules, '@pdf-lib/another-consumer')
      installed.set(sibling, '1')
      await shareDesktopPdfLibPako(stage, installed)
      expect(await stat(copies[1])).toBeDefined()
      installed.delete(sibling)
      await shareDesktopPdfLibPako(stage, installed)
      const shared = join(modules, '@pdf-lib/node_modules/pako')
      expect(installed.get(shared)).toBe('1.0.11')
      for (const dir of [fonts, upng]) expect(resolvePako(dir)).toBe(join(shared, 'index.js'))
      expect(resolvePako(stage)).toBe(join(modules, 'pako/index.js'))
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  })

  it.each(['/', '\\'])(
    'prunes audited unused distributions but preserves runtime assets (%s)',
    (separator) => {
      for (const [name, version, removed, retained] of [
        ['@pdf-lib/standard-fonts', '1.0.0', 'es/Font.js', 'lib/Font.js'],
        ['@pdf-lib/upng', '1.0.1', 'dist/UPNG.js', 'cjs/UPNG.js'],
        ['@xmldom/xmldom', '0.8.15', 'lib/.eslintrc.yml', 'lib/dom.js'],
        ['ajv', '8.20.0', '.runkit_example.js', 'dist/ajv.js'],
        ['diff', '9.0.0', 'dist/diff.min.js', 'libesm/index.js'],
        ['fast-uri', '3.1.9', 'benchmark/benchmark.mjs', 'lib/utils.js'],
        ['is-url', '1.2.4', '.travis.yml', 'index.js'],
        ['json-schema-traverse', '1.0.0', 'spec/fixtures/schema.js', 'index.js'],
        ['lottie-web', '5.13.0', 'build/player/esm/lottie.min.js', 'build/player/lottie.js'],
        ['marked', '17.0.6', 'lib/marked.umd.js.map', 'lib/marked.esm.js.map'],
        ['papaparse', '5.7.0', 'player/player.js', 'papaparse.js'],
        ['tesseract.js', '6.0.1', 'src/worker/browser/index.js', 'src/worker/node/index.js'],
        ['tesseract.js', '6.0.1', 'dist/worker.min.js', 'dist/worker.min.js.LICENSE.txt'],
        ['zlibjs', '0.3.1', 'bin/node-zlib.dev.js', 'bin/node-zlib.js'],
        ['openchemlib', '9.25.0', 'dist/openchemlib.debug.js', 'dist/openchemlib.js'],
        ['tesseract.js-core', '6.1.2', 'tesseract-core.wasm.js', 'tesseract-core.wasm'],
        ['web-tree-sitter', '0.26.13', 'debug/web-tree-sitter.wasm', 'web-tree-sitter.wasm'],
        ['styled-exceljs', '0.21.6', 'dist/xlsx.full.min.js', 'dist/cpexcel.js'],
        ['styled-exceljs', '0.21.6', 'dist/xlsx.full.min.map', 'xlsx.js'],
        ['styled-exceljs', '0.21.6', 'dist/xlsx.extendscript.js', 'dist/xlsx.zahl.mjs'],
        ['pdfjs-dist', '5.4.624', 'legacy/build/pdf.min.mjs', 'legacy/build/pdf.mjs'],
        ['pdfjs-dist', '5.4.624', 'legacy/build/pdf.worker.min.mjs', 'legacy/build/pdf.worker.mjs'],
        ['@embedpdf/pdfium', '2.15.1', 'dist/index.browser.js', 'dist/pdfium.wasm'],
        ['pako', '1.0.11', 'dist/pako.js', 'lib/inflate.js'],
        ['pako', '0.2.9', 'dist/pako.min.js', 'index.js']
      ]) {
        const manifest = { name, version, exports: { './variant': `./${removed}` } }
        const filter = createDesktopDependencyFilter(manifest)
        expect(filter(removed.replaceAll('/', separator), false)).toBe(false)
        expect(filter(retained.replaceAll('/', separator), false)).toBe(true)
        expect(backendDependencyIncludes(manifest, removed)).toBe(true)
        expect(
          createDesktopDependencyFilter({ ...manifest, version: 'future' })(removed, false)
        ).toBe(true)
        for (const file of [
          'debug/LICENSE',
          'dist/NOTICE.txt',
          'lite/licenses/third-party.txt',
          'unknown.js',
          'index.js.map'
        ])
          expect(filter(file.replaceAll('/', separator), false)).toBe(true)
        expect(filter('debug', true)).toBe(true)
      }
    }
  )

  it('runs spreadsheet, molecule, parser, PDF and tokenizer operations from filtered packages', async () => {
    await mkdir('node_modules/.cache', { recursive: true })
    const root = await mkdtemp(join(process.cwd(), 'node_modules/.cache/desktop-variants-'))
    try {
      for (const name of [
        'styled-exceljs',
        'openchemlib',
        'web-tree-sitter',
        'pdfjs-dist',
        '@embedpdf/pdfium',
        'tiktoken',
        '@anthropic-ai/tokenizer'
      ]) {
        const source = join(process.cwd(), 'node_modules', name)
        const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
        const filter = createDesktopDependencyFilter(manifest)
        await cp(source, join(root, 'node_modules', name), {
          recursive: true,
          filter: async (path) => filter(relative(source, path), (await stat(path)).isDirectory())
        })
      }
      for (const [parent, alias] of [
        ['unicode-trie', 'pako-old'],
        ['pdf-lib', 'pako-pdf']
      ]) {
        const source = join(process.cwd(), 'node_modules', parent, 'node_modules/pako')
        const filter = createDesktopDependencyFilter(
          JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
        )
        await cp(source, join(root, 'node_modules', alias), {
          recursive: true,
          filter: async (path) => filter(relative(source, path), (await stat(path)).isDirectory())
        })
      }
      await cp('packages/notebook-syntax/assets/tree-sitter-python.wasm', join(root, 'python.wasm'))
      await writeFile(
        join(root, 'verify.mjs'),
        `
        import assert from 'node:assert/strict';
        import { createRequire } from 'node:module';
        import { readFileSync } from 'node:fs';
        const require = createRequire(import.meta.url);
        for (const name of ['pako-old', 'pako-pdf']) {
          const pako = require(name);
          const bytes = new TextEncoder().encode('Scientific 科学');
          assert.deepEqual(new Uint8Array(pako.inflate(pako.deflate(bytes))), bytes);
        }
        for (const xlsx of [require('styled-exceljs'), await import('styled-exceljs')]) {
          const rows = [['Journal', 'Count'], ['科学', 42]];
          for (const bookType of ['xlsx', 'xls', 'ods']) {
            const book = xlsx.utils.book_new();
            xlsx.utils.book_append_sheet(book, xlsx.utils.aoa_to_sheet(rows), 'Data');
            const loaded = xlsx.read(xlsx.write(book, {type: 'buffer', bookType}), {type: 'buffer'});
            assert.deepEqual(xlsx.utils.sheet_to_json(loaded.Sheets.Data, {header: 1}), rows);
          }
        }
        await import('styled-exceljs/dist/cpexcel.full.mjs');
        await import('styled-exceljs/dist/xlsx.zahl.mjs');
        const {Molecule} = await import('openchemlib');
        const molecule = Molecule.fromSmiles('CCO');
        assert.equal(molecule.getAllAtoms(), 3);
        assert.match(molecule.toSVG(200, 100), /<svg/);
        const {fileURLToPath} = await import('node:url');
        const {Parser, Language} = await import('web-tree-sitter');
        await Parser.init();
        const language = await Language.load(fileURLToPath(new URL('./python.wasm', import.meta.url)));
        const parser = new Parser(); parser.setLanguage(language);
        const tree = parser.parse('answer = 42');
        assert.equal(tree.rootNode.type, 'module');
        assert.equal(tree.rootNode.hasError, false); tree.delete(); parser.delete();
        const {init} = await import('@embedpdf/pdfium');
        const pdf = await init({thisProgram: 'packaging-test', wasmBinary: readFileSync(require.resolve('@embedpdf/pdfium/pdfium.wasm'))});
        pdf.PDFiumExt_Init();
        const document = pdf.FPDF_CreateNewDocument();
        const page = pdf.FPDFPage_New(document, 0, 200, 100);
        assert.equal(pdf.FPDF_GetPageCount(document), 1);
        const writer = pdf.PDFiumExt_OpenFileWriter();
        let bytes;
        try {
          assert.ok(pdf.FPDF_SaveAsCopy(document, writer, 2));
          const size = pdf.PDFiumExt_GetFileWriterSize(writer);
          assert.ok(size > 0);
          const pointer = pdf.pdfium.wasmExports.malloc(size);
          try {
            pdf.PDFiumExt_GetFileWriterData(writer, pointer, size);
            bytes = pdf.pdfium.HEAPU8.slice(pointer, pointer + size);
          } finally {
            pdf.pdfium.wasmExports.free(pointer);
          }
        } finally {
          pdf.PDFiumExt_CloseFileWriter(writer);
          pdf.FPDF_ClosePage(page);
          pdf.FPDF_CloseDocument(document);
          pdf.FPDF_DestroyLibrary();
        }
        const {getDocument} = await import('pdfjs-dist/legacy/build/pdf.mjs');
        const parsed = await getDocument({data: bytes}).promise;
        try {
          assert.equal(parsed.numPages, 1);
          const parsedPage = await parsed.getPage(1);
          assert.equal(parsedPage.getViewport({scale: 1}).width, 200);
          assert.deepEqual((await parsedPage.getTextContent()).items, []);
        } finally {
          await parsed.destroy();
        }
        for (const tokenizer of [require('tiktoken'), await import('tiktoken')]) {
          const encoder = tokenizer.get_encoding('cl100k_base');
          assert.equal(new TextDecoder().decode(encoder.decode(encoder.encode('Scientific 科学'))), 'Scientific 科学');
          encoder.free();
        }
        // The backend's Anthropic tokenizer loads tiktoken/lite at startup, not the root entry.
        for (const tokenizer of [require('@anthropic-ai/tokenizer'), await import('@anthropic-ai/tokenizer')]) {
          const text = 'Scientific 科学';
          const encoder = tokenizer.getTokenizer();
          try {
            assert.equal(new TextDecoder().decode(encoder.decode(encoder.encode(text))), text);
            assert.equal(tokenizer.countTokens(text), encoder.encode(text).length);
          } finally {
            encoder.free();
          }
        }
      `
      )
      await promisify(execFile)(process.execPath, [join(root, 'verify.mjs')], { timeout: 30_000 })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 40_000)

  it('rejects optional agent runtimes and external consumers of bundled i18next during staging', async () => {
    const root = await mkdtemp(join(tmpdir(), 'desktop-bundle-consumer-'))
    const put = async (file: string, content: string): Promise<void> => {
      await mkdir(dirname(join(root, file)), { recursive: true })
      await writeFile(join(root, file), content)
    }
    try {
      for (const file of [
        'scripts/stage-backend.mjs',
        'scripts/backend-dependencies.mjs',
        'scripts/build-notebook-host.mjs',
        'scripts/desktop-pdf-lib.mjs',
        'scripts/desktop-pdfjs.mjs',
        'scripts/desktop-pdfjs-reader.mjs',
        'scripts/desktop-dependency-chains.mjs',
        'scripts/sync-file-evidence-codec.mjs',
        'src/main/artifacts/file-evidence-codec.mjs',
        'resources/claude-acp/@agentclientprotocol+claude-agent-acp+0.70.0.patch'
      ])
        await put(file, await readFile(join(process.cwd(), file), 'utf8'))
      // These helpers take explicit staging roots and resolve their build tools from the checkout.
      for (const name of ['pack-web-assets', 'desktop-film-compiler', 'desktop-package-modules']) {
        const helper = pathToFileURL(join(process.cwd(), 'scripts', name + '.mjs')).href
        await put(`scripts/${name}.mjs`, `export * from ${JSON.stringify(helper)}`)
      }
      await put('package.json', JSON.stringify({ dependencies: { i18next: '1', consumer: '1' } }))
      await put('packages/open-science/package.json', '{}')
      await put('out/backend/dependencies.json', '[]')
      if (process.platform === 'win32')
        await put(
          'packages/notebook-network-sandbox/vendor/windows/build.mjs',
          '// Native compilation is covered separately; this fixture stages synthetic helper assets.\n'
        )
      const stage = (): Promise<unknown> =>
        promisify(execFile)(
          process.execPath,
          [join(root, 'scripts/stage-backend.mjs'), '--desktop'],
          { cwd: root, timeout: 10_000 }
        )
      // The old default output must not silently substitute for a missing desktop build.
      await expect(stage()).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining('desktop-backend-build')
      })
      for (const [name, separator] of [
        ['@agentclientprotocol/codex-acp', '\\'],
        ['@earendil-works/pi-coding-agent', '/'],
        ['@tencent-ai/codebuddy-code', '/'],
        ['opencode-linux-x64-baseline', '/'],
        ['@anthropic-ai/claude-code-darwin-arm64', '/']
      ]) {
        const input = `node_modules/consumer/node_modules/${name}/index.js`.replaceAll(
          '/',
          separator
        )
        await put(
          'out/desktop-backend-build/dependencies.json',
          JSON.stringify([{ inputs: { [input]: {} }, outputs: {} }])
        )
        await expect(stage()).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining('Optional agent runtime leaked into the backend: ' + name)
        })
      }
      await put(
        'out/desktop-backend-build/dependencies.json',
        JSON.stringify([
          {
            inputs: { 'node_modules/i18next/dist/cjs/i18next.js': { imports: [] } },
            outputs: { 'index.cjs': { imports: [] } }
          }
        ])
      )
      const platform = { win32: 'win', darwin: 'mac', linux: 'linux' }[process.platform]
      for (const file of [
        'resources/claude-acp/package.json',
        'out/pi-bootstrap/bootstrap.mjs',
        'out/pi-bootstrap/permission-guard.mjs',
        'out/pi-bootstrap/package-lock.json',
        'out/web/index.html',
        'out/web/assets/module.js',
        'LICENSE',
        'packages/open-science/README.md',
        'packages/open-science/CLI.md',
        `resources/bin/${platform}/${process.arch}/micromamba${process.platform === 'win32' ? '.exe' : ''}`,
        ...(process.platform === 'win32'
          ? [
              `resources/bin/win/${process.arch}/micromamba-compat.exe`,
              `packages/notebook-network-sandbox/vendor/windows/${process.arch}/fixture.exe`,
              'packages/notebook-network-sandbox/vendor/wsl2/manifest.json'
            ]
          : [])
      ])
        await put(file, 'synthetic fixture')
      await put(
        'node_modules/consumer/package.json',
        JSON.stringify({ name: 'consumer', version: '1', dependencies: { '@openai/codex': '1' } })
      )
      await expect(stage()).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(
          'Optional agent runtime leaked into the backend: @openai/codex'
        )
      })
      await put(
        'node_modules/consumer/package.json',
        JSON.stringify({ name: 'consumer', version: '1', dependencies: { i18next: '1' } })
      )
      await expect(stage()).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining('requires bundled i18next')
      })
      await expect(
        stat(join(root, 'out/desktop-backend/out/backend/dependencies.json'))
      ).rejects.toMatchObject({ code: 'ENOENT' })
      expect(
        await readFile(join(root, 'out/desktop-backend-build/dependencies.json'), 'utf8')
      ).toContain('i18next')
      for (const file of ['bootstrap.mjs', 'permission-guard.mjs', 'package-lock.json'])
        expect(
          await readFile(join(root, 'out/desktop-backend/out/pi-bootstrap', file), 'utf8')
        ).toBe('synthetic fixture')
      for (const name of process.platform === 'win32'
        ? ['micromamba.exe', 'micromamba-compat.exe']
        : ['micromamba'])
        expect(await readFile(join(root, 'out/desktop-backend/resources', name), 'utf8')).toBe(
          'synthetic fixture'
        )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each(['/', '\\'])(
    'omits i18next only after compilation proves it is inlined (%s)',
    (separator) => {
      const dependencies = { i18next: '25.10.10', 'external-package': '1' }
      const metadata = [
        {
          inputs: {
            ['node_modules/i18next/dist/cjs/i18next.js'.replaceAll('/', separator)]: { imports: [] }
          },
          outputs: { 'index.cjs': { imports: [] } }
        }
      ]
      expect([...desktopBundledDependencies(metadata)]).toEqual(['i18next'])
      expect(desktopBackendDependencies(dependencies, metadata)).toEqual(['external-package'])
      expect(desktopBackendDependencies(dependencies, [{ inputs: {}, outputs: {} }])).toEqual(
        Object.keys(dependencies)
      )
      expect(() =>
        desktopBackendDependencies(dependencies, [
          ...metadata,
          {
            inputs: {},
            outputs: { 'worker.cjs': { imports: [{ path: 'i18next', external: true }] } }
          }
        ])
      ).toThrow('cannot mix bundled and external i18next')
    }
  )

  it('omits only the audited type-only peer edge, retaining new versions and other consumers', () => {
    const manifest = {
      name: '@anthropic-ai/claude-agent-sdk',
      version: '0.3.232',
      peerDependencies: {
        '@anthropic-ai/sdk': '>=0.93.0',
        '@modelcontextprotocol/sdk': '^1.29.0',
        zod: '^4.0.0'
      }
    }
    expect(desktopBackendPeerDependencies(manifest)).toEqual(['zod'])
    for (const other of [
      { ...manifest, version: '0.3.233' },
      { ...manifest, name: 'another-consumer' }
    ])
      expect(desktopBackendPeerDependencies(other)).toEqual([
        '@anthropic-ai/sdk',
        '@modelcontextprotocol/sdk',
        'zod'
      ])
    expect(Object.keys(manifest.peerDependencies)).toEqual([
      '@anthropic-ai/sdk',
      '@modelcontextprotocol/sdk',
      'zod'
    ])
    expect(isBackendRuntimeDependency('@anthropic-ai/sdk', manifest.name)).toBe(true)
    expect(
      desktopBackendDependencies({ '@anthropic-ai/sdk': '1' }, [{ inputs: {}, outputs: {} }])
    ).toEqual(['@anthropic-ai/sdk'])
  })

  it.runIf(externalAcpAvailable('claude'))(
    'runs Claude transcript and SDK MCP behavior with API SDK loading forbidden',
    async () => {
      const script = `
      import assert from 'node:assert/strict'
      import { registerHooks } from 'node:module'
      registerHooks({ resolve(specifier, context, next) {
        if (specifier === '@anthropic-ai/sdk' || specifier.startsWith('@anthropic-ai/sdk/'))
          throw new Error('Type-only API SDK requested at runtime')
        return next(specifier, context)
      } })
      await assert.rejects(import('@anthropic-ai/sdk'), /Type-only API SDK/)
      const { createRequire } = await import('node:module')
      const { pathToFileURL } = await import('node:url')
      const require = createRequire(process.env.CLAUDE_ACP_PATH)
      const sdk = await import(
        pathToFileURL(require.resolve('@anthropic-ai/claude-agent-sdk')).href
      )
      const acp = await import(
        pathToFileURL(
          require.resolve('@agentclientprotocol/claude-agent-acp/dist/acp-agent.js')
        ).href
      )
      assert.equal(typeof acp.ClaudeAcpAgent, 'function')
      const sessionId = '11111111-1111-4111-8111-111111111111'
      const messages = await sdk.getSessionMessages(sessionId, {
        dir: process.cwd(),
        sessionStore: { append: async () => {}, load: async () => [
          { type: 'user', uuid: 'u1', parentUuid: null, sessionId,
            message: { role: 'user', content: 'synthetic input' } },
          { type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId,
            parent_tool_use_id: null, message: { id: 'm1', role: 'assistant',
              content: [{ type: 'text', text: 'synthetic reply' }] } }
        ] }
      })
      assert.equal(messages.length, 2)
      assert.equal(messages[1].message.content[0].text, 'synthetic reply')
      const { z } = await import('zod')
      const server = sdk.createSdkMcpServer({ name: 'packaging-test', version: '1.0.0', tools: [
        sdk.tool('add', 'Add synthetic inputs', { a: z.number(), b: z.number() },
          async ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] }))
      ] })
      const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
      const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'packaging-test', version: '1.0.0' })
      try {
        await server.instance.connect(serverTransport)
        await client.connect(clientTransport)
        const result = await client.callTool({ name: 'add', arguments: { a: 2, b: 3 } })
        assert.equal(result.content[0].text, '5')
      } finally {
        await client.close()
        await server.instance.close()
      }
      console.log('Claude runtime without API SDK: PASS')
    `
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ['--input-type=module', '--eval', script],
        { timeout: 15_000 }
      )
      expect(stdout).toContain('Claude runtime without API SDK: PASS')
    },
    20_000
  )

  it('omits only audited renderer roots and keeps unclassified and dynamic runtime dependencies', () => {
    const dependencies = {
      '@radix-ui/react-focus-scope': '1',
      '@rc-component/qrcode': '1',
      'react-markdown': '1',
      'react-remove-scroll': '1',
      tiff: '1',
      '@anthropic-ai/claude-agent-sdk': '1',
      '@aipoch/credential-identity-probe-native': '1',
      'future-runtime-package': '1'
    }
    expect(desktopBackendDependencies(dependencies, [{ inputs: {}, outputs: {} }])).toEqual([
      '@anthropic-ai/claude-agent-sdk',
      '@aipoch/credential-identity-probe-native',
      'future-runtime-package'
    ])
    expect(Object.keys(dependencies)).toHaveLength(8)
  })

  it('retains a renderer root when a backend worker imports its subpath', () => {
    const dependencies = { '@rc-component/qrcode': '1', tiff: '1' }
    expect(
      desktopBackendDependencies(dependencies, [
        { inputs: {}, outputs: { 'index.cjs': { imports: [] } } },
        {
          inputs: {},
          outputs: {
            'worker.cjs': {
              imports: [{ path: '@rc-component/qrcode/lib/index', external: true }]
            }
          }
        }
      ])
    ).toEqual(['@rc-component/qrcode'])
  })

  it.each(['/', '\\'])(
    'prunes development files without changing standalone staging (%s)',
    (separator) => {
      const manifest = {
        name: 'dependency',
        exports: { '.': { types: './index.d.ts', default: './index.js' } }
      }
      const desktop = createDesktopDependencyFilter(manifest)
      for (const file of [
        'index.d.ts',
        'lib/index.d.mts',
        'index.d.cts',
        'lib/index.d.ts.map',
        'tests/fixture.json',
        'examples/demo.js'
      ]) {
        const path = file.replaceAll('/', separator)
        expect(backendDependencyIncludes(manifest, path)).toBe(true)
        expect(desktop(path, false)).toBe(false)
      }
      for (const file of [
        'index.js',
        'src/index.ts',
        'lib/test/parser.js',
        'lib/index.js.map',
        'README.md',
        'resources/SKILL.md',
        'assets/model.wasm',
        'build/Release/addon.node',
        'tests/LICENSE.txt',
        'examples/licenses/third-party.txt'
      ]) {
        expect(desktop(file.replaceAll('/', separator), false)).toBe(true)
      }
    }
  )

  it('retains runtime entry roots, wildcard exports and first-party diagnostics', () => {
    const desktop = createDesktopDependencyFilter({
      name: 'dependency',
      main: './tests/main.js',
      bin: { cli: './example/cli.js' },
      exports: { './fixtures/*': './examples/*.js', './literal': './runtime.d.ts' }
    })
    for (const path of [
      'tests/main.js',
      'tests/data.json',
      'example/cli.js',
      'examples/worker.js',
      'runtime.d.ts'
    ])
      expect(desktop(path, false)).toBe(true)
    const firstParty = createDesktopDependencyFilter({ name: '@aipoch/connector-core' })
    expect(firstParty('dist/index.d.ts', false)).toBe(true)
    expect(firstParty('dist/index.js.map', false)).toBe(true)
    const wildcard = createDesktopDependencyFilter({ name: 'fixture', exports: { './*': './*' } })
    expect(wildcard('tests/data.json', false)).toBe(true)
    expect(wildcard('schema.d.ts', false)).toBe(true)
    expect(desktop('examples/directory.d.ts', true)).toBe(true)
  })

  it('stages only the harness package public runtime files', () => {
    const manifest = { name: '@aipoch/agent-harness', files: ['dist', 'README.md', 'LICENSE'] }
    expect(backendDependencyIncludes(manifest, 'dist/index.js')).toBe(true)
    expect(backendDependencyIncludes(manifest, 'src/index.ts')).toBe(false)
    expect(backendDependencyIncludes(manifest, 'vitest.config.ts')).toBe(false)
  })

  it.each([
    ['ajv', '8.20.0', 'lib'],
    ['entities', '6.0.1', 'src']
  ])('omits audited source trees from desktop %s only', (name, version, source) => {
    const manifest = JSON.parse(readFileSync(`node_modules/${name}/package.json`, 'utf8'))
    expect(manifest.version).toBe(version)
    const desktop = createDesktopDependencyFilter(manifest)
    for (const separator of ['/', '\\']) {
      const file = [source, 'nested', 'implementation.js'].join(separator)
      expect(desktop(file, false)).toBe(false)
      expect(backendDependencyIncludes(manifest, file)).toBe(true)
      expect(createDesktopDependencyFilter({ ...manifest, version: '99.0.0' })(file, false)).toBe(
        true
      )
      expect(desktop([source, 'nested', 'LICENSE.txt'].join(separator), false)).toBe(true)
      expect(desktop(source, true)).toBe(true)
      const exported = { ...manifest, exports: { './source/*': `./${source}/*` } }
      expect(createDesktopDependencyFilter(exported)(file, false)).toBe(true)
    }
    for (const file of [
      manifest.main.replace(/^\.\//, ''),
      'dist/ort-wasm-simd-threaded.wasm',
      'dist/ort-wasm-simd-threaded.mjs',
      'LICENSE'
    ])
      expect(desktop(file, false)).toBe(true)
  })

  it.each(['4.6.5', '4.6.7'])(
    'keeps Zod %s runtime subpaths without shipping its opt-in development sources or locale types',
    (version) => {
      const installed = JSON.parse(readFileSync('node_modules/zod/package.json', 'utf8'))
      expect(['4.6.5', '4.6.7']).toContain(installed.version)
      const manifest = { ...installed, version }
      const desktop = createDesktopDependencyFilter(manifest)
      for (const separator of ['/', '\\']) {
        for (const file of [
          'src/index.ts',
          'src/v4/core/core.ts',
          'v4/locales/en.d.cts',
          'v4/locales/en.d.ts'
        ]) {
          const path = file.replaceAll('/', separator)
          expect(desktop(path, false)).toBe(false)
          expect(backendDependencyIncludes(manifest, path)).toBe(true)
          expect(createDesktopDependencyFilter({ ...manifest, version: '99' })(path, false)).toBe(
            true
          )
        }
        for (const file of [
          'index.cjs',
          'index.js',
          'compile.js',
          'v3/index.cjs',
          'v4/core/index.js',
          'v4/locales/en.js',
          'v4/locales/en.cjs',
          'src/LICENSE'
        ])
          expect(desktop(file.replaceAll('/', separator), false)).toBe(true)
      }
      // A new runtime export into src is not the audited development-only condition.
      const exports = { ...manifest.exports, './runtime': './src/runtime.js' }
      expect(createDesktopDependencyFilter({ ...manifest, exports })('src/runtime.js', false)).toBe(
        true
      )
      const additionalCondition = { ...manifest, exports: { '.': { unknown: './src/index.ts' } } }
      expect(createDesktopDependencyFilter(additionalCondition)('src/index.ts', false)).toBe(true)
    }
  )

  it('runs schema and binary consumers from isolated pruned dependency trees', async () => {
    const root = await mkdtemp(join(tmpdir(), 'desktop-pruned-schemas-'))
    const dependencies = await realpath('node_modules')
    const { createRequire } = await import('node:module')
    const copied = new Set<string>()
    const copy = async (name: string, from: string): Promise<void> => {
      let source = dirname(createRequire(join(from, 'package.json')).resolve(name))
      while (
        JSON.parse(await readFile(join(source, 'package.json'), 'utf8').catch(() => '{}')).name !==
        name
      ) {
        const parent = dirname(source)
        if (parent === source) throw new Error(`Missing package: ${name}`)
        source = parent
      }
      if (copied.has(source)) return
      copied.add(source)
      const path = relative(dependencies, source)
      if (isAbsolute(path) || path.split(sep).includes('..'))
        throw new Error('Dependency outside installed tree')
      const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
      const desktop = createDesktopDependencyFilter(manifest)
      await cp(source, join(root, 'node_modules', path), {
        recursive: true,
        filter: async (file) =>
          backendDependencyIncludes(manifest, relative(source, file)) &&
          desktop(relative(source, file), (await stat(file)).isDirectory())
      })
      for (const child of Object.keys(manifest.dependencies ?? {})) await copy(child, source)
    }
    try {
      for (const name of ['zod', 'ajv', 'ajv-formats', 'entities']) await copy(name, process.cwd())
      await expect(readFile(join(root, 'node_modules/zod/src/index.ts'))).rejects.toMatchObject({
        code: 'ENOENT'
      })
      await expect(
        readFile(join(root, 'node_modules/zod/v4/locales/en.d.cts'))
      ).rejects.toMatchObject({ code: 'ENOENT' })
      const probe = `
        import assert from 'node:assert/strict';
        import {createRequire} from 'node:module';
        import {readdirSync} from 'node:fs';
        const require = createRequire(import.meta.url);
        for (const load of [name=>import(name), async name=>require(name)]) {
          const z = await load('zod');
          const core = await load('zod/v4/core');
          assert.equal(z.globalRegistry, core.globalRegistry);
          assert.equal(z.ZodObject, (await load('zod/v4')).ZodObject);
          const shape = z.object({name:z.string().min(2),age:z.number().int()});
          assert.deepEqual(shape.parse({name:'科学',age:2}), {name:'科学',age:2});
          assert.equal(shape.safeParse({name:'x',age:'2'}).success,false);
          z.globalRegistry.add(shape,{id:'probe-schema'});
          assert.equal(core.globalRegistry.get(shape).id,'probe-schema');
          z.globalRegistry.remove(shape);
          assert.equal(z.toJSONSchema(shape).properties.age.type,'integer');
          const v3 = await load('zod/v3');
          assert.equal(v3.string().safeParse(4).success,false);
          for(const name of ['zod/mini','zod/v4-mini','zod/v4/mini']) {
            const mini = await load(name); assert.equal(mini.parse(mini.string(),'ok'),'ok');
          }
          for(const name of ['zod/locales','zod/v4/locales']) assert.equal(typeof (await load(name)).en,'function');
        }
        for(const name of readdirSync(new URL('node_modules/zod/v4/locales/',import.meta.url)).filter(name=>/\\.(?:cjs|js)$/.test(name)))
          await import('zod/v4/locales/'+name);
        for(const entry of ['ajv','ajv/dist/2019.js','ajv/dist/2020.js']) {
          const Ajv = require(entry);
          const ajv = new Ajv({code:{source:true}});
          require('ajv-formats')(ajv);
          const validate = ajv.compile({type:'object',properties:{name:{type:'string',minLength:2},email:{type:'string',format:'email'}},required:['name'],additionalProperties:false});
          assert.equal(validate({name:'科学',email:'a@example.test'}),true);
          assert.equal(validate({name:'x',email:'bad'}),false);
          const standalone = require('ajv/dist/standalone/index.js')(ajv,validate);
          const module = {exports:{}};
          new Function('module','exports','require',standalone)(module,module.exports,require);
          assert.equal(module.exports({name:'ok'}),true);
          assert.equal(module.exports({name:4}),false);
        }
        const JTD = require('ajv/dist/jtd.js');
        const jtd = new JTD(); const definition={properties:{name:{type:'string'}}};
        assert.deepEqual(jtd.compileParser(definition)(jtd.compileSerializer(definition)({name:'科学'})),{name:'科学'});
        for (const api of [require('entities'),await import('entities')])
          assert.equal(api.decodeHTML('&lt;科学 &amp; data&gt;'),'<科学 & data>');
        assert.equal(require('entities/decode').decodeHTML('&amp;'),'&');
        assert.equal((await import('entities/escape')).escapeText('<&>'),'&lt;&amp;&gt;');
        // Opt-in compiler activation still updates the same registry, only when explicitly loaded.
        assert.equal((await import('zod/v4/core')).globalConfig.postProcessor,undefined);
        assert.equal(require('zod/v4/core').globalConfig.postProcessor,undefined);
        for(const load of [name=>import(name),async name=>require(name)]) {
          const core = await load('zod/v4/core');
          await load('zod/compile'); assert.equal(typeof core.globalConfig.postProcessor,'function');
          const z=await load('zod'); assert.equal(z.string().parse('ok'),'ok');
        }
        console.log('Isolated pruned schemas, registries, code generation and binary consumers passed');
      `
      const file = join(root, 'probe.mjs')
      await writeFile(file, probe)
      const { stdout } = await promisify(execFile)(process.execPath, [file], { timeout: 30_000 })
      expect(stdout).toContain('binary consumers passed')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 60_000)

  it('copies a real dependency tree with nested notices and loadable runtime assets', async () => {
    const root = await mkdtemp(join(tmpdir(), 'desktop-dependency-'))
    const source = join(root, 'source')
    const destination = join(root, 'desktop')
    const manifest = { name: 'fixture', main: 'index.cjs' }
    const files = {
      'package.json': JSON.stringify(manifest),
      'index.cjs':
        "module.exports = require('node:fs').readFileSync(require('node:path').join(__dirname, 'resources/SKILL.md'), 'utf8')",
      'resources/SKILL.md': 'Runtime instructions',
      'index.d.ts': 'export {}',
      'tests/test.cjs': "throw new Error('not runtime')",
      'tests/nested/NOTICE.txt': 'Redistribution notice'
    }
    try {
      for (const [file, contents] of Object.entries(files)) {
        await mkdir(join(source, file, '..'), { recursive: true })
        await writeFile(join(source, file), contents)
      }
      const desktop = createDesktopDependencyFilter(manifest)
      await cp(source, destination, {
        recursive: true,
        filter: async (path) =>
          backendDependencyIncludes(manifest, relative(source, path)) &&
          desktop(relative(source, path), (await stat(path)).isDirectory())
      })
      expect(await readFile(join(destination, 'tests/nested/NOTICE.txt'), 'utf8')).toBe(
        'Redistribution notice'
      )
      for (const file of ['index.d.ts', 'tests/test.cjs'])
        await expect(readFile(join(destination, file))).rejects.toMatchObject({ code: 'ENOENT' })
      const { createRequire } = await import('node:module')
      expect(createRequire(join(destination, 'package.json'))('./index.cjs')).toBe(
        'Runtime instructions'
      )
      expect(await readFile(join(source, 'index.d.ts'), 'utf8')).toBe('export {}')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('standalone dependency boundary', () => {
  it.each(['/', '\\'])(
    'prunes only audited browser builds, preserving Node entries (%s)',
    (separator) => {
      for (const [name, version, removed, retained] of [
        ['pdf-lib', '1.17.1', 'dist/pdf-lib.esm.js', 'cjs/index.js'],
        ['fontkit', '2.0.4', 'dist/browser-module.mjs', 'dist/module.mjs'],
        ['@bokuweb/zstd-wasm', '0.0.27', 'dist/web/zstd.wasm', 'dist/common/zstd.wasm']
      ]) {
        expect(
          backendDependencyIncludes({ name, version }, removed.replaceAll('/', separator))
        ).toBe(false)
        expect(
          backendDependencyIncludes({ name, version }, retained.replaceAll('/', separator))
        ).toBe(true)
        expect(
          backendDependencyIncludes({ name, version: 'future' }, removed.replaceAll('/', separator))
        ).toBe(true)
        for (const file of ['package.json', 'LICENSE', 'dist/NOTICE', 'dist/web/LICENSE.txt'])
          expect(
            backendDependencyIncludes({ name, version }, file.replaceAll('/', separator))
          ).toBe(true)
      }
    }
  )

  it('runs PDF, CJK font and compression operations from filtered real Node packages', async () => {
    // The copied packages resolve third-party peers from this worktree, not another checkout.
    await mkdir('node_modules/.cache', { recursive: true })
    const root = await mkdtemp(join(process.cwd(), 'node_modules/.cache/node-payload-'))
    try {
      for (const name of ['pdf-lib', 'fontkit', '@bokuweb/zstd-wasm']) {
        const source = join(process.cwd(), 'node_modules', name)
        const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
        await cp(source, join(root, name), {
          recursive: true,
          filter: (path) => backendDependencyIncludes(manifest, relative(source, path))
        })
      }
      const script = `
        import assert from 'node:assert/strict';
        import { createRequire } from 'node:module';
        import { readFileSync } from 'node:fs';
        const require = createRequire(import.meta.url);
        const pdf = require('./pdf-lib');
        const doc = await pdf.PDFDocument.create();
        const font = await doc.embedFont(pdf.StandardFonts.Helvetica);
        doc.addPage().drawText('Packaging round trip', {font});
        assert.equal((await pdf.PDFDocument.load(await doc.save())).getPageCount(), 1);
        const bytes = readFileSync(${JSON.stringify(join(process.cwd(), 'packages/pdf-translation/resources/NotoSansSC-Regular.otf'))});
        for (const fontkit of [require('./fontkit'), await import('./fontkit/dist/module.mjs')]) {
          const face = fontkit.create(bytes);
          assert(face.hasGlyphForCodePoint('中'.codePointAt(0)));
          assert(face.layout('Scientific 科学').glyphs.length > 0);
        }
        const zstd = require('./@bokuweb/zstd-wasm');
        await zstd.init();
        const input = new TextEncoder().encode('Scientific 科学 round trip');
        assert.deepEqual(zstd.decompress(zstd.compress(input)), input);
      `
      await writeFile(join(root, 'verify.mjs'), script)
      await promisify(execFile)(process.execPath, [join(root, 'verify.mjs')], { timeout: 30_000 })
      await expect(stat(join(root, 'pdf-lib/dist/pdf-lib.js'))).rejects.toMatchObject({
        code: 'ENOENT'
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 40_000)

  it('ships query engines for the release platform without development migration engines', () => {
    expect(prismaEngineFilenames('darwin', 'arm64')).toEqual([
      'libquery_engine-darwin-arm64.dylib.node'
    ])
    expect(prismaEngineFilenames('darwin', 'x64')).toEqual(['libquery_engine-darwin.dylib.node'])
    expect(prismaEngineFilenames('linux', 'arm64')).toEqual([
      'libquery_engine-linux-arm64-openssl-3.0.x.so.node'
    ])
    expect(prismaEngineFilenames('linux', 'x64')).toEqual([
      'libquery_engine-debian-openssl-3.0.x.so.node',
      'libquery_engine-rhel-openssl-3.0.x.so.node'
    ])
    expect(prismaEngineFilenames('win32', 'x64')).toEqual(['query_engine-windows.dll.node'])
    expect(() => prismaEngineFilenames('unsupported', 'x64')).toThrow('Unsupported')
    expect(() => prismaEngineFilenames('linux', 'arm')).toThrow('Unsupported')
    expect(() => prismaEngineFilenames('win32', 'arm64')).toThrow('Unsupported')
  })
  it.each([
    'electron',
    'electron/main',
    'electron-updater',
    'electron-to-chromium-extra',
    '@electron-toolkit/utils',
    '@electron/remote'
  ])('forbids %s in the package closure', (name) => {
    expect(isElectronPackage(name)).toBe(true)
  })
  it.each([
    'electron-to-chromium',
    'electron-to-chromium/versions',
    'electron-to-chromium/versions.js'
  ])('allows Babel version mapping data from %s without an Electron runtime', (name) => {
    expect(isElectronPackage(name)).toBe(false)
    expect(() =>
      assertBackendImports(
        [
          {
            inputs: { 'node_modules/browserslist/index.js': { imports: [{ path: name }] } },
            outputs: { 'index.cjs': { imports: [{ path: name, external: true }] } }
          }
        ],
        {},
        new Set(['electron-to-chromium'])
      )
    ).not.toThrow()
  })
  it('rejects an Electron import in any reachable worker or transitive source', () => {
    expect(() =>
      assertBackendImports(
        [{ inputs: { 'deep/worker.ts': { imports: [{ path: 'electron' }] } }, outputs: {} }],
        {}
      )
    ).toThrow('deep/worker.ts')
  })
  it('rejects a development-only runtime dependency before producing an incomplete package', () => {
    expect(() =>
      assertBackendImports(
        [
          { inputs: {}, outputs: { 'index.cjs': { imports: [{ path: 'saxes', external: true }] } } }
        ],
        {}
      )
    ).toThrow('production: saxes')
    expect(() =>
      assertBackendImports(
        [
          {
            inputs: {},
            outputs: {
              'index.cjs': {
                imports: [
                  { path: 'saxes', external: true },
                  { path: 'node:sqlite', external: true }
                ]
              }
            }
          }
        ],
        { saxes: '6.0.0' }
      )
    ).not.toThrow()
  })
  describe('isShippableDependencyPath', () => {
    it.each([
      'package.json',
      'build/Release/probe.node',
      join('build', 'Release', 'probe.node'),
      'src/index.js'
    ])('ships %s', (path) => {
      expect(isShippableDependencyPath(path)).toBe(true)
    })
    it.each([
      'node_modules',
      join('node_modules', 'left-pad', 'index.js'),
      '.git',
      join('.git', 'HEAD'),
      'build/Release/obj.target',
      join('build', 'Release', 'obj.target', 'probe', 'src', 'probe.o'),
      join('build', 'Release', 'obj.target')
    ])('excludes %s', (path) => {
      expect(isShippableDependencyPath(path)).toBe(false)
    })
  })
})

const pdfManifest = JSON.parse(readFileSync('packages/pdf-structure/package.json', 'utf8'))
it.each(['/', '\\'])('stages the PDF npm runtime without source fixtures (%s)', (separator) => {
  for (const path of [
    'dist/index.js',
    'dist/result.d.ts',
    'resources/host.mjs',
    'package.json',
    'LICENSE',
    'README.md'
  ])
    expect(backendDependencyIncludes(pdfManifest, path.split('/').join(separator))).toBe(true)
  for (const path of [
    'src/engine.ts',
    'test/fixtures/case.jsonl',
    'node_modules/sharp/index.js',
    '.git/config',
    'resources/obj.target/worker.o',
    'tsconfig.json'
  ])
    expect(backendDependencyIncludes(pdfManifest, path.split('/').join(separator))).toBe(false)
  expect(backendDependencyIncludes(pdfManifest, '')).toBe(true)
})

it.each(['/', '\\'])(
  'keeps native build intermediates out of the staged dependency closure (%s)',
  (separator) => {
    const manifest = { name: 'native-addon' }
    expect(
      backendDependencyIncludes(
        manifest,
        ['build', 'Release', 'obj.target', 'addon.o'].join(separator)
      )
    ).toBe(false)
    expect(
      backendDependencyIncludes(manifest, ['build', 'Release', 'addon.node'].join(separator))
    ).toBe(true)
  }
)

it.each([
  'compute',
  'connector-builtins',
  'connector-core',
  'connector-mcp-client',
  'diagnostics',
  'durable-files',
  'resilient-download',
  'providers',
  'environment',
  'notebook-analysis',
  'notebook-code-risk',
  'notebook-syntax',
  'literature-citations',
  'literature-discovery',
  'literature-screening',
  'journal-catalog',
  'reproducibility',
  'skills'
])('stages %s using its npm files boundary', (name) => {
  const manifest = JSON.parse(readFileSync(`packages/${name}/package.json`, 'utf8'))
  for (const separator of ['/', '\\']) {
    for (const file of [
      '',
      'dist/index.js',
      'package.json',
      'LICENSE',
      ...manifest.files.flatMap((path: string) => [path, `${path}/runtime.wasm`])
    ])
      expect(backendDependencyIncludes(manifest, file.replaceAll('/', separator)), file).toBe(true)
    for (const file of [
      'src/index.ts',
      'test/packed-runtime.mjs',
      '.cache/build.json',
      'tsconfig.json'
    ])
      expect(backendDependencyIncludes(manifest, file.replaceAll('/', separator)), file).toBe(false)
  }
})

it.each(['/', '\\'])('retains reproduction exports and comparison worker (%s)', (separator) => {
  const manifest = JSON.parse(readFileSync('packages/reproducibility/package.json', 'utf8'))
  const exports = Object.values(manifest.exports).flatMap((entry) =>
    Object.values(entry as Record<string, string>)
  )
  for (const file of [...exports, './dist/output-comparison-worker.js'])
    expect(
      backendDependencyIncludes(manifest, file.slice(2).replaceAll('/', separator)),
      file
    ).toBe(true)
})

it('applies existing desktop asset exclusions to the standalone copy', () => {
  for (const name of ['pdfjs-dist']) {
    expect(backendDependencyIncludes({ name }, 'dist/runtime.js.map')).toBe(false)
    expect(backendDependencyIncludes({ name }, 'LICENSE')).toBe(true)
  }
  for (const path of [
    'build/pdf.mjs',
    'web/pdf_viewer.mjs',
    'image_decoders/pdf.image_decoders.mjs',
    'types/src/pdf.d.ts'
  ])
    expect(backendDependencyIncludes({ name: 'pdfjs-dist' }, path)).toBe(false)
  for (const path of [
    'legacy/build/pdf.mjs',
    'cmaps/Adobe-Japan1-UCS2.bcmap',
    'standard_fonts/FoxitSans.pfb',
    'wasm/openjpeg.wasm'
  ])
    expect(backendDependencyIncludes({ name: 'pdfjs-dist' }, path)).toBe(true)
  expect(backendDependencyIncludes({ name: 'unrelated-package' }, 'dist/runtime.js.map')).toBe(true)
})

it('omits bundled Claude executables and Prisma build-time peers without dropping runtime peers', () => {
  for (const target of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64-musl', 'win32-x64'])
    expect(
      isBackendRuntimeDependency(
        `@anthropic-ai/claude-agent-sdk-${target}`,
        '@anthropic-ai/claude-agent-sdk'
      )
    ).toBe(false)
  for (const name of ['prisma', 'typescript']) {
    expect(isBackendRuntimeDependency(name, '@prisma/client')).toBe(false)
    expect(isBackendRuntimeDependency(name, 'unrelated-package')).toBe(true)
  }
  expect(isBackendRuntimeDependency('typescript', 'i18next')).toBe(false)
  for (const name of ['@anthropic-ai/claude-agent-sdk', '@prisma/client', 'zod'])
    expect(isBackendRuntimeDependency(name, 'runtime-package')).toBe(true)
})

it('keeps the native Prisma and selected tokenizer runtime assets', () => {
  for (const [name, removed, retained] of [
    ['@prisma/client', 'runtime/query_engine_bg.sqlite.wasm-base64.js', 'runtime/library.js'],
    ['@prisma/client', 'runtime/query_compiler_bg.mysql.wasm-base64.mjs', 'index.js'],
    ['tiktoken', 'encoders/o200k_base.json', 'tiktoken_bg.wasm'],
    ['js-tiktoken', 'dist/index.cjs', 'dist/lite.cjs'],
    ['js-tiktoken', 'dist/ranks/cl100k_base.cjs', 'dist/ranks/o200k_base.cjs']
  ]) {
    for (const separator of ['/', String.fromCharCode(92)]) {
      expect(backendDependencyIncludes({ name }, removed.replaceAll('/', separator))).toBe(false)
      expect(backendDependencyIncludes({ name }, retained.replaceAll('/', separator))).toBe(true)
    }
  }
})

it('does not declare the unopened local translation runtime or its exclusive dependencies', () => {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
  for (const name of [
    '@huggingface/transformers',
    '@huggingface/tokenizers',
    '@huggingface/jinja',
    'onnxruntime-node',
    'onnxruntime-web',
    'onnxruntime-common',
    'flatbuffers',
    'protobufjs'
  ]) {
    expect(manifest.dependencies[name]).toBeUndefined()
    expect(Object.keys(lock.packages).some((path) => path.endsWith('node_modules/' + name))).toBe(
      false
    )
  }
  expect(manifest.dependencies.sharp).toBeDefined()
  expect(manifest.dependencies['@aipoch/pdf-structure']).toBeDefined()
  expect(manifest.dependencies['@aipoch/pdf-translation']).toBeDefined()
})
