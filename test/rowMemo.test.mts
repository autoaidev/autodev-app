// Row/card memoisation: stable callback proxies that always call the LATEST closure,
// shallow prop equality, and roster identity reuse so unchanged office characters
// keep their object (and their memoised card skips re-rendering). Run: `npm test`
import { test } from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { stabilizeProps, shallowEqualProps, memoRow } from '../src/renderer/src/lib/stableMemo.ts'
import { agentEqual, reuseUnchanged } from '../src/renderer/src/services/officeAgentEqual.ts'

test('stabilizeProps: function props become stable proxies that call the latest closure', () => {
  const proxies = new Map()
  const calls: string[] = []
  let latest = { id: 'a', onSelect: (x: string) => calls.push('v1:' + x) }
  const s1 = stabilizeProps(latest, proxies, () => latest)
  latest = { id: 'a', onSelect: (x: string) => calls.push('v2:' + x) }
  const s2 = stabilizeProps(latest, proxies, () => latest)
  assert.equal(s1.onSelect, s2.onSelect, 'proxy identity is stable across renders')
  assert.equal(s1.id, 'a')
  s1.onSelect('p') // an old proxy reference still reaches the NEW closure
  assert.deepEqual(calls, ['v2:p'])
})

test('stabilizeProps: the stale-Set toggle hazard is gone (proxy reads the latest Set)', () => {
  const proxies = new Map()
  let checked = new Set<string>()
  const changes: string[][] = []
  const render = () => ({ onToggle: () => { const n = new Set(checked); n.has('x') ? n.delete('x') : n.add('x'); checked = n; changes.push([...n]) } })
  let props = render()
  const first = stabilizeProps(props, proxies, () => props)
  first.onToggle() // {x}
  props = render() // parent re-rendered with the new Set; memo row kept `first`
  stabilizeProps(props, proxies, () => props)
  first.onToggle() // must toggle from {x}, not from the stale empty Set
  assert.deepEqual(changes, [['x'], []])
})

test('stabilizeProps: props without functions are returned as-is; undefined → function changes identity', () => {
  const proxies = new Map()
  const p = { a: 1, b: 'x' }
  assert.equal(stabilizeProps(p, proxies, () => p), p)
  let q: { onStop?: () => void } = {}
  const s1 = stabilizeProps(q, proxies, () => q)
  q = { onStop: () => {} }
  const s2 = stabilizeProps(q, proxies, () => q)
  assert.equal(s1.onStop, undefined)
  assert.equal(typeof s2.onStop, 'function')
  assert.equal(shallowEqualProps(s1, s2), false)
})

test('shallowEqualProps: identity per key, optional by-value keys', () => {
  const agent = { id: 1 }
  assert.equal(shallowEqualProps({ agent, n: 1 }, { agent, n: 1 }), true)
  assert.equal(shallowEqualProps({ agent, n: 1 }, { agent: { id: 1 }, n: 1 }), false)
  assert.equal(shallowEqualProps({ agent, n: 1 }, { agent: { id: 1 }, n: 1 }, new Set(['agent'])), true)
  assert.equal(shallowEqualProps({ agent }, { agent: { id: 2 } }, new Set(['agent'])), false)
  assert.equal(shallowEqualProps({ a: 1 }, { a: 1, b: undefined }), false)
  assert.equal(shallowEqualProps({ a: NaN }, { a: NaN }), true)
})

test('memoRow renders the same markup as the bare component', () => {
  function Row({ name, onClick }: { name: string; onClick: () => void }) {
    return React.createElement('button', { onClick, 'data-n': name }, name)
  }
  const M = memoRow(Row, { displayName: 'Row' })
  const html = renderToStaticMarkup(React.createElement(M, { name: 'ada', onClick: () => {} }))
  assert.equal(html, renderToStaticMarkup(React.createElement(Row, { name: 'ada', onClick: () => {} })))
  assert.equal(M.displayName, 'StableRow(Row)')
})

const ch = (id: string, over: Record<string, unknown> = {}) => ({ office: 'O', officeSlug: 'o', id, name: 'N' + id, slug: 's' + id, online: true, status: 'idle', ...over })

test('reuseUnchanged keeps unchanged characters identical and replaces changed ones', () => {
  const prev = [ch('1'), ch('2'), ch('3')]
  const next = [ch('1'), ch('2', { status: 'working' }), ch('3'), ch('4')]
  const out = reuseUnchanged(next, prev)
  assert.equal(out[0], prev[0])
  assert.notEqual(out[1], prev[1])
  assert.equal(out[1].status, 'working')
  assert.equal(out[2], prev[2])
  assert.equal(out[3], next[3])
  assert.equal(reuseUnchanged(next, []), next)
})

test('reuseUnchanged keys by office + id (same id in two offices never cross-matches)', () => {
  const prev = [ch('1', { officeSlug: 'a', name: 'A' })]
  const next = [ch('1', { officeSlug: 'b', name: 'A' })]
  assert.equal(reuseUnchanged(next, prev)[0], next[0])
})

test('agentEqual covers emoji / avatarIndex / leader so reuse can never hide a change', () => {
  assert.equal(agentEqual(ch('1', { emoji: 'a' }), ch('1', { emoji: 'b' })), false)
  assert.equal(agentEqual(ch('1', { avatarIndex: 1 }), ch('1', { avatarIndex: 2 })), false)
  assert.equal(agentEqual(ch('1', { isLeader: true }), ch('1')), false)
  assert.equal(agentEqual(ch('1', { isLeader: false }), ch('1')), true)
  assert.equal(agentEqual(ch('1', { reach: 'wake' }), ch('1', { reach: 'check' })), false)
  assert.equal(agentEqual(ch('1', { machineHere: { user: 'chunkfs', sameUser: false } }), ch('1')), false)
})

import { installTempCleanup } from './tmp.mts'
installTempCleanup()
