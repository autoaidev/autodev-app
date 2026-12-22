import React from 'react'
import { Icon, IconName } from './Icon'
import { nextMenuIndex } from '../lib/menuPlacement'

/**
 * ContextMenu — the floating right-click agent menu (2a). Items carry an
 * optional icon, a right-aligned mono keyboard hint, and a `danger` flag; a
 * `{ separator: true }` entry draws the divider. Positioning is the caller's
 * job (pass absolute left/top via `style`, or use FloatingMenu / MenuButton,
 * which portal it and flip it to stay on screen); pass `onClose` to render a
 * click-away backdrop that dismisses the menu (`backdrop={false}` when the
 * caller handles outside clicks itself). Arrow keys / Home / End move between
 * items.
 */
export interface ContextMenuItem {
  label: string
  icon?: IconName
  /** glyph colour override (e.g. accent for the highlighted item) */
  iconColor?: string
  /** right-aligned mono shortcut hint, e.g. "⌘⏎" */
  kbd?: string
  danger?: boolean
  disabled?: boolean
  /** Hover hint. Used for the reason a disabled action can't run. */
  title?: string
  /** highlighted (accent-soft) row — the primary action */
  active?: boolean
  onClick?: () => void
}

export type ContextMenuEntry = ContextMenuItem | { separator: true }

export interface ContextMenuProps extends React.HTMLAttributes<HTMLDivElement> {
  items: ContextMenuEntry[]
  /** optional uppercase mono header (e.g. the agent id) */
  header?: string
  /** click-away handler; when set a transparent backdrop is rendered */
  onClose?: () => void
  /** Render the click-away backdrop when `onClose` is set (default true). */
  backdrop?: boolean
  /** Keep each label on one line (the menu grows to fit). Off by default. */
  nowrap?: boolean
}

function isSeparator(e: ContextMenuEntry): e is { separator: true } {
  return (e as { separator?: boolean }).separator === true
}

export function ContextMenu({
  items,
  header,
  onClose,
  backdrop = true,
  nowrap = false,
  className,
  style,
  onKeyDown,
  ...rest
}: ContextMenuProps): React.JSX.Element {
  // Arrow keys / Home / End move focus between the enabled items (wrapping).
  const onMenuKey = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    onKeyDown?.(e)
    if (e.defaultPrevented) return
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return
    const list = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')]
    const i = nextMenuIndex(list.indexOf(document.activeElement as HTMLButtonElement), list.length, e.key)
    if (i < 0) return
    e.preventDefault()
    list[i].focus()
  }
  const menu = (
    <div
      role="menu"
      className={className}
      onKeyDown={onMenuKey}
      style={{
        // Above the Toast/CliBanner (~1000) so an open menu is never painted
        // over, but below Modal (2000). Stacking: Modal > ContextMenu > Toast/Banner.
        zIndex: 1500,
        minWidth: 240,
        background: 'var(--bg-elev)',
        border: '1px solid var(--bd-strong)',
        borderRadius: 'var(--r-screen)',
        boxShadow: 'var(--shadow-menu)',
        padding: 7,
        fontSize: 'var(--fs-meta)',
        ...style
      }}
      {...rest}
    >
      {header && (
        <div
          style={{
            padding: '5px 9px 6px',
            fontFamily: 'var(--font-mono)',
            fontSize: 'var(--fs-micro)',
            color: 'var(--tx-ghost)',
            letterSpacing: 'var(--ls-state)'
          }}
        >
          {header}
        </div>
      )}
      {items.map((entry, i) => {
        if (isSeparator(entry)) {
          return (
            <div
              key={`sep-${i}`}
              role="separator"
              style={{ height: 1, background: 'var(--bd-card)', margin: '5px 4px' }}
            />
          )
        }
        const it = entry
        // A disabled <button> does not receive hover in Chromium, so its title
        // never shows. The reason lives on a wrapper, and the button lets the
        // pointer through.
        const button = (
          <button
            type="button"
            role="menuitem"
            className={it.danger ? 'ad-menuitem ad-menuitem-danger' : 'ad-menuitem'}
            disabled={it.disabled}
            title={it.disabled ? undefined : it.title}
            aria-label={it.disabled && it.title ? `${it.label}. ${it.title}` : undefined}
            onClick={() => {
              if (it.disabled) return
              it.onClick?.()
              onClose?.()
            }}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 9,
              width: '100%',
              textAlign: 'left',
              padding: '9px 12px',
              borderRadius: 'var(--r-chip)',
              border: 'none',
              // Rest / hover / keyboard-focus fills live in theme.css (.ad-menuitem);
              // only the highlighted primary row sets one inline.
              background: it.active ? 'var(--bg-accent-soft)' : undefined,
              color: it.danger
                ? 'var(--st-error)'
                : it.active
                  ? 'var(--tx-hi)'
                  : 'var(--tx-2)',
              opacity: it.disabled ? 0.45 : 1,
              cursor: it.disabled ? 'default' : 'pointer',
              pointerEvents: it.disabled && it.title ? 'none' : undefined,
              fontFamily: 'var(--font-sans)',
              fontSize: 'var(--fs-meta)'
            }}
          >
            {it.icon && (
              <Icon
                name={it.icon}
                size={12}
                color={it.iconColor ?? (it.danger ? 'var(--st-error)' : 'var(--tx-4)')}
              />
            )}
            <span style={{ flex: 1, minWidth: 0, whiteSpace: nowrap ? 'nowrap' : undefined }}>{it.label}</span>
            {it.kbd && (
              <span
                style={{
                  marginLeft: 'auto',
                  fontFamily: 'var(--font-mono)',
                  fontSize: 'var(--fs-tiny)',
                  color: it.active ? 'var(--accent-ink)' : 'var(--tx-dim)'
                }}
              >
                {it.kbd}
              </span>
            )}
          </button>
        )
        if (it.disabled && it.title) {
          return (
            <span key={it.label} role="none" title={it.title} style={{ display: 'block', cursor: 'not-allowed' }}>
              {button}
            </span>
          )
        }
        return <React.Fragment key={it.label}>{button}</React.Fragment>
      })}
    </div>
  )

  if (!onClose || !backdrop) return menu

  return (
    <>
      <div
        aria-hidden
        onClick={onClose}
        style={{ position: 'fixed', inset: 0, zIndex: 1499 }}
      />
      {menu}
    </>
  )
}

export default ContextMenu
