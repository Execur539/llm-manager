/**
 * MCP client.
 *
 * This is what makes the tool set open-ended rather than a fixed list: any Model Context
 * Protocol server the user connects contributes its tools to the agent's catalog, discovered
 * at connect time. Supports stdio and streamable-HTTP transports.
 *
 * Implemented directly against the JSON-RPC wire protocol rather than pulling in an SDK, so
 * there is one less dependency inside a bundle that is already large.
 *
 * MCP v2.1 makes tool sandboxing a spec requirement. We honour the servers' own declarations
 * and surface exactly what each one exposes, but a server still runs as a local process with
 * the user's rights — so connecting one is treated as a deliberate act, not a default.
 */

import { spawn, ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ToolDefinition, ToolTier } from '@shared/types'
import type { Tool, ToolContext } from './tools/base'
import { app } from 'electron'
import { all, run } from '../storage/db'
import { killTree } from './tools/exec'
import { errorMessage } from '../../shared/format'
import { stopOrTimeout } from '../stop-or-timeout'

const PROTOCOL_VERSION = '2025-06-18'
/** Most pages of tools/list followed, so a server that never stops paging cannot hold a connect forever. */
const MAX_TOOL_PAGES = 50

export interface McpServerConfig {
  id: string
  name: string
  transport: 'stdio' | 'http'
  command?: string
  args?: string[]
  url?: string
  env?: Record<string, string>
  enabled: boolean
}

interface McpToolSpec {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id?: number | string
  /** Present on a message the server started itself (a ping, a notification), which is never an answer. */
  method?: string
  result?: unknown
  error?: { code: number; message: string }
}

/**
 * The server's environment: this process's, with the configured variables laid over it.
 *
 * Windows variable names are not case-sensitive, so a configured `PATH` has to replace the real
 * `Path` rather than sit beside it, where which one the child sees is anyone's guess.
 */
export function mergeEnv(base: NodeJS.ProcessEnv, over: Record<string, string> = {}, platform: string = process.platform): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base }
  for (const [key, value] of Object.entries(over)) {
    if (platform === 'win32') {
      for (const existing of Object.keys(out)) if (existing.toLowerCase() === key.toLowerCase()) delete out[existing]
    }
    out[key] = value
  }
  return out
}

/**
 * How to start a stdio server on this platform.
 *
 * The Settings example is `npx -y @modelcontextprotocol/server-filesystem`, and on Windows `npx` is
 * `npx.cmd`: spawn without a shell cannot run a batch file, so it failed with ENOENT. The command
 * is looked up on PATH the way a shell would (PATHEXT), and a .cmd or .bat is run through
 * `cmd.exe /d /s /c` with its arguments quoted. Anything else is started directly.
 *
 * An argument that cmd.exe cannot be given safely (a double quote, a percent sign, a line break)
 * is refused, not guessed at.
 */
export function stdioLauncher(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  exists: (file: string) => boolean = (f) => {
    try {
      return fs.statSync(f).isFile()
    } catch {
      return false
    }
  }
): { file: string; args: string[]; verbatim: boolean } {
  if (platform !== 'win32') return { file: command, args, verbatim: false }

  const pick = (key: string): string => {
    const found = Object.keys(env).find((k) => k.toLowerCase() === key.toLowerCase())
    return found ? (env[found] ?? '') : ''
  }
  const exts = (pick('PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  const hasDir = /[\\/]/.test(command)
  const dirs = hasDir ? [''] : pick('PATH').split(';').filter(Boolean)
  const withExt = path.extname(command) ? [''] : exts

  let resolved: string | null = null
  search: for (const dir of dirs) {
    for (const ext of withExt) {
      const candidate = dir ? path.join(dir, command + ext) : command + ext
      if (exists(candidate)) {
        resolved = candidate
        break search
      }
    }
  }
  if (!resolved) return { file: command, args, verbatim: false }
  if (!/\.(cmd|bat)$/i.test(resolved)) return { file: resolved, args, verbatim: false }

  for (const a of args) {
    if (/["%\r\n]/.test(a)) {
      throw new Error(`The argument ${JSON.stringify(a)} cannot be passed to ${path.basename(resolved)} safely (it contains a quote, a percent sign or a line break).`)
    }
  }
  const quote = (s: string): string => (s === '' || /[\s&|<>^()!,;=]/.test(s) ? `"${s}"` : s)
  const line = [`"${resolved}"`, ...args.map(quote)].join(' ')
  return { file: pick('ComSpec') || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true }
}

/** One live connection to an MCP server. */
export class McpConnection {
  private child: ChildProcess | null = null
  /** Set when the process could not be started, so a request made afterwards fails at once too. */
  private spawnError: Error | null = null
  private protocolVersion: string | null = null
  private nextId = 1
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private buffer = ''
  /** Tail of the server's stderr, kept for diagnostics and drained so the pipe cannot fill. */
  private stderr = ''
  private sessionId: string | null = null
  tools: McpToolSpec[] = []
  connected = false
  lastError: string | null = null

  constructor(public config: McpServerConfig) {}

  async connect(timeoutMs = 30000): Promise<void> {
    try {
      if (this.config.transport === 'stdio') await this.connectStdio()
      else await this.connectHttp()

      await this.handshake(timeoutMs)

      // A server may hand its tools over a page at a time; the first page alone left the rest out.
      const tools: McpToolSpec[] = []
      let cursor: string | undefined
      for (let page = 0; page < MAX_TOOL_PAGES; page++) {
        const listed = (await this.request('tools/list', cursor ? { cursor } : {}, timeoutMs)) as {
          tools?: McpToolSpec[]
          nextCursor?: string
        }
        tools.push(...(listed.tools ?? []))
        cursor = typeof listed.nextCursor === 'string' && listed.nextCursor ? listed.nextCursor : undefined
        if (!cursor) break
      }
      this.tools = tools
      this.connected = true
      this.lastError = null
    } catch (err) {
      this.connected = false
      const message = errorMessage(err)
      // A server that fails to start usually says why on stderr and nowhere else.
      const tail = this.stderr.trim().slice(-500)
      this.lastError = tail ? `${message}\n${tail}` : message
      // The caller drops a connection that failed, so nothing else would ever stop the process it
      // started; one was left running for every failed attempt.
      this.close()
      throw err
    }
  }

  /** initialize and notifications/initialized: what opens a session, on first connect and again after an expiry. */
  private async handshake(timeoutMs: number): Promise<void> {
    const init = (await this.request(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        // Read rather than written down: the literal here said 0.1.0 and would have kept saying
        // it, telling every MCP server the wrong thing about who it was talking to.
        clientInfo: { name: 'LLM Manager', version: app.getVersion() }
      },
      timeoutMs
    )) as { protocolVersion?: string } | undefined
    this.protocolVersion = typeof init?.protocolVersion === 'string' ? init.protocolVersion : PROTOCOL_VERSION
    await this.notify('notifications/initialized', {})
  }

  private async connectStdio(): Promise<void> {
    if (!this.config.command) throw new Error('stdio server needs a command')
    const env = mergeEnv(process.env, this.config.env)
    const launch = stdioLauncher(this.config.command, this.config.args ?? [], env)
    const child = spawn(launch.file, launch.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: launch.verbatim,
      env
    })
    this.child = child

    // Decoded with state kept between chunks: a multi-byte character split across two reads would
    // otherwise corrupt the line it was in, and a line that fails to parse is dropped as noise.
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (d: string) => this.onStdout(d))
    // A write to a server that has died is reported on the stream; unhandled, it would be thrown.
    child.stdin?.on('error', () => undefined)
    /*
     * stderr is piped, so it has to be read.
     *
     * An unread pipe fills — 64 KB on Windows — and then the writer blocks on its next write.
     * MCP servers log to stderr as a matter of course, so a talkative one would eventually stop
     * dead mid-conversation with no error anywhere: every subsequent request simply timed out.
     * The tail is kept because it is the only diagnostic a server that fails to start leaves.
     */
    child.stderr?.on('data', (d: string) => {
      this.stderr = `${this.stderr}${d}`.slice(-8192)
    })
    child.on('exit', () => {
      this.connected = false
      for (const [, p] of this.pending) p.reject(new Error('MCP server exited'))
      this.pending.clear()
    })
    child.on('error', (err) => {
      // Failing the requests now, rather than leaving them to time out half a minute later with
      // "initialize timed out" in place of what actually went wrong.
      this.spawnError = new Error(`Could not start "${this.config.command}": ${err.message}`)
      this.lastError = this.spawnError.message
      for (const [, p] of this.pending) p.reject(this.spawnError)
      this.pending.clear()
    })
  }

  private async connectHttp(): Promise<void> {
    if (!this.config.url) throw new Error('http server needs a url')
    // Streamable HTTP is request/response per call; nothing to hold open here.
  }

  /** stdio framing is newline-delimited JSON. */
  private onStdout(chunk: string): void {
    this.buffer += chunk
    const lines = this.buffer.split('\n')
    this.buffer = lines.pop() ?? ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        this.handleMessage(JSON.parse(trimmed) as JsonRpcResponse)
      } catch {
        /* server noise on stdout; ignore */
      }
    }
  }

  private handleMessage(msg: JsonRpcResponse): void {
    // A message the server started (a ping, a log line, a request for something this client does not
    // offer) is never the answer to ours, even when its id happens to equal one of our pending ids.
    if (msg.method !== undefined) {
      if (msg.id !== undefined) {
        const body = msg.method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'Method not found' } }
        this.child?.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...body })}\n`)
      }
      return
    }
    if (msg.id === undefined) return // a notification from the server
    const entry = this.pending.get(Number(msg.id))
    if (!entry) return
    this.pending.delete(Number(msg.id))
    if (msg.error) entry.reject(new Error(`${msg.error.code}: ${msg.error.message}`))
    else entry.resolve(msg.result)
  }

  /**
   * Tell the server to stop working on a request nobody is waiting for any more
   * (notifications/cancelled). Best effort: the server may already have answered.
   */
  private cancelRequest(id: number, reason: string): void {
    const message = { jsonrpc: '2.0' as const, method: 'notifications/cancelled', params: { requestId: id, reason } }
    if (this.config.transport === 'http') {
      void this.post(message, 5000)
        .then((res) => res.body?.cancel())
        .catch(() => undefined)
    } else {
      this.child?.stdin?.write(`${JSON.stringify(message)}\n`)
    }
  }

  /**
   * A new session after the server forgot ours. An HTTP server answers 404 to a request that names a
   * session it no longer has, and every call after that failed until the app was restarted. Nothing was
   * running on the server for that call, so asking again once the session is open is safe.
   */
  private async reopenSession(timeoutMs: number): Promise<boolean> {
    this.sessionId = null
    this.protocolVersion = null
    try {
      await this.handshake(timeoutMs)
      return true
    } catch {
      this.connected = false
      return false
    }
  }

  private async request(method: string, params: unknown, timeoutMs = 30000, signal?: AbortSignal): Promise<unknown> {
    const id = this.nextId++
    const payload = { jsonrpc: '2.0' as const, id, method, params }
    const cancellable = method !== 'initialize'

    if (this.config.transport === 'http') {
      if (signal?.aborted) throw new Error(`MCP request ${method} was stopped`)
      let res: Response
      try {
        res = await this.post(payload, timeoutMs, signal)
        if (res.status === 404 && this.sessionId && method !== 'initialize') {
          await res.body?.cancel().catch(() => undefined)
          if (!(await this.reopenSession(timeoutMs))) throw new Error('The MCP session expired and could not be reopened.')
          res = await this.post(payload, timeoutMs, signal)
        }
      } catch (err) {
        if (signal?.aborted) {
          if (cancellable) this.cancelRequest(id, 'Stopped by the user')
          throw new Error(`MCP request ${method} was stopped`)
        }
        throw err
      }
      if (!res.ok) throw new Error(`MCP HTTP ${res.status}`)
      const parsed = pickResponse(await res.text(), res.headers.get('content-type') ?? '', id)
      if (!parsed) throw new Error(`MCP server sent no response to ${method}`)
      if (parsed.error) throw new Error(parsed.error.message)
      return parsed.result
    }

    if (this.spawnError) throw this.spawnError
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error(`MCP request ${method} was stopped`))
        return
      }
      const settle = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = (): void => {
        if (!this.pending.delete(id)) return
        settle()
        if (cancellable) this.cancelRequest(id, 'Stopped by the user')
        reject(new Error(`MCP request ${method} was stopped`))
      }
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        settle()
        if (cancellable) this.cancelRequest(id, 'Timed out')
        reject(new Error(`MCP request ${method} timed out`))
      }, timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })

      this.pending.set(id, {
        resolve: (v) => {
          settle()
          resolve(v)
        },
        reject: (e) => {
          settle()
          reject(e)
        }
      })
      this.child?.stdin?.write(`${JSON.stringify(payload)}\n`)
    })
  }

  /** One POST to a streamable-HTTP server, carrying the session and protocol version once known. */
  private async post(payload: object, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream'
    }
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId
    // Required on every request after initialize, so the server knows which revision was agreed.
    if (this.protocolVersion) headers['MCP-Protocol-Version'] = this.protocolVersion
    const res = await fetch(this.config.url as string, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      // Not AbortSignal.any over AbortSignal.timeout, which holds the timer weakly: a collection could
      // drop it and leave the call unbounded. The body (an event stream) is read after this returns and
      // stays under the same bound, which clears itself when it fires or the call is stopped.
      signal: stopOrTimeout(signal, timeoutMs)
    })
    const sid = res.headers.get('Mcp-Session-Id')
    if (sid) this.sessionId = sid
    return res
  }

  private async notify(method: string, params: unknown): Promise<void> {
    if (this.config.transport === 'http') {
      // The server waits for this before it treats the session as open; it answers 202 with no body.
      const res = await this.post({ jsonrpc: '2.0', method, params }, 10000)
      await res.body?.cancel().catch(() => undefined)
      if (!res.ok) throw new Error(`MCP HTTP ${res.status}`)
      return
    }
    this.child?.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  /**
   * Call one of the server's tools. Stop ends the wait at once and tells the server to stop too, and
   * the wait is the user's command timeout rather than a fixed two minutes (which is its default).
   */
  async callTool(name: string, args: Record<string, unknown>, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string> {
    const timeoutMs = opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs >= 1000 ? Math.min(opts.timeoutMs, 2_147_483_647) : 120000
    const result = (await this.request('tools/call', { name, arguments: args }, timeoutMs, opts.signal)) as {
      content?: { type: string; text?: string }[]
      isError?: boolean
    }
    const text = (result.content ?? [])
      .map((c) => (c.type === 'text' ? c.text ?? '' : `[${c.type}]`))
      .join('\n')
    if (result.isError) throw new Error(text || 'MCP tool reported an error')
    return text || '(no output)'
  }

  close(): void {
    try {
      // The tree: a launcher such as npx.cmd is only the parent of the server.
      if (this.child) killTree(this.child)
    } catch {
      /* best effort */
    }
    this.child = null
    this.connected = false
    // Ends the session a streamable-HTTP server is holding for us; a server may refuse, which is fine.
    if (this.config.transport === 'http' && this.sessionId && this.config.url) {
      const headers: Record<string, string> = { 'Mcp-Session-Id': this.sessionId }
      if (this.protocolVersion) headers['MCP-Protocol-Version'] = this.protocolVersion
      fetch(this.config.url, { method: 'DELETE', headers, signal: AbortSignal.timeout(3000) }).catch(() => undefined)
      this.sessionId = null
    }
  }
}

/**
 * The reply to request `id` out of a response body, which is one JSON message or a stream of
 * server-sent events. A stream may carry progress notifications and logging before the result, and
 * the old reading joined every `data:` line into one string, which no longer parsed as JSON.
 */
export function pickResponse(text: string, contentType: string, id: number): JsonRpcResponse | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const streamed = /text\/event-stream/i.test(contentType) || /^(data|event|id|retry):/.test(trimmed)
  const messages: unknown[] = []
  if (streamed) {
    for (const block of trimmed.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''))
        .join('\n')
      if (!data.trim()) continue
      try {
        messages.push(JSON.parse(data))
      } catch {
        /* a keep-alive or a partial event */
      }
    }
  } else {
    messages.push(JSON.parse(trimmed))
  }
  const flat = messages.flatMap((m) => (Array.isArray(m) ? m : [m])) as JsonRpcResponse[]
  return flat.find((m) => m && Number(m.id) === id && ('result' in m || 'error' in m)) ?? null
}

interface McpConnectResult {
  id: string
  name: string
  ok: boolean
  tools: number
  error?: string
}

class McpManager {
  private connections = new Map<string, McpConnection>()
  /** The attempt in flight for each server id, so a second caller shares it. */
  private connecting = new Map<string, Promise<McpConnectResult>>()
  /**
   * Connections whose process is already running but whose handshake has not finished. They are
   * not in `connections` until it does, so closeAll() would never see them, and a slow `npx -y`
   * start would outlive the app.
   */
  private starting = new Set<McpConnection>()
  /** Bumped by closeAll, so an attempt that was still starting then does not register afterwards. */
  private epoch = 0

  /** Namespaced so an MCP tool can never shadow a built-in one. */
  private qualify(serverId: string, toolName: string): string {
    return `mcp__${serverId}__${toolName}`
  }

  private parse(name: string): { serverId: string; tool: string } | null {
    const m = name.match(/^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/)
    return m ? { serverId: m[1], tool: m[2] } : null
  }

  listConfigs(): McpServerConfig[] {
    return all<{
      id: string
      name: string
      transport: string
      command: string | null
      args: string | null
      url: string | null
      env: string | null
      enabled: number
    }>('SELECT * FROM mcp_servers ORDER BY name').map((r) => ({
      id: r.id,
      name: r.name,
      transport: r.transport as 'stdio' | 'http',
      command: r.command ?? undefined,
      args: r.args ? (JSON.parse(r.args) as string[]) : undefined,
      url: r.url ?? undefined,
      env: r.env ? (JSON.parse(r.env) as Record<string, string>) : undefined,
      enabled: !!r.enabled
    }))
  }

  addServer(config: Omit<McpServerConfig, 'id'>): McpServerConfig {
    const id = crypto.randomBytes(4).toString('hex')
    run(
      'INSERT INTO mcp_servers (id, name, transport, command, args, url, env, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      config.name,
      config.transport,
      config.command ?? null,
      config.args ? JSON.stringify(config.args) : null,
      config.url ?? null,
      config.env ? JSON.stringify(config.env) : null,
      config.enabled ? 1 : 0,
      Date.now()
    )
    return { ...config, id }
  }

  removeServer(id: string): void {
    this.connections.get(id)?.close()
    this.connections.delete(id)
    run('DELETE FROM mcp_servers WHERE id = ?', id)
  }

  setEnabled(id: string, enabled: boolean): void {
    run('UPDATE mcp_servers SET enabled = ? WHERE id = ?', enabled ? 1 : 0, id)
    if (!enabled) {
      this.connections.get(id)?.close()
      this.connections.delete(id)
    }
  }

  /** Connect every enabled server; failures are reported, not thrown. */
  async connectAll(): Promise<McpConnectResult[]> {
    const results: McpConnectResult[] = []
    for (const config of this.listConfigs()) {
      if (!config.enabled) continue
      results.push(await this.connectOne(config))
    }
    return results
  }

  /**
   * One server, one attempt at a time. Two overlapping connectAll calls (startup and the Connect
   * button) each started their own process for the same server and the second overwrote the first,
   * which was never closed. A caller that arrives while an attempt is running waits for that attempt.
   */
  private connectOne(config: McpServerConfig): Promise<McpConnectResult> {
    const existing = this.connections.get(config.id)
    if (existing?.connected) return Promise.resolve({ id: config.id, name: config.name, ok: true, tools: existing.tools.length })
    const running = this.connecting.get(config.id)
    if (running) return running

    const epoch = this.epoch
    const attempt = (async (): Promise<McpConnectResult> => {
      const conn = new McpConnection(config)
      this.starting.add(conn)
      try {
        await conn.connect()
      } catch (err) {
        return { id: config.id, name: config.name, ok: false, tools: 0, error: errorMessage(err) }
      } finally {
        this.starting.delete(conn)
      }
      // The server may have been removed or switched off while it was starting; it must not come
      // back to life afterwards and keep offering tools.
      const row = this.listConfigs().find((c) => c.id === config.id)
      if (!row || !row.enabled || epoch !== this.epoch) {
        conn.close()
        return { id: config.id, name: config.name, ok: false, tools: 0, error: row && row.enabled ? 'Closed while it was connecting.' : row ? 'Switched off while it was connecting.' : 'Removed while it was connecting.' }
      }
      // Whatever was under this id (a connection that has since died) is let go, not just replaced.
      this.connections.get(config.id)?.close()
      this.connections.set(config.id, conn)
      return { id: config.id, name: config.name, ok: true, tools: conn.tools.length }
    })().finally(() => this.connecting.delete(config.id))
    this.connecting.set(config.id, attempt)
    return attempt
  }

  status(): { id: string; name: string; connected: boolean; tools: string[]; error: string | null }[] {
    return this.listConfigs().map((c) => {
      const conn = this.connections.get(c.id)
      return {
        id: c.id,
        name: c.name,
        connected: conn?.connected ?? false,
        tools: conn?.tools.map((t) => t.name) ?? [],
        error: conn?.lastError ?? null
      }
    })
  }

  /**
   * MCP tools joining the agent's catalog.
   * Tier comes from the server's own annotations where present; anything not explicitly
   * marked read-only is treated as write, so an unannotated server errs toward prompting.
   */
  toolDefinitions(): ToolDefinition[] {
    const defs: ToolDefinition[] = []
    for (const [id, conn] of this.connections) {
      if (!conn.connected) continue
      for (const t of conn.tools) {
        const tier: ToolTier = t.annotations?.readOnlyHint ? 'read' : 'write'
        defs.push({
          name: this.qualify(id, t.name),
          description: `[${conn.config.name}] ${t.description ?? t.name}`,
          tier,
          parameters: t.inputSchema ?? { type: 'object', properties: {} }
        })
      }
    }
    return defs
  }

  /** Resolve a qualified name back to a runnable tool. */
  asTool(name: string): Tool | undefined {
    const parsed = this.parse(name)
    if (!parsed) return undefined
    const conn = this.connections.get(parsed.serverId)
    if (!conn?.connected) return undefined
    const spec = conn.tools.find((t) => t.name === parsed.tool)
    if (!spec) return undefined

    return {
      name,
      description: spec.description ?? spec.name,
      tier: spec.annotations?.readOnlyHint ? 'read' : 'write',
      parameters: spec.inputSchema ?? { type: 'object', properties: {} },
      run: async (args: Record<string, unknown>, ctx: ToolContext) =>
        conn.callTool(parsed.tool, args, { signal: ctx.signal, timeoutMs: ctx.timeoutMs })
    }
  }

  closeAll(): void {
    this.epoch++
    for (const [, conn] of this.connections) conn.close()
    this.connections.clear()
    for (const conn of this.starting) conn.close()
    this.starting.clear()
  }
}

export const mcpManager = new McpManager()
