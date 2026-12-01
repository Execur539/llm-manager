/**
 * Keyboard helpers shared by the views. Kept free of React and the DOM so they run under plain
 * Node in the check scripts.
 */

/** The parts of a keyboard event these helpers read; both DOM and React events satisfy it. */
export interface KeyLike {
  key: string
  shiftKey?: boolean
  /** React's synthetic events carry the DOM event here. */
  nativeEvent?: { isComposing?: boolean; keyCode?: number }
  isComposing?: boolean
  keyCode?: number
}

/**
 * Enter on its own, meant as "send".
 *
 * Shift+Enter is a newline. And while an input method (Japanese, Chinese, Korean) is composing,
 * Enter confirms the candidate and must not submit: browsers flag that with `isComposing`, and
 * report keyCode 229 for the keydown that ends a composition (Safari fires it after
 * `compositionend`, when `isComposing` is already false).
 */
export function isPlainEnter(e: KeyLike): boolean {
  if (e.key !== 'Enter' || e.shiftKey) return false
  const composing = e.isComposing || e.nativeEvent?.isComposing
  const code = e.keyCode ?? e.nativeEvent?.keyCode
  return !composing && code !== 229
}

/**
 * Enter or Space on an element that stands in for a button.
 *
 * Only when the key went to the element itself: a keypress inside a nested button or an input
 * bubbles up to the row, and must keep doing what it does there.
 */
export function isActivateKey(e: KeyLike & { target?: unknown; currentTarget?: unknown }): boolean {
  if (e.target !== e.currentTarget) return false
  return e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar'
}
