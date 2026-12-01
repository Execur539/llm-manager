/**
 * Client-side bridge.
 *
 * In the desktop shell this forwards to the preload's IPC bridge. In a remote browser there is
 * no preload, so it POSTs to /bridge and polls /events instead. The React app above this line
 * cannot tell the difference, which is what keeps the two UIs from drifting.
 */

export type EventChannel = string

interface DesktopApi {
  invoke: <T>(channel: string, ...args: unknown[]) => Promise<T>
  send: (channel: string, ...args: unknown[]) => void
  on: (channel: EventChannel, cb: (payload: never) => void) => () => void
  isDesktop: boolean
  /** The window's base is Mica: the sidebar is translucent and the page leaves the body unpainted. */
  mica?: boolean
  /**
   * Real on-disk path of a dropped File, from the preload.
   *
   * Absent in a remote browser, and empty for anything the browser synthesised — the caller
   * falls back to sending the bytes.
   */
  pathForFile?: (file: File) => string
}

declare global {
  interface Window {
    api?: DesktopApi
  }
}

const listeners = new Map<string, Set<(payload: unknown) => void>>()

/** Callers waiting to hear that the event stream dropped and came back. See `onResync`. */
const resyncListeners = new Set<() => void>()

/**
 * The reason a handler failed, without the wrapper Electron puts around it.
 *
 * `ipcRenderer.invoke` rejects with "Error invoking remote method 'chat:send': Error: <reason>".
 * Only the reason is for people; the channel name and the class name are plumbing.
 */
export function cleanIpcError(raw: string): string {
  return raw.replace(/^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/, '')
}

/** A caught value as text for the user, with the IPC wrapper removed. */
export function errorMessage(err: unknown): string {
  return cleanIpcError(err instanceof Error ? err.message : String(err))
}

/**
 * What the remote server answered, as the result or the error it carried.
 *
 * A body that is not the JSON envelope (a proxy's 502 page, a tunnel's error HTML) used to throw
 * "Unexpected token '<'" from `res.json()`; the status says what happened, so that is reported.
 */
export function readBridgeReply<T>(
  status: number,
  contentType: string | null,
  body: string
): { result?: T; error?: string } {
  if (!(contentType ?? '').includes('application/json')) {
    return { error: `The server replied with an unexpected response (HTTP ${status}). Check that remote access is still running.` }
  }
  try {
    return JSON.parse(body) as { result?: T; error?: string }
  } catch {
    return { error: `The server sent a reply that could not be read (HTTP ${status}).` }
  }
}

/** Remote transport: bridge calls over HTTP, events over Server-Sent Events. */
class RemoteTransport {
  private source: EventSource | null = null
  /** The stream errored since it last opened, so what it carried in between may be missing. */
  private dropped = false

  async invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
    const res = await fetch('/bridge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel, args })
    })
    if (res.status === 401) {
      window.location.reload() // session expired; the server will show the login page
      throw new Error('Session expired')
    }
    const json = readBridgeReply<T>(res.status, res.headers.get('content-type'), await res.text())
    if (json.error) throw new Error(cleanIpcError(json.error))
    return json.result as T
  }

  connect(): void {
    if (this.source) return
    try {
      this.source = new EventSource('/events')
      this.source.onmessage = (ev) => {
        try {
          const { channel, payload } = JSON.parse(ev.data) as { channel: string; payload: unknown }
          listeners.get(channel)?.forEach((cb) => cb(payload))
        } catch {
          /* malformed frame */
        }
      }
      this.source.onerror = () => {
        // EventSource reconnects on its own. Events sent while it was down are gone for good,
        // though, so remember that and tell the app once it is back.
        this.dropped = true
      }
      this.source.onopen = () => {
        if (!this.dropped) return
        this.dropped = false
        resyncListeners.forEach((cb) => cb())
      }
    } catch {
      this.source = null
    }
  }
}

const remote = new RemoteTransport()

export const isDesktop = typeof window !== 'undefined' && !!window.api?.isDesktop

export async function invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T> {
  if (window.api) {
    try {
      return await window.api.invoke<T>(channel, ...args)
    } catch (err) {
      // Same shape as the remote path: the reason, not Electron's wrapper around it.
      throw new Error(errorMessage(err))
    }
  }
  return remote.invoke<T>(channel, ...args)
}

/**
 * Called when the remote event stream reconnects after a drop, so whatever was emitted while it
 * was down (message and done events, mostly) can be read again from the source of truth.
 * Never fires in the desktop shell, whose IPC does not drop.
 */
export function onResync(cb: () => void): () => void {
  if (window.api) return () => undefined
  remote.connect()
  resyncListeners.add(cb)
  return () => resyncListeners.delete(cb)
}

export function send(channel: string, ...args: unknown[]): void {
  if (window.api) {
    window.api.send(channel, ...args)
    return
  }
  // Fire and forget by contract: there is no caller left to hand a failure to.
  void remote.invoke(channel, ...args).catch(() => undefined)
}

export function on<T = unknown>(channel: EventChannel, cb: (payload: T) => void): () => void {
  if (window.api) return window.api.on(channel, cb as (p: never) => void)

  remote.connect()
  const set = listeners.get(channel) ?? new Set()
  set.add(cb as (p: unknown) => void)
  listeners.set(channel, set)
  return () => set.delete(cb as (p: unknown) => void)
}

// ---------------------------------------------------------------- formatting helpers

/** A model file's name without the parts nobody says: the extension and a shard suffix. */
export function displayModelName(file: string): string {
  return file.replace(/\.gguf$/i, '').replace(/-0*\d+-of-0*\d+$/i, '')
}

export function fmtBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—'
  if (n < 0) return 'unknown'

  // Every step down to bytes. Without a kilobyte step, anything under a megabyte printed as a
  // raw byte count — "438009 B" where "428 KB" was meant.
  const units: [number, string, number][] = [
    [1024 ** 4, 'TB', 2],
    [1024 ** 3, 'GB', 2],
    [1024 ** 2, 'MB', 0],
    [1024, 'KB', 0]
  ]
  for (const [size, label, digits] of units) {
    if (n >= size) {
      const value = n / size
      // Keep large numbers from carrying meaningless precision: 12.34 GB, but 1.23 GB.
      return `${value.toFixed(value >= 10 ? Math.max(0, digits - 1) : digits)} ${label}`
    }
  }
  return `${Math.round(n)} B`
}

/** One decimal, with a trailing ".0" dropped: 1.5, 32. */
function trimDecimal(v: number, digits = 1): string {
  return v.toFixed(digits).replace(/\.0+$/, '')
}

/**
 * A token count in the 1024-based steps context sizes are chosen in (32768 is "32K", never "33K").
 * Fractions are shown while the figure is small enough for them to matter.
 */
export function fmtTokens(n: number): string {
  if (n >= 1024 ** 2) return `${trimDecimal(n / 1024 ** 2, n >= 10 * 1024 ** 2 ? 0 : 1)}M`
  if (n >= 1024) return `${trimDecimal(n / 1024, n >= 100 * 1024 ? 0 : 1)}K`
  return String(n)
}

/** A context length as people say it: 4K, 256K, 1M. Whole kilobytes, same units as fmtTokens. */
export function fmtContext(n: number): string {
  if (n >= 1024 ** 2) return `${trimDecimal(n / 1024 ** 2)}M`
  if (n >= 1024) return `${Math.round(n / 1024)}K`
  return String(n)
}

export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  const s = ms / 1000
  // Under a minute to the nearest tenth; 59.96 s rounds to "60.0s", so it moves to the minutes
  // form rather than printing a minute's worth of seconds.
  if (s < 59.95) return `${s.toFixed(1)}s`
  // Whole seconds first, then split: rounding the remainder alone made 119.6 s read "1m 60s".
  const total = Math.round(s)
  return `${Math.floor(total / 60)}m ${total % 60}s`
}

export function fmtRelative(ts: number): string {
  const diff = Date.now() - ts
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d ago`
  return new Date(ts).toLocaleDateString()
}

/**
 * Where the bytes of an attached file live, for this shell.
 *
 * Two transports for the same resolver in the main process. The desktop renderer runs from
 * `file://`, which cannot reach a localhost port without weakening the page's CSP, so it uses a
 * registered scheme; a remote browser is already same-origin with the web server and uses a
 * plain route. Neither carries a path — the id is looked up against the database at the other
 * end, so a client cannot ask for a file that was never attached.
 */
/** The `index`th picture a tool result showed the model, served the same two ways as an attachment. */
export function toolImageUrl(messageId: string, index: number): string {
  return isDesktop
    ? `llmm-media://sent/${encodeURIComponent(messageId)}?i=${index}`
    : `/media?sent=${encodeURIComponent(messageId)}&i=${index}`
}

export function mediaUrl(id: string, variant: 'source' | 'optimised' = 'source'): string {
  const optimised = variant === 'optimised'
  // The two forms differ in more than their prefix: one already carries a query string, so the
  // separator is not the same character.
  return isDesktop
    ? `llmm-media://attachment/${encodeURIComponent(id)}${optimised ? '?v=optimised' : ''}`
    : `/media?id=${encodeURIComponent(id)}${optimised ? '&v=optimised' : ''}`
}
