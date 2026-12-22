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

/**
 * `stubs` replaces whole modules with the given JS source (e.g. a test-controlled
 * `electron` or `electron-updater`); the default `electron` stub is used otherwise.
 */
export async function importBundled<T = any>(entry: string, opts: { stubs?: Record<string, string> } = {}): Promise<T> {
  const dir = testDir('autodev-app-test-')
  const defaultElectron = `
    const userData = ${JSON.stringify(dir)}
    export const app = { getPath: () => userData, getAppPath: () => userData, getVersion: () => '0.0.0-test', isPackaged: false, on() {}, whenReady: () => Promise.resolve() }
    export const safeStorage = { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => String(b) }
    export const shell = { openPath: async () => '', openExternal: async () => {} }
    export const BrowserWindow = class { static getAllWindows() { return [] } }
    export const ipcMain = { handle() {}, on() {} }
    export default { app, safeStorage, shell, BrowserWindow, ipcMain }
  `
  const stubs: Record<string, string> = { electron: defaultElectron, ...(opts.stubs ?? {}) }
  const escapeRe = (k: string): string => k.replace(/[.*+?^$()|[\]\\{}-]/g, '\\$&')
  const stubFilter = new RegExp('^(' + Object.keys(stubs).map(escapeRe).join('|') + ')$')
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
      name: 'module-stubs',
      setup(b) {
        b.onResolve({ filter: stubFilter }, (a) => ({ path: a.path, namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({ contents: stubs[a.path], loader: 'js' }))
      }
    }]
  })
  const file = join(dir, 'bundle.mjs')
  writeFileSync(file, out.outputFiles[0].text)
  return import(pathToFileURL(file).href) as Promise<T>
}
