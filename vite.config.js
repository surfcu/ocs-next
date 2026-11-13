import { defineConfig } from 'vite'
import { resolve } from 'node:path'

export default defineConfig({
  publicDir: false,
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  build: {
    outDir: 'js',
    emptyOutDir: true,
    sourcemap: true,
    rollupOptions: {
      input: {
        'files-action': resolve(__dirname, 'src/files-action.js'),
        'editor-host': resolve(__dirname, 'src/editor-host.js'),
        'frame-boot': resolve(__dirname, 'src/frame-boot.js'),
      },
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name]-[hash].js',
      },
    },
  },
})
