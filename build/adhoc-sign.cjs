/* eslint-disable @typescript-eslint/no-require-imports */

// electron-builder afterPack hook: sign loose resources before the outer application.
//
// Without an Apple "Developer ID Application" certificate, electron-builder skips code
// signing entirely. That leaves the bundle with only Electron's linker-level ad-hoc
// signature on the main binary and no sealed resources (`_CodeSignature`), so
// `codesign --verify` reports "code has no resources but signature indicates they must
// be present". On any *downloaded* (quarantined) copy, Gatekeeper reads that broken
// signature and refuses to launch the app with the un-bypassable "… is damaged and
// can't be opened" error — hence "installs but no window appears".
//
// A deep ad-hoc sign (`codesign --sign -`) produces a valid, self-consistent signature.
// The app still has no Developer ID, so a quarantined copy is still blocked by
// Gatekeeper — but now with the *bypassable* "unidentified developer" prompt, so
// recipients can right-click → Open (or run `xattr -dr com.apple.quarantine <app>`).
//
// This hook runs during the pack phase, before electron-builder's own (skipped) signing
// step, so the ad-hoc signature survives into the DMG/zip. If a real signing identity is
// ever configured, electron-builder's signing step overrides this ad-hoc signature.
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const verifyPackagedNativeComponents = require('./verify-native-components.cjs')
const verifyDictationPayload = require('../scripts/verify-dictation-payload.cjs')

/** @param {import('electron-builder').AfterPackContext} context */
exports.default = async function adhocSign(context) {
  const arch = require('builder-util').Arch[context.arch]
  if (context.electronPlatformName !== 'darwin') {
    await verifyDictationPayload(context.appOutDir, `${context.electronPlatformName}-${arch}`)
    await verifyPackagedNativeComponents(
      path.join(context.appOutDir, 'resources'),
      `${context.electronPlatformName}-${arch}`
    )
    return
  }

  let appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  if (!fs.existsSync(appPath)) {
    const found = fs.readdirSync(context.appOutDir).find((entry) => entry.endsWith('.app'))
    if (!found) throw new Error(`[adhoc-sign] no .app bundle found in ${context.appOutDir}`)
    appPath = path.join(context.appOutDir, found)
  }

  const sparkleKey = process.env.MAC_SPARKLE_PUBLIC_KEY
  if (sparkleKey) {
    if (!/^[A-Za-z0-9+/]{43}=$/.test(sparkleKey)) throw new Error('Invalid Sparkle public key')
    const sdk = process.env.MAC_SPARKLE_SDK
    if (!sdk) throw new Error('Missing verified Sparkle SDK')
    const contents = path.join(appPath, 'Contents')
    execFileSync('ditto', [
      path.join(sdk, 'Sparkle.framework'),
      path.join(contents, 'Frameworks/Sparkle.framework')
    ])
    fs.copyFileSync(path.join(sdk, 'bin/BinaryDelta'), path.join(contents, 'MacOS/BinaryDelta'))
    fs.chmodSync(path.join(contents, 'MacOS/BinaryDelta'), 0o755)
    fs.copyFileSync(path.join(sdk, 'LICENSE'), path.join(contents, 'Resources/Sparkle-LICENSE'))
    const plist = path.join(contents, 'Info.plist')
    for (const [key, type, value] of [
      ['SUPublicEDKey', '-string', sparkleKey],
      ['SUEnableAutomaticChecks', '-bool', 'NO'],
      ['SUAutomaticallyUpdate', '-bool', 'NO']
    ])
      execFileSync('/usr/bin/plutil', ['-insert', key, type, value, plist])
    execFileSync('/usr/bin/xcrun', [
      'clang',
      '-Os',
      '-arch',
      arch === 'x64' ? 'x86_64' : arch,
      '-fobjc-arc',
      '-mmacosx-version-min=12.0',
      '-I' + path.resolve(path.dirname(process.execPath), '../include/node'),
      '-bundle',
      '-undefined',
      'dynamic_lookup',
      path.join(__dirname, 'mac-sparkle/driver.m'),
      '-o',
      path.join(contents, 'Resources/mac-sparkle.node')
    ])
    fs.writeFileSync(path.join(contents, 'Resources/mac-sparkle.pub'), sparkleKey)
  }

  await verifyDictationPayload(appPath, `darwin-${arch}`)
  const preserved = await verifyPackagedNativeComponents(
    path.join(appPath, 'Contents/Resources'),
    `darwin-${arch}`
  )

  execFileSync('/usr/bin/xcrun', [
    'clang',
    '-Os',
    '-fblocks',
    '-arch',
    arch === 'x64' ? 'x86_64' : arch,
    '-mmacosx-version-min=12.0',
    '-framework',
    'Network',
    path.join(__dirname, 'mac-update-network.c'),
    '-o',
    path.join(appPath, 'Contents/MacOS/mac-update-network')
  ])

  execFileSync('/usr/bin/xcrun', [
    'clang',
    '-Os',
    '-fobjc-arc',
    '-fblocks',
    '-arch',
    arch === 'x64' ? 'x86_64' : arch,
    '-mmacosx-version-min=12.0',
    '-framework',
    'AppKit',
    path.join(__dirname, 'mac-open-after-update.m'),
    '-o',
    path.join(appPath, 'Contents/MacOS/mac-open-after-update')
  ])

  const entitlements = path.join(__dirname, 'entitlements.mac.plist')

  const macho = new Set(['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca'])
  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  const signLoose = (directory) => {
    if (!fs.existsSync(directory)) return
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        signLoose(file)
        continue
      }
      if (!entry.isFile() || preserved.has(file)) continue
      const fd = fs.openSync(file, 'r')
      const magic = Buffer.alloc(4)
      try {
        fs.readSync(fd, magic, 0, 4, 0)
      } finally {
        fs.closeSync(fd)
      }
      if (macho.has(magic.toString('hex')))
        execFileSync(
          'codesign',
          ['--force', '--options', 'runtime', '--sign', '-', '--entitlements', entitlements, file],
          { stdio: 'inherit' }
        )
    }
  }
  signLoose(path.join(appPath, 'Contents/Resources/node-runtime'))
  // Includes backend/resources/micromamba: --deep does not sign loose resource executables.
  signLoose(path.join(appPath, 'Contents/Resources/backend'))

  // --deep signs nested frameworks, helpers and the bundled native `claude` binary.
  execFileSync(
    'codesign',
    ['--force', '--deep', '--sign', '-', '--entitlements', entitlements, appPath],
    { stdio: 'inherit' }
  )

  console.log(`[adhoc-sign] deep ad-hoc signed ${path.basename(appPath)}`)
}
