import { execFileSync } from 'node:child_process'
import {
  cp,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { createBackendBuilder } from './build-backend.mjs'
import {
  assertBundledModulesStayPortable,
  desktopBackendDependencies
} from './backend-dependencies.mjs'

it('isolates desktop bundles from CLI output and runs all native locales and workers without external i18next', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'desktop-backend-build-')))
  const put = async (file: string, content: string): Promise<void> => {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), content)
  }
  const require = createRequire(import.meta.url)
  const packageRoot = dirname(require.resolve('i18next/package.json'))
  try {
    for (const file of [
      'packages/open-science/installation-startup.cjs',
      'src/shared/i18n/core.ts',
      'src/shared/locale.ts'
    ])
      await put(file, await readFile(join(process.cwd(), file), 'utf8'))
    await cp(
      join(process.cwd(), 'src/shared/i18n/locales'),
      join(root, 'src/shared/i18n/locales'),
      { recursive: true }
    )
    await cp(packageRoot, join(root, 'node_modules/i18next'), { recursive: true })
    const dependencies = { i18next: '25.10.10' }
    await put('package.json', JSON.stringify({ dependencies }))
    await put(
      'src/main/node-entry.ts',
      `
      export * from '../shared/i18n/core';
      export { default as worker } from './locale-worker?nodeWorker';
      export const diagnosticStack = () => new Error().stack;
    `
    )
    await put(
      'src/main/locale-worker.ts',
      `
      import { parentPort } from 'node:worker_threads';
      import { createI18nInstance, initializeI18nInstance } from '../shared/i18n/core';
      const instance = initializeI18nInstance(createI18nInstance(), {
        locale: 'de', namespaces: ['native'], defaultNamespace: 'native',
        resources: { de: { native: { 'Worker ready': 'Bereit' } } }
      });
      parentPort.postMessage(instance.t('Worker ready'));
    `
    )
    for (const desktop of [false, true]) {
      const builder = await createBackendBuilder({ root, desktop })
      try {
        expect(await builder.rebuild()).toBe(1)
      } finally {
        await builder.dispose()
      }
    }
    const cli = await readFile(join(root, 'out/backend/index.cjs'), 'utf8')
    const cliMap = JSON.parse(await readFile(join(root, 'out/backend/index.cjs.map'), 'utf8'))
    expect(cliMap.sourcesContent).toContainEqual(expect.stringContaining('diagnosticStack'))
    const desktopOut = join(root, 'out/desktop-backend-build')
    for (const file of (await readdir(desktopOut)).filter((name) => name.endsWith('.cjs.map'))) {
      expect(JSON.parse(await readFile(join(desktopOut, file), 'utf8'))).not.toHaveProperty(
        'sourcesContent'
      )
    }
    const metadata = JSON.parse(
      await readFile(join(root, 'out/desktop-backend-build/dependencies.json'), 'utf8')
    )
    expect(desktopBackendDependencies(dependencies, metadata)).toEqual([])
    expect(
      await readFile(
        join(root, 'out/desktop-backend-build/third-party-licenses/THIRD-PARTY-NOTICES.txt'),
        'utf8'
      )
    ).toContain((await readFile(join(packageRoot, 'LICENSE'), 'utf8')).trim())
    // Stage only the build output, as the installed backend has no TypeScript source tree.
    await cp(desktopOut, join(root, 'installed/resources/backend/out/backend'), { recursive: true })
    await put(
      'compare.cjs',
      `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const { registerHooks } = require('node:module');
      const baseline = require('./out/backend/index.cjs');
      registerHooks({ resolve(name, context, next) {
        if (name === 'i18next' || name.startsWith('i18next/') || name.startsWith('@babel/runtime'))
          throw new Error('External translation dependency requested');
        return next(name, context);
      } });
      assert.throws(() => require('i18next'), /External translation dependency/);
      const bundled = require('./installed/resources/backend/out/backend/index.cjs');
      const mappedSource = path.join(__dirname, 'installed/resources/backend/src/main/node-entry.ts');
      assert.equal(fs.existsSync(mappedSource), false);
      assert.ok(bundled.diagnosticStack().includes(mappedSource + ':4:'));
      assert.ok(bundled.diagnosticStack().includes('diagnosticStack'));
      let comparisons = 0;
      for (const locale of ['en','de','es','fr','ja','ko','ru','zh-Hans','zh-Hant']) {
        const catalog = locale === 'en' ? { common: {}, native: {} } : JSON.parse(fs.readFileSync(path.join(__dirname, 'out/desktop-backend-build/native-locales', locale + '.json')));
        assert.equal(catalog.renderer, undefined);
        const options = { locale, namespaces: ['common','native'], defaultNamespace: 'native', fallbackNamespaces: ['common'], resources: { [locale]: catalog } };
        const a = baseline.initializeI18nInstance(baseline.createI18nInstance(), structuredClone(options));
        const b = bundled.initializeI18nInstance(bundled.createI18nInstance(), structuredClone(options));
        for (const ns of ['common','native']) for (const key of [...Object.keys(catalog[ns]), 'Missing {{name}}', '{{count}} files']) for (const count of [0,1,2,5,21,1000000]) {
          const args = { ns, count, name: 'Synthetic', defaultValue_one: '1 file' };
          assert.equal(b.t(key, args), a.t(key, args), locale + ':' + key);
          comparisons++;
        }
      }
      console.log('COMPARISON_RESULT=' + JSON.stringify({ comparisons }));
    `
    )
    const options = {
      cwd: root,
      encoding: 'utf8' as const,
      timeout: 15_000,
      env: {
        ...process.env,
        OPEN_SCIENCE_CONFIG_ROOT: join(root, 'config'),
        OPEN_SCIENCE_INSTALLATION_STATE_ROOT: join(root, 'installation-state')
      }
    }
    const comparisonOutput = execFileSync(
      process.execPath,
      ['--enable-source-maps', join(root, 'compare.cjs')],
      options
    )
      .split(/\r?\n/)
      .filter((line) => line.startsWith('COMPARISON_RESULT='))
    expect(comparisonOutput).toHaveLength(1)
    expect(
      JSON.parse(comparisonOutput[0].slice('COMPARISON_RESULT='.length)).comparisons
    ).toBeGreaterThan(7000)
    // Physical removal also covers the separate worker process; it cannot borrow the test runner's copy.
    await rename(join(root, 'node_modules/i18next'), join(root, 'parked-i18next'))
    await put(
      'worker.cjs',
      `
      require('./out/desktop-backend-build/index.cjs').worker().once('message', (value) => {
        require('node:assert/strict').equal(value, 'Bereit'); console.log(value);
      });
    `
    )
    expect(
      execFileSync(process.execPath, [join(root, 'worker.cjs')], options)
        .trim()
        .split(/\r?\n/)
        .at(-1)
    ).toBe('Bereit')
    expect(() =>
      execFileSync(process.execPath, [join(root, 'out/backend/index.cjs')], {
        ...options,
        stdio: 'pipe'
      })
    ).toThrow()
    await rename(join(root, 'parked-i18next'), join(root, 'node_modules/i18next'))
    const manifest = JSON.parse(
      await readFile(join(root, 'node_modules/i18next/package.json'), 'utf8')
    )
    await put(
      'node_modules/i18next/package.json',
      JSON.stringify({ ...manifest, version: '99.0.0' })
    )
    const future = await createBackendBuilder({ root, desktop: true })
    try {
      await future.rebuild()
    } finally {
      await future.dispose()
    }
    // Bundling is the default for packages that never read their own files, so a version
    // change stays inside the bundle instead of silently reintroducing an installed copy.
    expect(
      desktopBackendDependencies(
        dependencies,
        JSON.parse(
          await readFile(join(root, 'out/desktop-backend-build/dependencies.json'), 'utf8')
        )
      )
    ).toEqual([])
    expect(
      await readFile(
        join(root, 'out/desktop-backend-build/third-party-licenses/THIRD-PARTY-NOTICES.txt'),
        'utf8'
      )
    ).toContain((await readFile(join(packageRoot, 'LICENSE'), 'utf8')).trim())
    expect(await readFile(join(root, 'out/backend/index.cjs'), 'utf8')).toBe(cli)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it('rebuilds raw resources, worker edits and newly discovered workers without Electron imports', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dev-backend-build-'))
  const put = async (file: string, content: string): Promise<void> => {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), content)
  }
  const builder = await createBackendBuilder({ root, development: true })
  try {
    await put(
      'packages/open-science/installation-startup.cjs',
      await readFile(
        new URL('../packages/open-science/installation-startup.cjs', import.meta.url),
        'utf8'
      )
    )
    await put('package.json', JSON.stringify({ dependencies: {} }))
    await put(
      'src/shared/i18n/locales/de.json',
      JSON.stringify({ common: { a: 'a' }, native: {}, renderer: { hidden: 'hidden' } })
    )
    await put('src/main/message.txt', 'before')
    const entry =
      'import text from "./message.txt?raw"; import worker from "./worker\'s-雪?nodeWorker"; console.log(text); worker().once("message", console.log); export { worker }'
    await put('src/main/node-entry.ts', entry)
    await put(
      "src/main/worker's-雪.ts",
      'import { parentPort } from "node:worker_threads"; parentPort.postMessage("worker-before")'
    )
    expect(await builder.rebuild()).toBe(1)
    const run = (): string =>
      execFileSync(process.execPath, [join(root, 'out/backend/index.cjs')], {
        encoding: 'utf8',
        env: {
          ...process.env,
          OPEN_SCIENCE_CONFIG_ROOT: join(root, 'config'),
          OPEN_SCIENCE_INSTALLATION_STATE_ROOT: join(root, 'installation-state')
        }
      }).trim()
    expect(run()).toBe('before\nworker-before')
    await put('src/main/message.txt', 'after')
    await put(
      "src/main/worker's-雪.ts",
      'import { parentPort } from "node:worker_threads"; parentPort.postMessage("worker-after")'
    )
    expect(await builder.rebuild()).toBe(1)
    expect(run()).toBe('after\nworker-after')
    const worker = (await readdir(join(root, 'out/backend'))).find(
      (name) => name.startsWith('worker-') && name.endsWith('.cjs')
    )!
    expect(worker).toMatch(/^worker-[a-f0-9]{64}\.cjs$/)
    expect(await readFile(join(root, 'out/backend', worker), 'utf8')).toContain('worker-after')
    await put('src/main/second.ts', 'console.log("second-worker")')
    await put(
      'src/main/node-entry.ts',
      `${entry}; import second from "./second?nodeWorker"; export { second }`
    )
    expect(await builder.rebuild()).toBe(2)
    await put('src/main/node-entry.ts', 'console.log("no-workers")')
    expect(await builder.rebuild()).toBe(0)
    await put(
      'src/shared/i18n/locales/de.json',
      JSON.stringify({ common: { a: 'updated' }, native: {}, renderer: {} })
    )
    await builder.rebuild()
    expect(
      JSON.parse(await readFile(join(root, 'out/backend/native-locales/de.json'), 'utf8'))
    ).toEqual({ common: { a: 'updated' }, native: {} })
    await put('src/main/node-entry.ts', 'import "electron"')
    await expect(builder.rebuild()).rejects.toThrow(/Electron|electron/)
    await put('src/main/node-entry.ts', 'console.log("recovered")')
    await builder.rebuild()
    expect(run()).toBe('recovered')
  } finally {
    await builder.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('builds the built-in Agent entry apart from the backend with the same installation guard', async () => {
  const root = await mkdtemp(join(tmpdir(), 'backend-agent-entry-'))
  const put = async (file: string, content: string): Promise<void> => {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), content)
  }
  const builder = await createBackendBuilder({ root })
  try {
    await put(
      'packages/open-science/installation-startup.cjs',
      await readFile(
        new URL('../packages/open-science/installation-startup.cjs', import.meta.url),
        'utf8'
      )
    )
    await put('package.json', JSON.stringify({ dependencies: {} }))
    await put('src/shared/i18n/locales/de.json', JSON.stringify({ common: {}, native: {} }))
    await put('src/main/node-entry.ts', 'console.log("backend-graph")')
    await put('src/main/harness-acp/node-entry.ts', 'console.log("agent")')
    await builder.rebuild()
    const agent = join(root, 'out/backend/internal-agent.cjs')
    expect(await readFile(agent, 'utf8')).not.toContain('backend-graph')
    const env = {
      ...process.env,
      OPEN_SCIENCE_CONFIG_ROOT: join(root, 'config'),
      OPEN_SCIENCE_INSTALLATION_STATE_ROOT: join(root, 'installation-state')
    }
    expect(execFileSync(process.execPath, [agent], { encoding: 'utf8', env }).trim()).toBe('agent')
    // An interrupted update blocks the Agent exactly like the backend it belongs to.
    const [installation] = await readdir(join(root, 'installation-state'))
    await put(join('installation-state', installation, 'update-in-progress.json'), '{}')
    for (const entry of [agent, join(root, 'out/backend/index.cjs')])
      expect(() => execFileSync(process.execPath, [entry], { env, stdio: 'pipe' })).toThrow(
        /Installation update requires recovery/
      )
    await rm(join(root, 'src/main/harness-acp'), { recursive: true })
    await builder.rebuild()
    expect(await readdir(join(root, 'out/backend'))).not.toContain('internal-agent.cjs')
  } finally {
    await builder.dispose()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it('inlines the notebook-network-sandbox network-address subpath into backend bundles', async () => {
  const root = await mkdtemp(join(tmpdir(), 'backend-network-address-'))
  const put = async (file: string, content: string): Promise<void> => {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), content)
  }
  try {
    await put(
      'packages/open-science/installation-startup.cjs',
      await readFile(
        new URL('../packages/open-science/installation-startup.cjs', import.meta.url),
        'utf8'
      )
    )
    // stage-backend never ships this package into backend node_modules, so the bundle must
    // inline the subpath instead of keeping a runtime require packaged apps cannot resolve.
    await put(
      'packages/notebook-network-sandbox/src/network-address.ts',
      await readFile(
        new URL('../packages/notebook-network-sandbox/src/network-address.ts', import.meta.url),
        'utf8'
      )
    )
    await put('package.json', JSON.stringify({ dependencies: {} }))
    await put(
      'src/shared/i18n/locales/en.json',
      JSON.stringify({ common: {}, native: {}, renderer: {} })
    )
    await put(
      'src/main/node-entry.ts',
      `
      import { normalizeNetworkHostname } from '@aipoch/notebook-network-sandbox/network-address';
      console.log(normalizeNetworkHostname(' Example.COM. '));
    `
    )
    const builder = await createBackendBuilder({ root })
    try {
      expect(await builder.rebuild()).toBe(0)
    } finally {
      await builder.dispose()
    }
    expect(await readFile(join(root, 'out/backend/index.cjs'), 'utf8')).not.toContain(
      'notebook-network-sandbox/network-address'
    )
    expect(
      execFileSync(process.execPath, [join(root, 'out/backend/index.cjs')], {
        encoding: 'utf8',
        env: {
          ...process.env,
          OPEN_SCIENCE_CONFIG_ROOT: join(root, 'config'),
          OPEN_SCIENCE_INSTALLATION_STATE_ROOT: join(root, 'installation-state')
        }
      }).trim()
    ).toBe('example.com')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it('rejects a bundled dependency that reads files relative to its own module', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-self-locate-'))
  const put = async (file: string, content: string): Promise<void> => {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), content)
  }
  try {
    await put(
      'packages/open-science/installation-startup.cjs',
      await readFile(
        new URL('../packages/open-science/installation-startup.cjs', import.meta.url),
        'utf8'
      )
    )
    await put('src/shared/i18n/locales/de.json', JSON.stringify({ common: {}, native: {} }))
    await put('package.json', JSON.stringify({ dependencies: { 'self-locate': '1.0.0' } }))
    await put(
      'node_modules/self-locate/package.json',
      JSON.stringify({ name: 'self-locate', version: '1.0.0', main: 'index.js' })
    )
    await put(
      'node_modules/self-locate/index.js',
      'const { readFileSync } = require("node:fs"); const { join } = require("node:path"); exports.load = () => readFileSync(join(__dirname, "data.txt"), "utf8")'
    )
    await put('src/main/node-entry.ts', 'import { load } from "self-locate"; console.log(load())')
    const builder = await createBackendBuilder({ root, desktop: true })
    try {
      await expect(builder.rebuild()).rejects.toThrow(
        /not on the allowlist: node_modules\/self-locate\/index\.js/
      )
    } finally {
      await builder.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it('checks every bundled input after an allowlisted self-location file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-self-location-order-'))
  const put = async (file: string, content: string): Promise<void> => {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), content)
  }
  try {
    await put('node_modules/openchemlib/dist/openchemlib.js', 'xxxx __dirname')
    await put('node_modules/second-self-locate/index.js', '__dirname')
    expect(() =>
      assertBundledModulesStayPortable(
        [
          {
            inputs: {
              'node_modules/openchemlib/dist/openchemlib.js': {},
              [join(root, 'node_modules/second-self-locate/index.js')]: {},
              'node-worker:virtual-entry.ts': {},
              'raw-resource:virtual-resource.txt': {}
            },
            outputs: {}
          }
        ],
        root
      )
    ).toThrow(/node_modules\/second-self-locate\/index\.js/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('rejects dynamic package loads from bundled source unless they are staged externally', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-dynamic-package-'))
  const put = async (file: string, content: string): Promise<void> => {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), content)
  }
  try {
    await put(
      'src/main/dynamic-loader.ts',
      `
        const nodeRequire = createRequire(import.meta.url)
        nodeRequire('@aipoch/skills/projection')
        const require = createRequire(import.meta.url)
        require.resolve('diff')
        createRequire(import.meta.url).resolve('another-runtime-only')
      `
    )
    const metadata = [
      {
        inputs: { 'src/main/dynamic-loader.ts': {} },
        outputs: {}
      }
    ]
    expect(() => assertBundledModulesStayPortable(metadata, root)).toThrow(/@aipoch\/skills/)
    expect(() => assertBundledModulesStayPortable(metadata, root)).toThrow(/diff/)
    expect(() => assertBundledModulesStayPortable(metadata, root)).toThrow(/another-runtime-only/)
    expect(() =>
      assertBundledModulesStayPortable(
        metadata,
        root,
        new Set(['@aipoch/skills', 'diff', 'another-runtime-only'])
      )
    ).not.toThrow()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('minifies production backend bundles while leaving development builds unminified', async () => {
  const root = await mkdtemp(join(tmpdir(), 'backend-minify-'))
  const put = async (file: string, content: string): Promise<void> => {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), content)
  }
  try {
    await put(
      'packages/open-science/installation-startup.cjs',
      await readFile(
        new URL('../packages/open-science/installation-startup.cjs', import.meta.url),
        'utf8'
      )
    )
    await put('package.json', JSON.stringify({ dependencies: {} }))
    await put('src/shared/i18n/locales/en.json', JSON.stringify({ common: {}, native: {} }))
    await put(
      'src/main/node-entry.ts',
      `
      // Verbose development comment explaining helper behavior in detail
      export function computeDescriptiveScienceValue(firstInputNumber: number, secondInputNumber: number): number {
        /* Multi-line comment that production minification should strip completely */
        const intermediateCalculationResult = firstInputNumber + secondInputNumber;
        return intermediateCalculationResult * 2;
      }
      export const stackTraceSample = () => new Error().stack;
      console.log(computeDescriptiveScienceValue.name, computeDescriptiveScienceValue(3, 4));
    `
    )

    const devBuilder = await createBackendBuilder({ root, development: true })
    try {
      await devBuilder.rebuild()
    } finally {
      await devBuilder.dispose()
    }
    const devOutput = await readFile(join(root, 'out/backend/index.cjs'), 'utf8')
    expect(devOutput).toContain('intermediateCalculationResult')
    expect(devOutput).toContain('firstInputNumber')

    for (const desktop of [false, true]) {
      const prodBuilder = await createBackendBuilder({ root, development: false, desktop })
      try {
        await prodBuilder.rebuild()
      } finally {
        await prodBuilder.dispose()
      }
      const prodDir = desktop ? 'out/desktop-backend-build' : 'out/backend'
      const prodOutput = await readFile(join(root, prodDir, 'index.cjs'), 'utf8')
      expect(prodOutput).not.toContain('intermediateCalculationResult')
      expect(prodOutput).not.toContain('firstInputNumber')
      expect(prodOutput.length).toBeLessThan(devOutput.length)

      const runOutput = execFileSync(
        process.execPath,
        ['--enable-source-maps', join(root, prodDir, 'index.cjs')],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            OPEN_SCIENCE_CONFIG_ROOT: join(root, 'config'),
            OPEN_SCIENCE_INSTALLATION_STATE_ROOT: join(root, 'installation-state')
          }
        }
      ).trim()
      expect(runOutput).toBe('computeDescriptiveScienceValue 14')
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
