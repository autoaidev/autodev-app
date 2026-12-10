import React from 'react'

/**
 * A file path that truncates at the START ("…/.autodev-app/offices/acme") so the
 * meaningful tail — the folder's own name — is always visible. Full path in the
 * tooltip; text stays selectable. rtl container (ellipsis on the left) around an
 * ltr-isolated path, so slashes keep their place and copying gives the plain path.
 */
export function TailPath({
  path,
  style,
  title
}: {
  path: string
  style?: React.CSSProperties
  title?: string
}): React.JSX.Element {
  return (
    <span
      title={title ?? path}
      style={{
        display: 'block',
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        direction: 'rtl',
        textAlign: 'left',
        fontFamily: 'var(--font-mono)',
        userSelect: 'text',
        ...style
      }}
    >
      {/* ltr-isolated so the path reads normally (and copies without stray marks)
          while the rtl container puts the ellipsis on the left. */}
      <bdi dir="ltr">{path}</bdi>
    </span>
  )
}

export default TailPath
