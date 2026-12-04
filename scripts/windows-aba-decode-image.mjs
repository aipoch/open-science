import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const load = createRequire(join(process.argv[2], 'resources', 'backend', 'package.json'))
const sharp = load('sharp')
const rgb = Buffer.from([8, 24, 150])
const png = await sharp(rgb, { raw: { width: 1, height: 1, channels: 3 } })
  .png()
  .toBuffer()
assert.deepEqual(await sharp(png).removeAlpha().toColourspace('srgb').raw().toBuffer(), rgb)
console.log(sharp.versions.sharp)
