/**
 * Preloaded by `npm test` (`node --import ./test/tmpGuard.mts`) so every test
 * process arms the temp-dir sweep even if a file forgets installTempCleanup().
 */
import { armProcessCleanup } from './tmp.mts'

armProcessCleanup()
