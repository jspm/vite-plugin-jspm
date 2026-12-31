import { readFileSync, rmSync } from 'node:fs'
import esbuild from 'rollup-plugin-esbuild'
import dts from 'rollup-plugin-dts'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))

const external = [
  ...Object.keys(pkg.dependencies || []),
  ...Object.keys(pkg.peerDependencies || []),
  /^node:/,
]

/** Removes the output directory before the first build. */
const clean = (dir) => {
  let cleaned = false
  return {
    name: 'clean',
    buildStart() {
      if (cleaned) {
        return
      }
      cleaned = true
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export default [
  {
    input: 'src/index.ts',
    output: {
      dir: 'dist',
      format: 'esm',
    },
    external,
    plugins: [
      clean('dist'),
      esbuild({
        target: 'node20',
      }),
    ],
  },
  {
    input: 'src/index.ts',
    output: {
      file: 'dist/index.d.ts',
      format: 'esm',
    },
    external,
    plugins: [
      dts(),
    ],
  },
]
