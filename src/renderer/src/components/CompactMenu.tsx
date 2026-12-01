/**
 * The Compact button with its second way of compacting, a card tucked under it that comes down
 * when the button is hovered or focused.
 *
 * Compact asks the model for a summary. Quick compact involves no model: the older part of the
 * conversation is sent in a shorter form from then on, worked out by rules in an instant, and the
 * model can look back into what was left out with its recall tools. Because nothing is generated,
 * what each strength would leave is known before anything is done, so the strength is chosen from
 * a list that shows it.
 */

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { invoke } from '../lib/api'
import { toast } from '../lib/store'
import ConfirmDialog from './ConfirmDialog'
import { errorMessage } from '@shared/format'

interface QuickOption {
  level: number
  name: string
  detail: string
  afterTokens: number
}

interface QuickPlan {
  ok: boolean
  message: string
  beforeTokens?: number
  floorTokens?: number
  targetTokens?: number
  windowTokens?: number
  messages?: number
  options?: QuickOption[]
  recommended?: number
  /**
   * Where the sizes come from: the loaded model's own count of each request ('counted'), that with
   * pictures at a flat figure ('pictures'), or a guess because it could not be asked ('estimated').
   */
  basis?: 'counted' | 'pictures' | 'estimated'
}

const n = (v: number | undefined): string => Math.round(v ?? 0).toLocaleString()

/** Why a plan's sizes are only about right, or null when they are the model's own count. */
const roughly = (basis: QuickPlan['basis']): string | null =>
  basis === 'estimated'
    ? 'estimated: the loaded model could not be asked to count'
    : basis === 'pictures'
      ? 'counted by the loaded model, with each picture taken as 1,200 tokens'
      : null

export default function CompactMenu({
  stateKey,
  disabled,
  children
}: {
  /** chat:<id> or agent:<id>. */
  stateKey: string | null
  disabled?: boolean
  /** The Compact button itself. */
  children: React.ReactNode
}): JSX.Element {
  const [plan, setPlan] = useState<QuickPlan | null>(null)
  const [level, setLevel] = useState(0)
  const [working, setWorking] = useState(false)
  /*
   * Whether the second card is down. Kept in state rather than left to :hover, so that while it is
   * tucked away it is also out of reach of the keyboard and of screen readers: a button nobody can
   * see should not take focus or be announced.
   */
  const [down, setDown] = useState(false)
  // Where nothing can be hovered, it is simply shown beside Compact.
  const [touch, setTouch] = useState(false)
  useEffect(() => {
    const q = window.matchMedia('(hover: none)')
    const read = (): void => setTouch(q.matches)
    read()
    q.addEventListener('change', read)
    return () => q.removeEventListener('change', read)
  }, [])
  const shown = down || touch
  /*
   * Closing waits a moment. The pointer on its way down to the card crosses a gap, and can get
   * there before the card has finished sliding; closing at once pulled the card away from it.
   */
  const closing = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Set by Escape: the card stays up until the pointer and focus have both left, not coming back
  // down the instant focus returns to the Compact button.
  const dismissed = useRef(false)
  const open = (): void => {
    if (closing.current) clearTimeout(closing.current)
    closing.current = null
    if (!dismissed.current) setDown(true)
  }
  const close = (): void => {
    dismissed.current = false
    if (closing.current) clearTimeout(closing.current)
    closing.current = setTimeout(() => setDown(false), 350)
  }
  useEffect(() => () => void (closing.current && clearTimeout(closing.current)), [])

  const preview = async (): Promise<void> => {
    if (!stateKey || working) return
    // Let go of the card, or it stays down after the click.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    setDown(false)
    setWorking(true)
    try {
      const p = await invoke<QuickPlan>('compact:preview', stateKey)
      if (p.ok && p.options?.length) {
        setLevel(p.recommended ?? p.options[0].level)
        setPlan(p)
      } else toast(p.message, 'info')
    } catch (err) {
      toast(`Quick compact failed: ${errorMessage(err)}`, 'error')
    } finally {
      setWorking(false)
    }
  }

  const apply = async (): Promise<void> => {
    setPlan(null)
    if (!stateKey) return
    try {
      const r = await invoke<{ ok: boolean; message: string; beforeTokens?: number; afterTokens?: number; exact?: boolean }>('compact:quick', stateKey, level)
      // What the meter now shows is the model's own count of the shortened conversation; 'about' only when it is not.
      toast(
        r.ok ? `Compacted: ${n(r.beforeTokens)} tokens down to ${r.exact ? '' : 'about '}${n(r.afterTokens)}.` : r.message,
        r.ok ? 'success' : 'info'
      )
    } catch (err) {
      toast(`Quick compact failed: ${errorMessage(err)}`, 'error')
    }
  }

  const share = (tokens: number): number => (plan?.windowTokens ? Math.round((tokens / plan.windowTokens) * 100) : 0)

  return (
    <span
      className={`compact-menu${shown ? ' down' : ''}`}
      onMouseEnter={open}
      onMouseLeave={close}
      // The confirm dialog is portaled out of this span but is still its React child, so its focus and keys
      // bubble here too. Only what happens inside the span's own DOM counts, or focusing the dialog would
      // drop the card, and Escape in the dialog would be swallowed before it could cancel.
      onFocus={(e) => {
        if (e.currentTarget.contains(e.target as Node)) open()
      }}
      onKeyDown={(e) => {
        // Escape puts the card away. If focus was on its button, which goes with it, focus returns
        // to Compact rather than being dropped.
        if (!e.currentTarget.contains(e.target as Node)) return
        if (e.key !== 'Escape' || !down) return
        e.stopPropagation()
        dismissed.current = true
        if (closing.current) clearTimeout(closing.current)
        closing.current = null
        setDown(false)
        const compact = e.currentTarget.querySelector<HTMLButtonElement>('button:not(.compact-drop button)')
        if (e.target instanceof HTMLElement && e.target.closest('.compact-drop')) compact?.focus()
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) close()
      }}
    >
      {children}
      {stateKey && (
        /*
         * Tucked away, the card is only a shape: its button exists once it is down, so nothing
         * unseen can take focus, be announced, or sit under the Compact button as a second control.
         */
        <span className="compact-drop" aria-hidden={!shown || undefined}>
          {shown && (
            <button
              disabled={disabled || working}
              onClick={() => void preview()}
              title="Shorten the older part of the conversation by rules, with no model involved: instant, and the model can still look back into what is left out"
              data-testid="quick-compact"
            >
              Quick compact
            </button>
          )}
        </span>
      )}
      {/* Outside the toolbar: a full-window overlay inside it can be confined to it by the toolbar's own styling. */}
      {createPortal(
      <ConfirmDialog
        open={!!plan}
        title="Quick compact"
        confirmLabel="Compact"
        describe={false}
        body={
          plan && (
            <>
              <p>
                Now {roughly(plan.basis) ? 'about ' : ''}<strong>{n(plan.beforeTokens)}</strong> tokens ({share(plan.beforeTokens ?? 0)}% of the context window).
                Choose how hard to shorten the older {n(plan.messages)} messages:
              </p>
              <p className="faint" data-testid="quick-basis">
                {roughly(plan.basis)
                  ? `Sizes are approximate (${roughly(plan.basis)}).`
                  : "Each size is the loaded model's own count of the request it would send, as the context meter reads it."}
              </p>
              <div className="quick-options" role="radiogroup" aria-label="How hard to compact">
                {plan.options?.map((o) => (
                  <label key={o.level} className={`quick-option${o.level === level ? ' chosen' : ''}`} data-testid={`quick-level-${o.level}`}>
                    <input type="radio" name="quick-level" checked={o.level === level} onChange={() => setLevel(o.level)} />
                    <span className="quick-option-text">
                      <span className="quick-option-name">
                        {o.name}
                        {o.level === plan.recommended && <span className="badge">suggested</span>}
                      </span>
                      <span className="faint">{o.detail}</span>
                    </span>
                    <span className="quick-option-size">
                      {roughly(plan.basis) ? '≈ ' : ''}
                      {n(o.afterTokens)}
                      <span className="faint"> · {share(o.afterTokens)}%</span>
                    </span>
                  </label>
                ))}
              </div>
              <p>
                Nothing is deleted. What you said, which files were changed and what failed are always kept, and the model can
                look back into everything else. The most recent messages stay word for word.
              </p>
              <p>The next message reads the shortened conversation once. A saved model state will no longer match it.</p>
            </>
          )
        }
        onConfirm={() => void apply()}
        onCancel={() => setPlan(null)}
      />,
      document.body
      )}
    </span>
  )
}
