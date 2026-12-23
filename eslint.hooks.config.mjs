// One rule, on purpose: React's own rules-of-hooks over the renderer.
//
// This is not a style linter. It exists because a hook below an early return in
// ChatTab changed the hook count between renders and replaced the whole Agents
// screen with "Minified React error #300" (0.3.170). `npm run lint:hooks` runs it,
// and test/hookOrder.test.mts runs the same config inside `npm test`.
import reactHooks from 'eslint-plugin-react-hooks'
import tsParser from '@typescript-eslint/parser'

export default [
  { ignores: ['**/_archive/**', 'out/**', 'dist/**', 'node_modules/**'] },
  {
    files: ['src/renderer/src/**/*.{ts,tsx}'],
    languageOptions: { parser: tsParser, parserOptions: { ecmaFeatures: { jsx: true }, sourceType: 'module' } },
    plugins: { 'react-hooks': reactHooks },
    // Inline comments cannot switch the rule off (and comments for rules this config
    // does not load are not errors).
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'off' },
    rules: { 'react-hooks/rules-of-hooks': 'error' }
  }
]
