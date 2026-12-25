/**
 * Test-only entry. Bundled so the raw view and react-dom/server share one React
 * (a second copy leaves the hook dispatcher null). Not a *.test.mts file.
 */
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { McpRawJson } from '../src/renderer/src/components/mcp/McpRawJson'
import { ServerRow } from '../src/renderer/src/components/mcp/ServerRow'
import type { McpServerStatus } from '../src/renderer/src/components/mcp/mcpStatus'

export function renderRaw(value: string): string {
  return renderToStaticMarkup(
    React.createElement(McpRawJson, {
      value,
      onChange: () => {},
      readOnly: true
    })
  )
}

/** Connectivity rows. `detail` is the command line or host the tab shows; `error` is the failing-panel copy. */
export function renderConnectivity(rows: { name: string; detail: string; error?: string; status?: McpServerStatus['status']; kind?: McpServerStatus['kind'] }[]): string {
  return renderToStaticMarkup(
    React.createElement(
      'div',
      { 'data-connectivity': 'true' },
      rows.map((row) =>
        React.createElement(ServerRow, {
          key: row.name,
          server: {
            name: row.name,
            kind: row.kind ?? 'stdio',
            detail: row.detail,
            builtin: false,
            enabled: true,
            status: row.status ?? 'ready',
            error: row.error
          }
        })
      )
    )
  )
}
