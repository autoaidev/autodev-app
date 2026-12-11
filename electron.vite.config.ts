import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: { plugins: [externalizeDepsPlugin()] },
  preload: { plugins: [externalizeDepsPlugin()] },
  renderer: {
    resolve: { alias: { '@renderer': resolve('src/renderer/src') } },
    plugins: [react()],
    // Minify the renderer (the entry chunk was ~1.1 MB unminified: less to read,
    // parse and compile on every cold start) — but KEEP function/class names:
    // live profiling, the speed harness's React-commit histogram and stack traces
    // in main.log all rely on readable component names in production builds.
    // Whitespace + syntax minification and identifier mangling of locals only.
    esbuild: { keepNames: true },
    build: {
      minify: 'esbuild',
      // Hidden source maps: emitted for post-mortem symbolication but not referenced
      // from the bundle, and never packaged (electron-builder.yml excludes **/*.map).
      sourcemap: 'hidden'
    }
  }
})
