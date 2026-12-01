import { useEffect, useId, useRef, useState } from 'react'
import { useModal } from '../lib/useModal'

/**
 * In-app confirmation, optionally requiring a typed phrase.
 *
 * Electron does not implement `window.prompt`, so a typed confirmation built on it throws
 * "prompt() is not supported" and the control it guards becomes unusable. Native `confirm` does
 * work, but it cannot ask for a phrase and looks nothing like the rest of the app.
 *
 * Escape and the backdrop both cancel. There is no Enter-to-confirm: these dialogs guard
 * destructive or safety-relevant actions, so confirming is always a deliberate click.
 */
export default function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  requirePhrase,
  danger = false,
  describe = true,
  busy = false,
  confirmDisabled = false,
  initialFocus,
  onConfirm,
  onCancel
}: {
  open: boolean
  title: string
  body: React.ReactNode
  confirmLabel?: string
  cancelLabel?: string
  /** When set, the confirm button stays disabled until this exact phrase is typed. */
  requirePhrase?: string
  danger?: boolean
  /**
   * Whether the body is the dialog's accessible description. Turn it off when the body holds controls
   * or other structure (a radio group, say): read out as one flattened string it is more noise than help.
   */
  describe?: boolean
  /**
   * Whether what the dialog confirmed is being done. Nothing can then be pressed, and neither
   * Escape nor the backdrop closes it: they would look like a cancel of work that carries on.
   */
  busy?: boolean
  /** Keeps the confirm button off for a reason of the caller's, as a typed phrase does. */
  confirmDisabled?: boolean
  /** A selector, within the dialog, for the control to focus first when it is not the confirm button. */
  initialFocus?: string
  onConfirm: () => void
  onCancel: () => void
}): JSX.Element | null {
  const [typed, setTyped] = useState('')
  const titleId = useId()
  const bodyId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)
  const modalRef = useRef<HTMLDivElement>(null)
  // Declared before the effect below so the element that had focus is noted before it moves.
  useModal(modalRef, open, { initialFocus })

  // Callers pass an inline arrow, so its identity changes on every parent render. Held in a ref,
  // the effect below does not re-run (and re-grab focus onto the confirm button) when the parent
  // re-renders while the dialog is open.
  const onCancelRef = useRef(onCancel)
  onCancelRef.current = onCancel
  const busyRef = useRef(busy)
  busyRef.current = busy

  useEffect(() => {
    if (!open) {
      setTyped('')
      return
    }
    // Focus the field that actually gates the action.
    const first = initialFocus ? modalRef.current?.querySelector<HTMLElement>(initialFocus) : null
    const target = requirePhrase ? inputRef.current : (first ?? confirmRef.current)
    target?.focus()

    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        if (!busyRef.current) onCancelRef.current()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, requirePhrase, initialFocus])

  if (!open) return null

  const satisfied = !confirmDisabled && (!requirePhrase || typed === requirePhrase)

  return (
    <div className="overlay" onClick={busy ? undefined : onCancel} data-testid="confirm-overlay">
      <div
        ref={modalRef}
        className="modal confirm-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={describe ? bodyId : undefined}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id={titleId}>{title}</h2>
        <div className="confirm-body" id={bodyId}>{body}</div>

        {requirePhrase && (
          <label className="confirm-phrase">
            <span className="faint">
              Type <code className="mono">{requirePhrase}</code> to continue
            </span>
            <input
              ref={inputRef}
              type="text"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              data-testid="confirm-phrase-input"
            />
          </label>
        )}

        <div className="actions">
          <button onClick={onCancel} disabled={busy} data-testid="confirm-cancel">
            {cancelLabel}
          </button>
          <button
            ref={confirmRef}
            className={danger ? 'danger' : 'primary'}
            disabled={!satisfied || busy}
            onClick={onConfirm}
            data-testid="confirm-accept"
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
