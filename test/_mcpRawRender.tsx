/**
 * Test-only entry. Bundled so the raw view and react-dom/server share one React
 * (a second copy leaves the hook dispatcher null). Not a *.test.mts file.
 */
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { McpRawJson } from '../src/renderer/src/components/mcp/McpRawJson'

export function renderRaw(value: string): string {
  return renderToStaticMarkup(
    React.createElement(McpRawJson, {
      value,
      onChange: () => {},
      readOnly: true
    })
  )
}
