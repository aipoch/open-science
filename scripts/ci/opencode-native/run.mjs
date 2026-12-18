/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { verifyContracts, verifyDesktop } from './verify.mjs'

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error(
    'OpenCode desktop and Notebook contracts require Windows x64. Use PR Gate dry_run=opencode-native.'
  )
}

const root = resolve('.cache/opencode-native')
const reports = resolve('test-results/opencode-native')
mkdirSync(reports, { recursive: true })
mkdirSync(root, { recursive: true })

function extract(name, url, sha256, entry) {
  const zip = join(root, name + '.zip')
  if (!existsSync(zip)) {
    execFileSync('curl.exe', ['-fLsS', '--retry', '3', '--max-time', '240', '-o', zip, url], {
      stdio: 'inherit'
    })
  }
  if (createHash('sha256').update(readFileSync(zip)).digest('hex') !== sha256) {
    throw new Error('Archive checksum mismatch. Remove ' + zip + ' and retry ' + url)
  }
  const bin = join(root, name)
  mkdirSync(bin, { recursive: true })
  execFileSync('tar.exe', ['-xf', zip, '-C', bin, entry])
  return join(bin, entry)
}

function install(version, sha256) {
  const exe = extract(
    'opencode-' + version,
    'https://github.com/anomalyco/opencode/releases/download/v' +
      version +
      '/opencode-windows-x64.zip',
    sha256,
    'opencode.exe'
  )
  const actual = execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 15000 }).trim()
  if (actual.replace(/^opencode v/, '') !== version)
    throw new Error('Unexpected OpenCode version: ' + actual)
  console.log('Verified OpenCode', version, sha256)
  return exe
}

const v1 = install('1.19.4', '93b899277bd6f68803009e32bf71772ce43c34b18adf1e93b9b4d8780fdf62e5')
const v2 = install('2.2.7', '91398e0e2c2bc72f6c93dbdae426a0710884ed3277a08558200753c7a995daa8')
// OpenCode's Skill reader searches PATH before attempting its own archive extraction.
const rg = extract(
  'ripgrep-15.1.0',
  'https://github.com/BurntSushi/ripgrep/releases/download/15.1.0/ripgrep-15.1.0-x86_64-pc-windows-msvc.zip',
  '124510b94b6baa3380d051fdf4650eaa80a302c876d611e9dba0b2e18d87493a',
  'ripgrep-15.1.0-x86_64-pc-windows-msvc/rg.exe'
)
execFileSync(rg, ['--version'], { stdio: 'inherit' })
execFileSync('cmd.exe', ['/d', '/c', 'npm ci --ignore-scripts --no-audit --no-fund'], {
  cwd: import.meta.dirname,
  stdio: 'inherit'
})
// Each isolated profile copies this tree, including three concurrent delegated processes.
// The locked packages run compiled JS. Keep the full install intact and stage runtime files once.
const plugins = mkdtempSync(join(root, 'plugins-'))
process.on('exit', () => rmSync(plugins, { recursive: true, force: true, maxRetries: 3 }))
for (const entry of ['package.json', 'package-lock.json', 'node_modules']) {
  cpSync(join(import.meta.dirname, entry), join(plugins, entry), {
    recursive: true,
    filter: (path) => !/\.(?:[cm]?ts|map)$/.test(path)
  })
}
const env = {
  ...process.env,
  PATH: dirname(rg) + ';' + process.env.PATH,
  OPENCODE_ACP_PATH: v1,
  OPENCODE_DESKTOP_TEST_PATH: v1,
  OPENCODE_REVIEWER_TEST_PATH: v1,
  OPENCODE_BOOTSTRAP_CONFIG_PATH: plugins,
  OPENCODE_TEST_PLUGIN_DEPENDENCIES: plugins,
  OPENCODE_V2_TEST_PATH: v2,
  OPENCODE_V2_ACP_PATH: v2,
  OPENCODE_DISABLE_AUTOUPDATE: 'true',
  OPENCODE_DISABLE_MODELS_FETCH: 'true'
}

const failures = []
function check(name, run, verify) {
  const file = join(reports, name + '.json')
  rmSync(file, { force: true })
  try {
    run(file)
    const passed = verify(JSON.parse(readFileSync(file, 'utf8')))
    const summary =
      '### OpenCode ' +
      name +
      ': ' +
      passed.length +
      ' passed, 0 failed, 0 skipped\n\n' +
      passed.map((title) => '- ' + title).join('\n') +
      '\n'
    console.log(summary)
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary)
  } catch (error) {
    console.error(name, error)
    failures.push(name)
  }
}

function contracts(name, files, pattern, overrides = {}) {
  check(
    name,
    (file) =>
      execFileSync(
        process.execPath,
        [
          'node_modules/vitest/vitest.mjs',
          'run',
          ...Object.keys(files).map((path) => 'src/main/' + path + '.test.ts'),
          ...(pattern ? ['-t', pattern] : []),
          '--maxWorkers=1',
          '--reporter=default',
          '--reporter=json',
          '--outputFile.json=' + file
        ],
        { env: { ...env, ...overrides }, stdio: 'inherit' }
      ),
    (report) => verifyContracts(report, files, pattern)
  )
}

contracts('acp', {
  'agent-framework/opencode-managed-notebook.integration': 2,
  'agent-framework/opencode-mcp-image.integration': 2,
  'agent-framework/opencode-mcp-isolation.integration': 1,
  'agent-framework/opencode-session-header.integration': 4,
  'agent-framework/opencode-skill-reference.integration': 3,
  'agent-framework/opencode-v2-skill-loading.integration': 1,
  'delegation/opencode-runtime-preparation.integration': 2,
  'acp/opencode-reviewer.integration': 2,
  'acp/opencode-v2.integration': 2
})
contracts(
  'probe-and-routes',
  {
    'settings/agent-runtime-manager': 1,
    'acp/specialist-switch-recovery.integration': 2
  },
  'verifies installed desktop routing through a real ACP turn|opencode-(anthropic|openai)'
)
// Length recovery is a 1.x contract. Exercise stop on both generations.
contracts('reviewer-v2', { 'acp/opencode-reviewer.integration': 1 }, 'finishes with stop$', {
  OPENCODE_REVIEWER_TEST_PATH: v2
})

check(
  'desktop',
  (file) =>
    execFileSync(
      process.execPath,
      [
        'node_modules/@playwright/test/cli.js',
        'test',
        'e2e/opencode-desktop-tools.spec.ts',
        '--reporter=list,json'
      ],
      {
        stdio: 'inherit',
        env: {
          ...env,
          PATH: dirname(v1) + ';' + env.PATH,
          OPEN_SCIENCE_TEST_OPENCODE_DESKTOP: '1',
          OPEN_SCIENCE_TEST_OPENCODE_PROCESSES: '1',
          PLAYWRIGHT_JSON_OUTPUT_NAME: file
        }
      }
    ),
  verifyDesktop
)

if (failures.length) throw new Error('OpenCode validation failed: ' + failures.join(', '))
