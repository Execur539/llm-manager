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
  /** Whether any strength brings the request under the target share of the window. */
  reachesTarget?: boolean
  /**
   * Where the sizes come from: the loaded model's own count of each request ('counted'), that with
   * pictures at a flat figure ('pictures'), or a guess because it could not be asked ('estimated').
   */
  basis?: 'counted' | 'pictures' | 'estimated'
  /** How many stretches of an earlier quick compact stand. */
  previous?: number
  /** Whether this plan replaces them, rather than adding to them. */
  fresh?: boolean
  /** What the conversation was when this was measured; sent back with the choice. */
  stamp?: string
}

interface QuickResult {
  ok: boolean
  message: string
  beforeTokens?: number
  afterTokens?: number
  exact?: boolean
  /** The conversation changed since the plan was made; `plan` is the one now. */
  stale?: boolean
  plan?: QuickPlan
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
  /** The conversation the plan is for: a plan is never confirmed against another one. */
  const [planKey, setPlanKey] = useState<string | null>(null)
  const [level, setLevel] = useState(0)
  /** Measuring, which needs the whole conversation read from disk first. */
  const [working, setWorking] = useState(false)
  /** What was confirmed is being done: the dialog stays, and says so. */
  const [applying, setApplying] = useState(false)
  /** Why the last attempt did not go through, shown where the choice is so that it is not lost. */
  const [problem, setProblem] = useState<string | null>(null)
  /** Whether the person asked to start over (as against the plan having to, for want of anything newer). */
  const [askedFresh, setAskedFresh] = useState(false)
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
  const root = useRef<HTMLSpanElement>(null)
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

  /** The Compact button itself: where focus goes back to when the dialog is done with, as the card's own button goes away. */
  const compactButton = (): HTMLButtonElement | null | undefined => root.current?.querySelector<HTMLButtonElement>('button:not(.compact-drop button)')
  const giveFocusBack = (): void => {
    // The card must not come down because focus returned to the button it hangs from.
    dismissed.current = true
    // After the dialog has gone, whose own cleanup would otherwise put focus somewhere else.
    requestAnimationFrame(() => compactButton()?.focus())
  }

  // A plan belongs to the conversation it measured: open on another, it is dropped.
  useEffect(() => {
    if (plan && planKey !== stateKey) setPlan(null)
  }, [stateKey, plan, planKey])

  const show = (p: QuickPlan, asked: boolean, keep?: number): void => {
    const offered = p.options?.some((o) => o.level === keep)
    setLevel(offered ? (keep as number) : (p.recommended ?? p.options?.[0]?.level ?? 0))
    setPlan(p)
    setPlanKey(stateKey)
    setAskedFresh(asked)
  }

  const preview = async (fresh = false): Promise<void> => {
    if (!stateKey || working) return
    setWorking(true)
    setProblem(null)
    try {
      const p = await invoke<QuickPlan>('compact:preview', stateKey, fresh)
      if (p.ok && p.options?.length) show(p, fresh, plan?.options ? level : undefined)
      // Nothing to offer, but an earlier quick compact is there to be taken off.
      else if (p.previous) show(p, fresh)
      else if (!fresh) toast(p.message, 'info')
      else setProblem(p.message)
      // Tucked away only now that the dialog is up, so the card shows it is working until then.
      if (!fresh) setDown(false)
    } catch (err) {
      toast(`Quick compact failed: ${errorMessage(err)}`, 'error')
    } finally {
      setWorking(false)
    }
  }

  const apply = async (): Promise<void> => {
    if (!stateKey || !plan || applying) return
    setApplying(true)
    setProblem(null)
    try {
      const r = await invoke<QuickResult>('compact:quick', stateKey, level, plan.stamp, plan.fresh === true)
      if (r.ok) {
        setPlan(null)
        giveFocusBack()
        // What the meter now shows is the model's own count of the shortened conversation; 'about' only when it is not.
        toast(`Compacted: ${n(r.beforeTokens)} tokens down to ${r.exact ? '' : 'about '}${n(r.afterTokens)}.`, 'success')
      } else if (r.stale && r.plan?.ok && r.plan.options?.length) {
        // The conversation changed under the dialog: shown again with its sizes now, for the person to choose again.
        show(r.plan, askedFresh, level)
        setProblem(r.message)
      } else setProblem(r.message)
    } catch (err) {
      setProblem(`Quick compact failed: ${errorMessage(err)}`)
    } finally {
      setApplying(false)
    }
  }

  const remove = async (): Promise<void> => {
    if (!stateKey || applying) return
    setApplying(true)
    setProblem(null)
    try {
      const r = await invoke<QuickResult>('compact:remove-quick', stateKey)
      if (r.ok) {
        setPlan(null)
        giveFocusBack()
        toast(r.afterTokens ? `Quick compact removed: the conversation is sent whole again, ${r.exact ? '' : 'about '}${n(r.afterTokens)} tokens.` : 'Quick compact removed: the conversation is sent whole again.', 'success')
      } else setProblem(r.message)
    } catch (err) {
      setProblem(`Quick compact failed: ${errorMessage(err)}`)
    } finally {
      setApplying(false)
    }
  }

  const cancel = (): void => {
    setPlan(null)
    setProblem(null)
    giveFocusBack()
  }

  const share = (tokens: number): number => (plan?.windowTokens ? Math.round((tokens / plan.windowTokens) * 100) : 0)
  const about = plan && roughly(plan.basis) ? 'about ' : ''
  const offered = !!plan?.ok && !!plan.options?.length

  return (
    <span
      ref={root}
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
        if (e.target instanceof HTMLElement && e.target.closest('.compact-drop')) compactButton()?.focus()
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
              {working ? 'Measuring…' : 'Quick compact'}
            </button>
          )}
        </span>
      )}
      {/* Outside the toolbar: a full-window overlay inside it can be confined to it by the toolbar's own styling. */}
      {createPortal(
      <ConfirmDialog
        open={!!plan && planKey === stateKey}
        title="Quick compact"
        // Not "Compact": that is the toolbar button that asks the model for a summary, a different and slower thing.
        confirmLabel={applying ? 'Shortening…' : 'Shorten'}
        confirmDisabled={!offered || working}
        busy={applying}
        describe={false}
        // The chosen strength, so the arrow keys work at once and Enter on it does not confirm.
        initialFocus="input[type='radio']:checked"
        body={
          plan && (
            <>
              {offered ? (
                <>
                  <p>
                    Now {about}<strong>{n(plan.beforeTokens)}</strong> tokens ({share(plan.beforeTokens ?? 0)}% of the context window), counting the
                    instructions and tools. Choose how hard to shorten the {n(plan.messages)} earlier messages
                    {plan.fresh ? ' (all of the older part, again)' : ''}:
                  </p>
                  <p className="faint" data-testid="quick-basis">
                    {roughly(plan.basis)
                      ? `Sizes are approximate (${roughly(plan.basis)}).`
                      : "Each size is the loaded model's own count of the request it would send, as the context meter reads it."}{' '}
                    The instructions, tools and most recent messages take about {n(plan.floorTokens)} tokens and stay.
                    {plan.reachesTarget === false && ` Nothing can bring it down to ${share(plan.targetTokens ?? 0)}% of the window: that part alone is larger.`}
                  </p>
                  <div className="quick-options" role="radiogroup" aria-label="How hard to compact">
                    {plan.options?.map((o) => (
                      <label key={o.level} className={`quick-option${o.level === level ? ' chosen' : ''}`} data-testid={`quick-level-${o.level}`}>
                        <input type="radio" name="quick-level" checked={o.level === level} disabled={applying} onChange={() => setLevel(o.level)} />
                        <span className="quick-option-text">
                          <span className="quick-option-name">
                            {o.name}
                            {o.level === plan.recommended && <span className="badge">suggested</span>}
                          </span>
                          <span className="faint">{o.detail}</span>
                        </span>
                        <span className="quick-option-size">
                          frees {about}{n((plan.beforeTokens ?? 0) - o.afterTokens)}
                          <span className="faint">
                            leaves {about}{n(o.afterTokens)} ({share(o.afterTokens)}% of the window)
                          </span>
                        </span>
                      </label>
                    ))}
                  </div>
                </>
              ) : (
                <p>{plan.message}</p>
              )}
              {!!plan.previous && (
                <p>
                  <label className="quick-redo">
                    <input
                      type="checkbox"
                      checked={plan.fresh === true}
                      disabled={applying || working || (plan.fresh === true && !askedFresh)}
                      onChange={(e) => void preview(e.target.checked)}
                      data-testid="quick-start-over"
                    />{' '}
                    Start over: shorten the whole older part again at the strength chosen, in place of the earlier quick compact
                    {plan.fresh === true && !askedFresh ? ' (nothing newer is left to shorten, so this is the only way to shorten more)' : ''}
                  </label>
                  <br />
                  <button onClick={() => void remove()} disabled={applying || working} data-testid="quick-remove">
                    Remove the quick compact
                  </button>{' '}
                  <span className="faint">The whole conversation is sent again, as it was before.</span>
                </p>
              )}
              {offered && (
                <>
                  <p>
                    Nothing is deleted. What you said, which files were changed and what failed are kept (a message of yours over 6,000
                    characters keeps its start and end at the hardest strength, and attachments and pictures are not sent again from
                    "Shorten tool results" up), and the model can look back into everything else. The most recent messages stay word for
                    word.
                  </p>
                  <p>The next message will take a little longer: the model reads the shortened conversation once.</p>
                </>
              )}
              {problem && (
                <p role="alert" className="quick-problem" data-testid="quick-problem">
                  {problem}
                </p>
              )}
            </>
          )
        }
        onConfirm={() => void apply()}
        onCancel={cancel}
      />,
      document.body
      )}
    </span>
  )
}
