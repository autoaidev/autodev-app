import React from 'react'

/**
 * SecretInput — an <input> for a password, token or key whose value never lands in
 * an HTML attribute.
 *
 * A React-controlled input (`value={password}`) mirrors every keystroke into the
 * element's `value` ATTRIBUTE (React keeps `defaultValue` in step with `value`), so
 * the secret sits in the DOM as markup: `<input type="password" value="hunter2">`.
 * Anything that reads the document's HTML sees it: a DOM snapshot in a bug report,
 * dev tools, a screen-capture or accessibility tool, an injected script.
 *
 * This component has the same contract for its parent (`value` in, `onChange` out)
 * but leaves the element uncontrolled: React is never given `value` or
 * `defaultValue`, so there is no attribute. The parent's value is written to the
 * element's `value` PROPERTY only when the two differ (a reset after submit, a
 * programmatic clear), which never moves the caret while the user types.
 */
export type SecretInputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'defaultValue' | 'type'> & {
  value: string
  /** "password" unless a caller needs another masked type. */
  type?: 'password'
}

export const SecretInput = React.forwardRef<HTMLInputElement, SecretInputProps>(function SecretInput(
  { value, type = 'password', ...rest },
  ref
) {
  const own = React.useRef<HTMLInputElement | null>(null)
  const setRef = React.useCallback(
    (el: HTMLInputElement | null) => {
      own.current = el
      if (typeof ref === 'function') ref(el)
      else if (ref) (ref as React.MutableRefObject<HTMLInputElement | null>).current = el
    },
    [ref]
  )
  React.useLayoutEffect(() => {
    const el = own.current
    if (el && el.value !== value) el.value = value
  }, [value])
  return <input {...rest} ref={setRef} type={type} />
})

export default SecretInput
