// Test helper (not a test: the runner only picks up *.test.mts). Bundles a source
// module that node can't load directly — extension-less imports, `electron`, React —
// with esbuild (already installed via electron-vite) into a temp .mjs and imports
// it. `electron` is replaced by a small stub whose userData is a temp folder.
import { build } from 'esbuild'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

/** A temp folder that is gone when the test file is done (they used to pile up in /tmp). */
export function testDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
  return dir
}
process.setMaxListeners(0)

export async function importBundled<T = any>(entry: string): Promise<T> {
  const dir = testDir('autodev-app-test-')
  const stub = `
    const userData = ${JSON.stringify(dir)}
    export const app = { getPath: () => userData, getAppPath: () => userData, getVersion: () => '0.0.0-test', isPackaged: false, on() {}, whenReady: () => Promise.resolve() }
    export const safeStorage = { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => String(b) }
    export const shell = { openPath: async () => '', openExternal: async () => {} }
    export const BrowserWindow = class { static getAllWindows() { return [] } }
    export const ipcMain = { handle() {}, on() {} }
    export default { app, safeStorage, shell, BrowserWindow, ipcMain }
  `
  const out = await build({
    entryPoints: [resolve(ROOT, entry)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
    jsx: 'automatic',
    // Components import their stylesheets + fonts; the tests only look at markup.
    loader: { '.css': 'empty', '.woff2': 'empty' },
    // ESM builds first: jsonc-parser's UMD main require()s its own files at runtime.
    mainFields: ['module', 'main'],
    alias: { '@renderer': resolve(ROOT, 'src/renderer/src') },
    define: { 'process.env.NODE_ENV': '"production"' },
    // React's CJS build calls require(); give the ESM bundle one.
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
    plugins: [{
      name: 'electron-stub',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: stub, loader: 'js' }))
      }
    }]
  })
  const file = join(dir, 'bundle.mjs')
  writeFileSync(file, out.outputFiles[0].text)
  return import(pathToFileURL(file).href) as Promise<T>
}
