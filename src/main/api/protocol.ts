/**
 * The decisions the local API server makes that need neither Electron nor a model, kept apart from
 * server.ts so a test can run them as they ship: who may call it from a browser, the order work
 * runs in, how a reply is reported as finished, and what an error looks like on the wire.
 */

// ---------------------------------------------------------------- the queue

interface QueuedRequest {
  priority: number
  run: () => Promise<unknown>
  resolve: (v: unknown) => void
  reject: (e: unknown) => void
}

/**
 * Priority queue: local (0) before remote (1). Within a priority, first come first served.
 * One in flight at a time, matching the one-model-at-a-time decision.
 *
 * An entry is the whole of one request's turn at the model: the swap to the model it named AND the
 * generation. They used to be separate entries, so another client's swap could run between them
 * and the first request was answered, and labelled, by the wrong model.
 */
export class PriorityQueue {
  private items: QueuedRequest[] = []
  private running = false

  enqueue<T>(priority: number, fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.items.push({ priority, run: fn as () => Promise<unknown>, resolve: resolve as (v: unknown) => void, reject })
      // Stable insert by priority so local work overtakes queued remote work.
      this.items.sort((a, b) => a.priority - b.priority)
      void this.drain()
    })
  }

  get depth(): number {
    return this.items.length + (this.running ? 1 : 0)
  }

  private async drain(): Promise<void> {
    if (this.running) return
    const next = this.items.shift()
    if (!next) return
    this.running = true
    try {
      next.resolve(await next.run())
    } catch (err) {
      next.reject(err)
    } finally {
      this.running = false
      void this.drain()
    }
  }
}

// ---------------------------------------------------------------- who may call it from a browser

export interface RequestHeaders {
  host?: string
  origin?: string
  'sec-fetch-site'?: string
  'access-control-request-headers'?: string
  'access-control-request-private-network'?: string
}

/** Whether a host name (no port) is this machine by name: localhost, 127.x.x.x, ::1 or 0.0.0.0. */
export function isLoopbackName(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  return h === 'localhost' || h === '::1' || h === '0.0.0.0' || /^127(\.\d{1,3}){3}$/.test(h) || h.endsWith('.localhost')
}

/** The host name out of a Host header ("localhost:8080", "[::1]:8080"). */
function hostnameOf(hostHeader: string): string {
  const h = hostHeader.trim()
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1)
  return h.replace(/:\d*$/, '')
}

export type CorsVerdict = { ok: true; headers: Record<string, string> } | { ok: false; message: string }

/**
 * Which browser pages may call the API, and what to tell the browser about it.
 *
 * With no API key the server answers anyone who can reach it, and it is reached from the user's own
 * browser, so any web page open in it could call it: read the models, start a generation, load a
 * model. Two things close that without touching a client that is not a browser:
 *
 * - An `Origin` that is not this machine is refused, and so is a request the browser marks
 *   `Sec-Fetch-Site: cross-site` that carries no Origin (a page on localhost calling 127.0.0.1 is
 *   cross-site to a browser but has a loopback Origin, so it is let through). Command-line tools, SDKs and editors send neither header.
 * - The `Host` must name this machine. Without that a page on a hostname the attacker controls can
 *   be re-pointed (DNS rebinding) at 127.0.0.1 and then counts as same-origin to the browser.
 *
 * With a key set the key is the gate, so browsers from anywhere are let through (a hosted chat UI
 * may be what the user wants), reflecting the origin and the headers they ask to send.
 */
export function corsVerdict(h: RequestHeaders, hasKey: boolean): CorsVerdict {
  if (!hasKey) {
    if (h.host && !isLoopbackName(hostnameOf(h.host))) {
      return { ok: false, message: 'This server answers only to localhost until an API key is set.' }
    }
    // With an Origin, the loopback check below decides: a page on localhost calling 127.0.0.1 is
    // "cross-site" to a browser but is this machine. Without one, cross-site means a subresource GET.
    if (h['sec-fetch-site'] === 'cross-site' && !h.origin) {
      return { ok: false, message: 'Requests from other sites are refused until an API key is set.' }
    }
    if (h.origin) {
      let host = ''
      try {
        host = new URL(h.origin).hostname
      } catch {
        /* "null" and anything else unparseable is not this machine */
      }
      if (!host || !isLoopbackName(host)) {
        return { ok: false, message: 'Requests from other sites are refused until an API key is set.' }
      }
    }
  }
  const headers: Record<string, string> = {}
  if (h.origin) {
    headers['Access-Control-Allow-Origin'] = h.origin
    headers.Vary = 'Origin'
  } else {
    headers['Access-Control-Allow-Origin'] = '*'
  }
  headers['Access-Control-Allow-Headers'] = h['access-control-request-headers'] || 'Content-Type, Authorization, x-api-key, anthropic-version'
  headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS'
  if (h['access-control-request-private-network'] === 'true') headers['Access-Control-Allow-Private-Network'] = 'true'
  return { ok: true, headers }
}

/**
 * Whether the API listens beyond this machine: only while remote access is really running over
 * its own domain, and only with a key (the server enforces that part). `remote.enabled` is a saved
 * flag that outlives the session it described, and a tunnel reaches the web UI, not this server.
 */
export function exposeApiToNetwork(remote: { enabled: boolean; mode: string | null | undefined }, remoteWebRunning: boolean): boolean {
  return remote.enabled && remote.mode === 'own-domain' && remoteWebRunning
}

// ---------------------------------------------------------------- how a reply ended

export type Dialect = 'openai' | 'anthropic'

/**
 * The finish reason a client expects: what the model ran into, in the client's own words.
 * Running out of tokens or context is `length` (OpenAI) / `max_tokens` (Anthropic); a reply that
 * ended in tool calls is `tool_calls` / `tool_use`; anything else is a normal stop.
 */
export function mapFinish(reason: string | null | undefined, hadToolCalls: boolean, dialect: Dialect): string {
  if (reason === 'length') return dialect === 'anthropic' ? 'max_tokens' : 'length'
  if (hadToolCalls || reason === 'tool_calls') return dialect === 'anthropic' ? 'tool_use' : 'tool_calls'
  return dialect === 'anthropic' ? 'end_turn' : 'stop'
}

// ---------------------------------------------------------------- what an error looks like

/** An error as the client's own SDK expects to parse it. */
export function errorBody(dialect: Dialect, message: string, type: string): unknown {
  return dialect === 'anthropic' ? { type: 'error', error: { type, message } } : { error: { message, type } }
}

/**
 * The error as the last thing in an event stream that has already begun, where the status line is
 * long gone. OpenAI clients get an `error` object and then the usual `[DONE]`; Anthropic's stream
 * carries a named `error` event and ends without a `message_stop`.
 */
export function streamErrorFrame(dialect: Dialect, message: string, type: string): string {
  if (dialect === 'anthropic') return `event: error\ndata: ${JSON.stringify(errorBody(dialect, message, type))}\n\n`
  return `data: ${JSON.stringify(errorBody(dialect, message, type))}\n\ndata: [DONE]\n\n`
}

/** Which wire format a path speaks. */
export function dialectOf(pathname: string): Dialect {
  return pathname.startsWith('/v1/messages') ? 'anthropic' : 'openai'
}
