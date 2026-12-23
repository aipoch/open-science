import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { CODEBUDDY_VERSION } from './codebuddy-install'
import { detectCodeBuddy, type CodeBuddyDetectDeps } from './codebuddy-detect'
import { probeCodeBuddy, readCodeBuddyVersion } from './codebuddy-probe'

const deps = (installed: Record<string, string>): CodeBuddyDetectDeps => ({
  env: { PATH: '/usr/bin:/usr/local/bin' },
  homePath: '/home/user',
  platform: 'linux',
  isExecutable: (candidate) => Promise.resolve(candidate in installed),
  probe: async () => true,
  getVersion: (candidate) => Promise.resolve(installed[candidate]),
  resolveNpmBinDirs: () => Promise.resolve(['/npm/bin'])
})

describe('codebuddy detection', () => {
  it.each(['2.138.0', CODEBUDDY_VERSION, '9.0.0'])(
    'finds a capable CLI reporting %s',
    async (version) => {
      await expect(detectCodeBuddy(deps({ '/usr/local/bin/codebuddy': version }))).resolves.toEqual(
        { resolvedPath: '/usr/local/bin/codebuddy', version }
      )
    }
  )

  it('accepts the package command alias from npm global bin', async () => {
    await expect(
      detectCodeBuddy(deps({ '/npm/bin/codebuddy-code': CODEBUDDY_VERSION }))
    ).resolves.toEqual({
      resolvedPath: '/npm/bin/codebuddy-code',
      version: CODEBUDDY_VERSION
    })
  })

  it('passes cancellation through directory and version probes', async () => {
    const controller = new AbortController()
    const resolveNpmBinDirs = vi.fn().mockResolvedValue(['/npm/bin'])
    const getVersion = vi.fn().mockResolvedValue(CODEBUDDY_VERSION)

    await detectCodeBuddy(
      {
        ...deps({ '/npm/bin/codebuddy': CODEBUDDY_VERSION }),
        resolveNpmBinDirs,
        getVersion
      },
      controller.signal
    )

    expect(resolveNpmBinDirs).toHaveBeenCalledWith(controller.signal)
    expect(getVersion).toHaveBeenCalledWith('/npm/bin/codebuddy', controller.signal)
  })

  it('continues after a broken shim and a pinned but incapable CLI, even without version output', async () => {
    const installed = deps({
      '/usr/bin/codebuddy': CODEBUDDY_VERSION,
      '/usr/local/bin/codebuddy': CODEBUDDY_VERSION,
      '/npm/bin/cbc': 'unknown'
    })
    const probe = vi
      .fn()
      .mockRejectedValueOnce(new Error('exit'))
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
    const getVersion = vi.fn().mockRejectedValue(new Error('no version output'))
    await expect(
      detectCodeBuddy({ ...installed, probe, getVersion }, undefined, {
        storedPath: '/usr/bin/codebuddy'
      })
    ).resolves.toEqual({ resolvedPath: '/npm/bin/cbc' })
    expect(probe).toHaveBeenCalledTimes(3)
    expect(getVersion).toHaveBeenCalledOnce()
  })

  it('only requires the requested subscription site and falls back for that site', async () => {
    const storedPath = '/usr/bin/codebuddy'
    const fallback = '/npm/bin/cbc'
    const installed = deps({ [storedPath]: '1.0.0', [fallback]: '1.0.0' })
    installed.probe = async (candidate, site) => candidate === fallback || site !== 'external'
    for (const site of [undefined, 'internal', 'external'] as const) {
      const detected = await detectCodeBuddy(installed, undefined, { storedPath, site })
      expect(detected?.resolvedPath).toBe(site === 'external' ? fallback : storedPath)
    }
  })

  it('stops discovery on cancellation during ACP initialization', async () => {
    const controller = new AbortController()
    const installed = deps({ '/usr/bin/cbc': '1' })
    const probe = vi.fn(async () => {
      controller.abort()
      return false
    })
    await expect(detectCodeBuddy({ ...installed, probe }, controller.signal)).rejects.toMatchObject(
      { name: 'AbortError' }
    )
    expect(probe).toHaveBeenCalledWith('/usr/bin/cbc', undefined, controller.signal)
  })

  it('accepts the cross-framework E2E fake agent executable under the CodeBuddy ACP probe', async () => {
    const fakeAgentPath = resolve('e2e/fixtures/fake-opencode.mjs')
    const root = await mkdtemp(join(tmpdir(), 'open-science-codebuddy-e2e-probe-'))
    const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`
    try {
      const codebuddyPath = join(root, process.platform === 'win32' ? 'codebuddy.cmd' : 'codebuddy')
      await writeFile(
        codebuddyPath,
        process.platform === 'win32'
          ? `@echo off\r\nif "%~1"=="--version" (echo ${CODEBUDDY_VERSION} & exit /b 0)\r\n"${process.execPath}" "${fakeAgentPath}" %*\r\n`
          : `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${CODEBUDDY_VERSION}; exit 0; fi\nexec ${shellQuote(process.execPath)} ${shellQuote(fakeAgentPath)} "$@"\n`,
        'utf8'
      )
      if (process.platform !== 'win32') await chmod(codebuddyPath, 0o755)

      await expect(probeCodeBuddy(codebuddyPath, undefined)).resolves.toBe(true)

      const detected = await detectCodeBuddy(
        {
          env: { PATH: '' },
          homePath: root,
          platform: process.platform,
          isExecutable: async (candidate) => candidate === codebuddyPath,
          probe: probeCodeBuddy,
          getVersion: readCodeBuddyVersion,
          resolveNpmBinDirs: async () => []
        },
        undefined,
        { storedPath: codebuddyPath, includeVersion: false }
      )
      expect(detected).toEqual({ resolvedPath: codebuddyPath })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 20_000)
})
