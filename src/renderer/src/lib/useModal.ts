import { useEffect, type RefObject } from 'react'

/**
 * Keyboard focus for a modal dialog.
 *
 * `aria-modal` only tells assistive technology the page behind is inert; it does not move focus.
 * Without this, opening a dialog left focus on the button that opened it, behind the backdrop,
 * and Tab walked on through the page underneath. While `active`:
 *
 *  - focus moves into the dialog (to `initialFocus` if given, else the first control),
 *  - Tab and Shift+Tab wrap inside it,
 *  - closing it puts focus back where it was.
 */

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * Where Tab goes next among `count` controls, wrapping at both ends. `current` is -1 when focus
 * is outside the list (or on the dialog itself), in which case Tab enters at the first control
 * and Shift+Tab at the last.
 */
export function nextFocusIndex(count: number, current: number, backwards: boolean): number {
  if (count <= 0) return -1
  if (current < 0) return backwards ? count - 1 : 0
  return backwards ? (current - 1 + count) % count : (current + 1) % count
}

export function useModal(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  options: { initialFocus?: string; key?: unknown } = {}
): void {
  const { initialFocus, key } = options
  useEffect(() => {
    const dialog = ref.current
    if (!active || !dialog) return
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null

    const controls = (): HTMLElement[] =>
      Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.offsetParent !== null || el === document.activeElement)

    // Something inside may already have claimed focus (a field that gates the action); leave it.
    if (!dialog.contains(document.activeElement)) {
      const target = (initialFocus && dialog.querySelector<HTMLElement>(initialFocus)) || controls()[0]
      if (target) target.focus()
      else {
        dialog.tabIndex = -1
        dialog.focus()
      }
    }

    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Tab') return
      const list = controls()
      if (list.length === 0) {
        e.preventDefault()
        return
      }
      const at = list.indexOf(document.activeElement as HTMLElement)
      // Only take over when Tab would leave the dialog; inside it the browser's own order is right.
      const leaving = at < 0 || (!e.shiftKey && at === list.length - 1) || (e.shiftKey && at === 0)
      if (!leaving) return
      e.preventDefault()
      list[nextFocusIndex(list.length, at, e.shiftKey)].focus()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      // Back to where the person was, if that control is still on the page.
      if (previous && previous.isConnected) previous.focus()
    }
    // `key` re-arms the trap when the dialog's content is replaced by another (the next prompt).
  }, [active, ref, initialFocus, key])
}
