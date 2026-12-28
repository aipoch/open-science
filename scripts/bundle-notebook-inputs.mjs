import { build } from 'esbuild'
import { resolve } from 'node:path'

// OpenCode loads a standalone JS plugin with its own Zod instance. Bundle the same
// input declarations used by the host, binding them to the plugin SDK at load time.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
export async function bundleNotebookInputs(path) {
  const result = await build({
    entryPoints: [path],
    bundle: true,
    write: false,
    metafile: true,
    minify: true,
    globalName: 'notebook',
    format: 'iife',
    target: 'node22',
    plugins: [
      {
        name: 'opencode-schema',
        setup(plugin) {
          plugin.onResolve({ filter: /^zod$/ }, () => ({ path: 'zod', namespace: 'sdk' }))
          plugin.onLoad({ filter: /.*/, namespace: 'sdk' }, () => ({
            contents: 'export const z = tool.schema'
          }))
        }
      }
    ]
  })
  return {
    contents: result.outputFiles[0].text,
    watchFiles: Object.keys(result.metafile.inputs)
      .filter((id) => id !== 'sdk:zod')
      .map((id) => resolve(id))
  }
}
