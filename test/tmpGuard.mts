/**
 * Preloaded by `npm test` (`node --import ./test/tmpGuard.mts`) so every test
 * process arms the temp-dir sweep even if a file forgets installTempCleanup().
 *
 * Source files import each other without a suffix (the app bundler adds it).
 * Node loading those files for unit tests does not, so resolve `./x` to `./x.ts`.
 */
import { registerHooks } from 'node:module'
import { armProcessCleanup } from './tmp.mts'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(?:[cm]?[jt]s|json|node|css|svg)$/.test(specifier)) {
      try { return nextResolve(`${specifier}.ts`, context) } catch { /* not a .ts file */ }
    }
    return nextResolve(specifier, context)
  }
})

armProcessCleanup()
