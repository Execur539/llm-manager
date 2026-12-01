import type { CSSProperties } from 'react'

/**
 * A progress bar that assistive tech can read: role="progressbar" with its value and a name.
 *
 * The bare `.meter` divs it replaces were a width style and nothing else, so a screen reader met a
 * silent block where a download or a memory figure should be. `percent` is 0 to 100. `null` means
 * the amount is not known: no value is reported, and the bar is either empty (`unknownFill` off,
 * for a reading the driver cannot give) or full (`unknownFill` on, for a transfer of unknown size).
 */
export default function Meter({
  percent,
  label,
  unknownFill = false,
  className,
  title,
  style
}: {
  percent: number | null
  /** What is being measured, e.g. "Download of Qwen3". */
  label: string
  unknownFill?: boolean
  className?: string
  title?: string
  style?: CSSProperties
}): JSX.Element {
  const known = percent !== null && Number.isFinite(percent)
  const clamped = known ? Math.min(100, Math.max(0, percent)) : 0
  return (
    <div
      className={`meter${className ? ` ${className}` : ''}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={known ? Math.round(clamped) : undefined}
      title={title}
      style={style}
    >
      {known ? <span style={{ width: `${clamped}%` }} /> : unknownFill ? <span style={{ width: '100%' }} /> : null}
    </div>
  )
}
