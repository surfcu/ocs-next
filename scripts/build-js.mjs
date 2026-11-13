import { build } from 'vite'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const targets = [
  {
    name: 'files-action',
    globalName: 'OcsFilesAction',
    entry: resolve(rootDir, 'src/files-action.js'),
    format: 'iife',
    emptyOutDir: true,
  },
  {
    name: 'editor-host',
    globalName: 'OcsEditorHost',
    entry: resolve(rootDir, 'src/editor-host.js'),
    format: 'iife',
    emptyOutDir: false,
  },
  {
    name: 'frame-boot',
    entry: resolve(rootDir, 'src/frame-boot.js'),
    format: 'es',
    emptyOutDir: false,
  },
]

for (const target of targets) {
  await build({
    configFile: false,
    root: rootDir,
    publicDir: false,
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
    },
    build: {
      outDir: 'js',
      emptyOutDir: target.emptyOutDir,
      sourcemap: true,
      lib: {
        entry: target.entry,
        name: target.globalName,
        formats: [target.format],
        fileName: () => `${target.name}.js`,
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  })
}
