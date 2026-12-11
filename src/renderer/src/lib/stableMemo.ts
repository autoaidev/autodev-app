/**
 * memoRow — React.memo for list rows/cards whose parents pass inline callbacks.
 *
 * A row like `<AgentRow onSelect={() => onSelect(a.path)} … />` gets a NEW function
 * every parent render, so plain React.memo never bails out and one agent's update
 * re-renders every row. Comparing only data props is not safe either: a skipped row
 * would keep calling a STALE closure (e.g. a toggle that closes over the previous
 * selection Set).
 *
 * memoRow fixes both: every function-valued prop is replaced by a proxy that is
 * stable for the row's lifetime and always calls the LATEST function the parent
 * passed. The memo then compares data props only, and callbacks stay current.
 *
 * Written without JSX so the pure core (stabilizeProps / shallowEqualProps) is
 * unit-testable under node --test.
 */
import React from 'react'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (...args: any[]) => any

/**
 * Replace each function-valued prop with a stable proxy kept in `proxies` (one per
 * prop name) that forwards to `latest()[name]` at call time. Non-function props
 * pass through, so a prop switching between undefined and a function still changes
 * identity (undefined → proxy) and re-renders the row. Returns `props` itself when
 * it has no functions.
 */
export function stabilizeProps<P extends object>(props: P, proxies: Map<string, AnyFn>, latest: () => P): P {
  let out: Record<string, unknown> | null = null
  for (const k of Object.keys(props)) {
    const v = (props as Record<string, unknown>)[k]
    if (typeof v !== 'function') continue
    let px = proxies.get(k)
    if (!px) {
      px = (...args: unknown[]) => {
        const f = (latest() as Record<string, unknown>)[k]
        return typeof f === 'function' ? (f as AnyFn)(...args) : undefined
      }
      proxies.set(k, px)
    }
    ;(out ??= { ...(props as Record<string, unknown>) })[k] = px
  }
  return (out as P | null) ?? props
}

function shallowObjEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  const ka = Object.keys(a as object)
  const kb = Object.keys(b as object)
  if (ka.length !== kb.length) return false
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false
    if (!Object.is((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false
  }
  return true
}

/**
 * Shallow prop equality. Keys in `byValue` are compared one level deep instead of
 * by identity (for small value objects a parent rebuilds every render, such as a
 * row's `action` descriptor).
 */
export function shallowEqualProps(a: object, b: object, byValue?: ReadonlySet<string>): boolean {
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false
    const x = (a as Record<string, unknown>)[k]
    const y = (b as Record<string, unknown>)[k]
    if (Object.is(x, y)) continue
    if (byValue?.has(k) && shallowObjEqual(x, y)) continue
    return false
  }
  return true
}

export interface MemoRowOptions {
  /** Props compared one level deep rather than by identity. */
  byValue?: string[]
  displayName?: string
}

export function memoRow<P extends object>(Comp: React.ComponentType<P>, opts: MemoRowOptions = {}): React.FC<P> {
  const byValue = opts.byValue?.length ? new Set(opts.byValue) : undefined
  const Inner = React.memo(Comp, (a, b) => shallowEqualProps(a, b, byValue))
  const name = opts.displayName ?? Comp.displayName ?? Comp.name ?? 'Row'
  Inner.displayName = `Memo(${name})`
  function StableRow(props: P): React.ReactElement {
    const latest = React.useRef(props)
    // Insertion effects run first in the commit, before any layout/passive effect
    // or event handler can call a proxy, so proxies always see committed props.
    React.useInsertionEffect(() => {
      latest.current = props
    })
    const proxies = React.useRef<Map<string, AnyFn> | null>(null)
    if (!proxies.current) proxies.current = new Map()
    const stable = stabilizeProps(props, proxies.current, () => latest.current)
    return React.createElement(Inner as unknown as React.ComponentType<P>, stable)
  }
  StableRow.displayName = `StableRow(${name})`
  return StableRow
}
