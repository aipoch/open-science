// Promotion is a reviewed source change, never a renderer option or a remote flag.
// pending -> approved (publication only) -> published (served bytes verified).
export const narrationRollout = (): 'pending' | 'approved' | 'published' => 'pending'
// Null upstream denotes a transformed file. Only this exact CDN object is compatible.
const chineseAssets = [
  {
    file: 'model_zh_uint8.onnx',
    size: 127417769,
    sha256: '1b42bf80cf7c4935133a914ed9d8a3e0659030b40bdc98ef8dbb96d60799da82'
  },
  {
    file: 'tokenizer.json',
    size: 4944,
    sha256: '5715a60b09d5e4b9074435d68c6ccd5675b9d48b220e109fdea3cda681e23d15'
  },
  {
    file: 'zm_009.bin',
    size: 522240,
    sha256: '7b74d6ed22f201e2fa28758e78ce6197082779f2b80e69ea1bf877908609514a'
  },
  {
    file: 'segment.bin.gz',
    size: 1905174,
    sha256: '5d1928ede54f6e2e75afa569ab276c5cc02f317aac8491421a4b518fd951653a'
  },
  {
    file: 'pronunciation.bin.gz',
    size: 373984,
    sha256: '3dfb66eb46ab93f618d8d2e94ecae1e2d4bd5248d5ea48934e4ac2ef20123fdb'
  },
  {
    file: 'en.bin.gz',
    size: 1359491,
    sha256: 'cd93d2a9ea557137bbd7ffa6a366294bcc4dac3b13f4cc318aab9bc63a536b67'
  }
] as const
const source =
  'https://huggingface.co/onnx-community/Kokoro-82M-v1.1-zh-ONNX/resolve/6cc0f0d2ebe369a68b0df87c2b65c1af8c0ac3e3'
export const mandarinAssets = chineseAssets.map((asset) => ({
  ...asset,
  upstream:
    asset.file === 'tokenizer.json'
      ? `${source}/tokenizer.json`
      : asset.file === 'zm_009.bin'
        ? `${source}/voices/zm_009.bin`
        : null
}))

// @echogarden/espeak-ng-emscripten 0.3.5. Never execute the upstream package entry
// point directly. Both compressed and expanded pronunciation data are pinned.
export const [romanceScript, romanceData] = [
  {
    file: 'espeak-ng.js',
    size: 841996,
    sha256: '3502d997af2640e54518a06845776c8507bfeebd8ff75f80176370e35de9896b'
  },
  {
    file: 'espeak-ng.data',
    size: 24014553,
    sha256: 'f7f8eff5685c709db9dae81e88a0e0556867d60514f7308ae99e0579369397b5'
  }
] as const
const engineSource = 'https://unpkg.com/@echogarden/espeak-ng-emscripten@0.3.5'
export const compressedRomanceData = {
  file: 'espeak-ng.bin.gz',
  size: 12265449,
  sha256: '3e7ea61b5f19800b4b7ce56e492c05be497b48fab4d1d9dc405bbb19cba023c8'
} as const
export const romanceAssets = [
  { ...romanceScript, upstream: `${engineSource}/espeak-ng.js` },
  { ...compressedRomanceData, upstream: null },
  {
    file: 'espeak-ng-license.txt',
    size: 35147,
    sha256: '8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903',
    upstream: `${engineSource}/COPYING`
  }
] as const
