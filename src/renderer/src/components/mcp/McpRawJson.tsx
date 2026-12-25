import React from 'react'
import { JsonCodeBlock } from './JsonCodeBlock'
import { maskMcpJson, restoreMcpSecrets, unmatchedMcpMasks } from '@renderer/lib/mcpSecretMask'

/**
 * Raw `.mcp.json` view. The textarea and the tinted text both show the masked
 * document, so a header/env secret never lands in page text or in an attribute.
 * `onChange` receives the real document: an untouched mask is the stored secret
 * again, and a value the user changed replaces it.
 */
export function McpRawJson({
  value,
  onChange,
  readOnly = false,
  highlightLine,
  problem
}: {
  value: string
  onChange: (next: string) => void
  readOnly?: boolean
  highlightLine?: number
  problem?: string
}): React.JSX.Element {
  const shown = React.useMemo(() => maskMcpJson(value), [value])
  const emit = React.useCallback((next: string) => {
    // A mask that lost its path (renamed server/key) would be saved as bullets.
    // Refuse it, like Pixel Office's 422, instead of writing the mask as the secret.
    if (unmatchedMcpMasks(value, next).length) return
    onChange(restoreMcpSecrets(value, next))
  }, [onChange, value])
  return (
    <JsonCodeBlock
      value={shown}
      onChange={emit}
      readOnly={readOnly}
      highlightLine={highlightLine}
      problem={problem}
    />
  )
}

export default McpRawJson
