import { build } from 'vite'
import { rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const watchMode = process.argv.includes('--watch')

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
  {
    name: 'admin-settings',
    globalName: 'OcsAdminSettings',
    entry: resolve(rootDir, 'src/admin-settings.js'),
    format: 'iife',
    emptyOutDir: false,
  },
]

function buildConfigFor(target) {
  return {
    configFile: false,
    root: rootDir,
    publicDir: false,
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
    },
    build: {
      outDir: 'js',
      emptyOutDir: watchMode ? false : target.emptyOutDir,
      ...(watchMode ? { watch: {} } : {}),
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
  }
}

if (watchMode) {
  rmSync(resolve(rootDir, 'js'), { recursive: true, force: true })
  await Promise.all(targets.map((target) => build(buildConfigFor(target))))
} else {
  for (const target of targets) {
    await build(buildConfigFor(target))
  }
}
