import { resolve } from 'path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  // node_modules dependencies stay external in main + preload (the electron-vite default).
  main: {},
  preload: {},
  renderer: {
    resolve: { alias: { '@renderer': resolve('src/renderer/src') } },
    plugins: [react()],
    // Minify the renderer (the entry chunk was ~1.1 MB unminified: less to read,
    // parse and compile on every cold start) — whitespace + syntax only, NO
    // identifier mangling, so every function/component keeps its real source name:
    // in V8 CPU profiles (live profiling), stack traces in main.log, React names
    // and the speed harness's per-site attribution (1132 → 766 KB entry chunk).
    // NOT `keepNames`: esbuild implemented it by wrapping every named function —
    // including the ~740 closures components create on EVERY render — in a
    // `__name(fn, "x")` (Object.defineProperty) call: measured +33 ms / 15 s of
    // renderer script in a busy Office view. And it does not help profiles anyway:
    // the V8 profiler reports the mangled source name, not the runtime `.name`.
    build: {
      minify: 'oxc',
      rolldownOptions: { output: { minify: { compress: true, mangle: false, codegen: { removeWhitespace: true } } } },
      // Hidden source maps: emitted for post-mortem symbolication but not referenced
      // from the bundle, and never packaged (electron-builder.yml excludes **/*.map).
      sourcemap: 'hidden'
    }
  }
})
