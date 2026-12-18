/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { cpSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Use a new directory. Existing labs can cherry-pick files without losing custom work.
export function prepare(target) {
  const directory = resolve(target)
  mkdirSync(directory)
  for (const name of ['scripts', 'assets', 'example']) {
    cpSync(fileURLToPath(new URL('../' + name, import.meta.url)), join(directory, name), {
      recursive: true,
      force: false,
      errorOnExist: true
    })
  }
  const manifest = {
    private: true,
    type: 'module',
    scripts: { example: 'node example/build.mjs' },
    dependencies: {
      three: '0.187.0',
      'sculta-3d': '0.4.7',
      esbuild: '0.25.12',
      fflate: '0.8.3',
      papaparse: '5.7.0',
      'styled-exceljs': '0.21.6',
      parse5: '7.3.0'
    }
  }
  writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', {
    flag: 'wx'
  })
  return directory
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error('Pass a new authoring directory')
  console.log(prepare(process.argv[2]))
}
