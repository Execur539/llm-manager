/**
 * The OpenAI-compatible API server, plus an Anthropic Messages endpoint.
 *
 * Two things make this more than a proxy to llama-server:
 *   - JIT model loading: a request naming a model that is not resident loads it first, so
 *     external tools "just work" without the user switching models by hand.
 *   - Local-user priority: a request from another machine never overtakes one from this one.
 *     Every call into the runtime from here goes through `requestQueue`, which admits one at a
 *     time and lets loopback callers jump the line. (The app's own chat and agent turns do not
 *     pass through this queue — they talk to llama-server directly and take their turn in its
 *     own scheduler.)
 *
 * Anthropic support exists because llama.cpp now speaks that API too, which means a
 * Claude-compatible client can point at LLM Manager as its backend.
 *
 * What the Messages endpoint does NOT do, so a client is not left to find out: it carries text only.
 * `tools` / `tool_use` / `tool_result` blocks and images in a request are not mapped to the model
 * (a tool_result is flattened to its text, an image is dropped), there is no
 * `/v1/messages/count_tokens`, and `input_tokens` is reported in the final `message_delta` and in
 * a non-streaming reply, not in `message_start`, because the prompt has not been read by then.
 * Errors on that endpoint use Anthropic's `{type:'error', error:{type, message}}` envelope.
 */

import http from 'node:http'
import crypto from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { llama, type ChatMessage, type StreamedToolCall } from '../runtime/llama'
import { reasoningRequestFields } from '../models/reasoning'
import { run } from '../storage/db'
import { logger } from '../log'
import { readBodyLimited, closeServer } from './http-util'
import { PriorityQueue, corsVerdict, dialectOf, errorBody, mapFinish, streamErrorFrame, type Dialect } from './protocol'

export interface ApiServerOptions {
  port: number
  apiKey: string | null
  jitLoad: boolean
  /** binds beyond loopback only when the remote feature is on */
  exposeToNetwork: boolean
  /** resolve a model name to something loadable, and load it */
  loadModel: (name: string) => Promise<void>
  /**
   * Why a model swap cannot happen right now, or null when it can. The request queue orders API
   * requests among themselves only; a reply the desktop or the remote web UI is writing is not in
   * it, and a swap would tear the model down under that reply.
   */
  swapBlocked?: () => string | null
  listModels: () => { id: string; filename: string; bytes: number }[]
  /**
   * Embeds texts with the dedicated embedding model (the one retrieval uses). The chat model's
   * server is not started with --embeddings, so a real model answers /v1/embeddings with a 501;
   * when this is given the endpoint uses it instead. It rejects when that model is unavailable.
   */
  embed?: (texts: string[]) => Promise<number[][]>
}

export type ClientKind = 'local' | 'remote'

export const requestQueue = new PriorityQueue()

function logRequest(
  endpoint: string,
  modelId: string | null,
  tokensIn: number,
  tokensOut: number,
  ms: number,
  client: ClientKind,
  ip: string,
  status: number
): void {
  try {
    run(
      'INSERT INTO requests (ts, endpoint, model_id, tokens_in, tokens_out, ms, client, ip, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      Date.now(),
      endpoint,
      modelId,
      tokensIn,
      tokensOut,
      ms,
      client,
      ip,
      status
    )
  } catch {
    /* logging must never break a request */
  }
}

/**
 * An OpenAI-shaped usage block.
 *
 * All three fields are required by the spec and by every client that tracks cost. Emitting only
 * completion_tokens made the OpenAI SDK and LangChain report undefined totals.
 */
function usageBlock(t: { promptTokens?: number; completionTokens?: number } | null): {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
} {
  const prompt = Math.max(0, Math.round(t?.promptTokens ?? 0))
  const completion = Math.max(0, Math.round(t?.completionTokens ?? 0))
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}

/**
 * A request that should be answered with a 4xx rather than a 500.
 *
 * Malformed JSON and missing fields are the client's mistake; returning 500 tells them the
 * server broke and makes SDKs retry a request that can never succeed.
 */
class BadRequest extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly type = 'invalid_request_error'
  ) {
    super(message)
  }
}

/** Parse a JSON body, turning any syntax error into a 400. */
async function parseJson<T>(req: http.IncomingMessage): Promise<T> {
  const raw = await readBody(req)
  if (!raw.trim()) throw new BadRequest('Request body is empty')
  try {
    return JSON.parse(raw) as T
  } catch (err) {
    throw new BadRequest(`Request body is not valid JSON: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** The same counts in Anthropic's naming. */
function anthropicUsage(t: { promptTokens?: number; completionTokens?: number } | null): {
  input_tokens: number
  output_tokens: number
} {
  const u = usageBlock(t)
  return { input_tokens: u.prompt_tokens, output_tokens: u.completion_tokens }
}

/**
 * The CORS headers for a request are put on the response by `handle` before anything is written
 * (res.setHeader), and writeHead keeps them, so every reply below carries them without each one
 * having to remember.
 */
function json(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text)
  })
  res.end(text)
}

/** What a model run produced, with the reason it stopped. `completeFull` does not report the reason. */
async function collectReply(
  opts: Parameters<typeof llama.streamEvents>[0]
): Promise<{ text: string; reasoning: string; toolCalls: StreamedToolCall[]; finishReason: string | null }> {
  let text = ''
  let reasoning = ''
  let finishReason: string | null = null
  const toolCalls: StreamedToolCall[] = []
  for await (const ev of llama.streamEvents(opts)) {
    if (ev.type === 'text') text += ev.text
    else if (ev.type === 'reasoning') reasoning += ev.text
    else if (ev.type === 'tool_call') toolCalls.push(ev.call)
    else if (ev.type === 'finish') finishReason = ev.reason
  }
  return { text, reasoning, toolCalls, finishReason }
}

/** A request body, or a 413 when it is larger than 64 MB. See readBodyLimited. */
function readBody(req: http.IncomingMessage): Promise<string> {
  return readBodyLimited(req, 64 * 1024 * 1024, () => new BadRequest('Request body too large', 413))
}

/**
 * An abort signal that fires when the client hangs up.
 *
 * Without one, closing a streaming client left the model generating to the end of its reply into
 * a dead socket — holding the single inference slot, and everything queued behind it, for a
 * response nobody was going to read.
 *
 * Watches the *response*, not the request. `req` emits 'close' when the request body has been
 * read, which on an ordinary POST happens before the answer is even started — so listening there
 * either aborts every request instantly or, if the listener goes on after the body is consumed,
 * attaches to an already-closed stream and never fires at all. `res` closing with
 * `writableFinished` false is the one event that means "the client is gone".
 */
function abortOnDisconnect(res: http.ServerResponse): AbortSignal {
  const controller = new AbortController()
  res.on('close', () => {
    if (!res.writableFinished) controller.abort()
  })
  return controller.signal
}

/** Anthropic content blocks -> flat text, so both API shapes share one path. */
function flattenAnthropicContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((b) => {
      const block = b as { type?: string; text?: string; content?: unknown }
      if (block.type === 'text') return block.text ?? ''
      if (block.type === 'tool_result') return typeof block.content === 'string' ? block.content : JSON.stringify(block.content)
      return ''
    })
    .join('\n')
}

export class ApiServer {
  private server: http.Server | null = null
  private opts: ApiServerOptions | null = null
  /** True when network exposure was asked for but refused for want of an API key. */
  private networkBlocked = false
  /** What the last start asked for, before the missing-key check turned it down. */
  private exposeAsked = false

  /** Whether the running server was started to be reachable from the network (refused or not). */
  get exposeRequested(): boolean {
    return this.exposeAsked
  }

  /** Why the server is loopback-only despite remote access being on, if it is. */
  get exposureRefused(): boolean {
    return this.networkBlocked
  }

  get port(): number | null {
    const addr = this.server?.address()
    return addr && typeof addr === 'object' ? (addr as AddressInfo).port : null
  }

  get running(): boolean {
    return !!this.server?.listening
  }

  async start(opts: ApiServerOptions): Promise<number> {
    await this.stop()
    this.opts = opts
    this.exposeAsked = opts.exposeToNetwork

    const server = http.createServer((req, res) => {
      void this.handle(req, res).catch((err) => {
        /*
         * Nothing to report to a client that has already gone.
         *
         * A disconnect now aborts the generation, which surfaces here as an error — and writing
         * a 500 into a socket that is closed (or a stream whose headers went out long ago) is
         * either a no-op or a second, more confusing failure.
         */
        if (res.writableEnded || res.destroyed || res.headersSent) {
          res.end()
          return
        }
        const status = err instanceof BadRequest ? err.status : 500
        const type = err instanceof BadRequest ? err.type : 'api_error'
        // Failures that never reached the queue (a malformed body, an oversized one) are still requests somebody made.
        logRequest(req.url?.split('?')[0] ?? '', null, 0, 0, 0, this.clientKind(req), req.socket.remoteAddress ?? 'unknown', status)
        json(res, status, errorBody(dialectOf(req.url?.split('?')[0] ?? ''), err instanceof Error ? err.message : String(err), type))
      })
    })

    /*
     * Reaching beyond loopback requires a key.
     *
     * `exposeToNetwork` follows the remote-access setting, and the API key is a separate switch
     * the user has to find and turn on, so enabling remote access published an unauthenticated
     * OpenAI-compatible endpoint — one that will load models on demand — to the whole local
     * network. `authorised()` returns true when no key is configured, which is a reasonable
     * default for a loopback-only server and an open door on 0.0.0.0. Binding locally is the
     * conservative reading of "expose", and the reason is reported rather than silently applied.
     */
    const exposed = opts.exposeToNetwork && !!opts.apiKey
    if (opts.exposeToNetwork && !opts.apiKey) {
      logger.warn(
        'api',
        'network exposure was requested without an API key; binding to 127.0.0.1 instead. Generate a key in Settings to reach the API from other machines.'
      )
    }
    this.networkBlocked = opts.exposeToNetwork && !opts.apiKey

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(opts.port, exposed ? '0.0.0.0' : '127.0.0.1', () => resolve())
    })

    this.server = server
    return this.port ?? opts.port
  }

  async stop(): Promise<void> {
    const server = this.server
    if (!server) return
    this.server = null
    // Idle sockets go at once; a generation still streaming gets a moment, then is cut, which
    // aborts it through abortOnDisconnect rather than leaving stop() waiting on it.
    await closeServer(server)
  }

  private authorised(req: http.IncomingMessage): boolean {
    const key = this.opts?.apiKey
    if (!key) return true
    const header = req.headers.authorization ?? ''
    const xApiKey = (req.headers['x-api-key'] as string) ?? ''
    // The scheme name is case-insensitive (RFC 7235), so `bearer <key>` is as good as `Bearer <key>`.
    const bearer = /^Bearer\s+(.+)$/i.exec(header)?.[1].trim() ?? ''
    const provided = bearer || xApiKey
    if (!provided) return false
    // Constant-time compare so the key cannot be probed by timing.
    const a = Buffer.from(provided)
    const b = Buffer.from(key)
    return a.length === b.length && crypto.timingSafeEqual(a, b)
  }

  private clientKind(req: http.IncomingMessage): ClientKind {
    const ip = req.socket.remoteAddress ?? ''
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' ? 'local' : 'remote'
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
    const ip = req.socket.remoteAddress ?? 'unknown'
    const client = this.clientKind(req)

    // Which browser pages may call this at all; see corsVerdict. A client that is not a browser sends none of these headers.
    const verdict = corsVerdict(
      {
        host: req.headers.host,
        origin: req.headers.origin,
        'sec-fetch-site': req.headers['sec-fetch-site'] as string | undefined,
        'access-control-request-headers': req.headers['access-control-request-headers'] as string | undefined,
        'access-control-request-private-network': req.headers['access-control-request-private-network'] as string | undefined
      },
      !!this.opts?.apiKey
    )
    if (!verdict.ok) {
      logRequest(url.pathname, null, 0, 0, 0, client, ip, 403)
      json(res, 403, errorBody(dialectOf(url.pathname), verdict.message, 'permission_error'))
      return
    }
    for (const [name, value] of Object.entries(verdict.headers)) res.setHeader(name, value)

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    if (url.pathname === '/health') {
      // Answered before the key check so a monitor can tell the server is up, but what is loaded
      // and how busy it is goes only to this machine and to callers who hold the key.
      if (client === 'local' || this.authorised(req)) {
        json(res, 200, { status: 'ok', loaded: llama.loaded?.model.filename ?? null, queue: requestQueue.depth })
      } else {
        json(res, 200, { status: 'ok' })
      }
      return
    }

    if (!this.authorised(req)) {
      logRequest(url.pathname, null, 0, 0, 0, client, ip, 401)
      json(res, 401, errorBody(dialectOf(url.pathname), 'Invalid or missing API key', 'authentication_error'))
      return
    }

    if (url.pathname === '/v1/models' && req.method === 'GET') {
      const models = this.opts?.listModels() ?? []
      json(res, 200, {
        object: 'list',
        data: models.map((m) => ({
          id: m.filename,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'llm-manager',
          bytes: m.bytes
        }))
      })
      return
    }

    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      await this.chatCompletions(req, res, client, ip)
      return
    }

    if (url.pathname === '/v1/messages' && req.method === 'POST') {
      await this.anthropicMessages(req, res, client, ip)
      return
    }

    if (url.pathname === '/v1/embeddings' && req.method === 'POST') {
      const started = Date.now()
      const body = await parseJson<{ input: string | string[]; model?: string }>(req)
      if (body.input === undefined || body.input === null) {
        throw new BadRequest("'input' is required")
      }
      const texts = (Array.isArray(body.input) ? body.input : [body.input]).map(String)
      if (texts.length === 0) throw new BadRequest("'input' must not be empty")
      const embed = this.opts?.embed
      let vectors: number[][]
      try {
        vectors = await requestQueue.enqueue(client === 'local' ? 0 : 1, () => (embed ? embed(texts) : llama.embed(texts)))
      } catch (err) {
        if (!embed) throw err
        const reason = err instanceof Error ? err.message : String(err)
        const status = (err as { status?: unknown } | null)?.status
        // No status: the embedding model is missing or would not start, so the service is unavailable
        // (a 503, which clients rightly retry).
        if (typeof status !== 'number') throw new BadRequest(`The embedding model is not available: ${reason}`, 503, 'overloaded_error')
        // The model answered. A 4xx, or the 500 llama-server gives an input it cannot fit, is the
        // caller's input; retrying it would fail the same way. Anything else is a failed upstream.
        if ((status >= 400 && status < 500) || /too large|too long|exceeds|batch size/i.test(reason)) {
          throw new BadRequest(`The embedding model rejected the input: ${reason}`)
        }
        throw new BadRequest(`The embedding model failed: ${reason}`, 502, 'api_error')
      }
      const promptTokens = Math.ceil(texts.join('').length / 4)
      logRequest(url.pathname, null, promptTokens, 0, Date.now() - started, client, ip, 200)
      json(res, 200, {
        object: 'list',
        data: vectors.map((embedding, index) => ({ object: 'embedding', index, embedding })),
        model: typeof body.model === 'string' ? body.model : 'embedding',
        usage: { prompt_tokens: promptTokens, total_tokens: promptTokens }
      })
      return
    }

    json(res, 404, errorBody(dialectOf(url.pathname), `Unknown endpoint ${url.pathname}`, 'not_found_error'))
  }

  /** Load the requested model if it is not the resident one. */
  private async ensureModel(requested: string | undefined): Promise<void> {
    if (!requested || !this.opts?.jitLoad) return
    const current = llama.loaded?.model.filename
    if (current === requested) return
    const known = this.opts.listModels().find((m) => m.filename === requested || m.id === requested)
    if (!known) return // unknown name: fall through to whatever is loaded
    const blocked = this.opts.swapBlocked?.()
    if (blocked) throw new BadRequest(blocked, 503, 'overloaded_error')
    await this.opts.loadModel(known.id)
  }

  private async chatCompletions(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    client: ClientKind,
    ip: string
  ): Promise<void> {
    const started = Date.now()
    const body = await parseJson<{
      model?: string
      messages: ChatMessage[]
      stream?: boolean
      temperature?: number
      top_p?: number
      max_tokens?: number
      tools?: { function: { name: string; description: string; parameters: Record<string, unknown> } }[]
      stop?: string[]
      reasoning_effort?: string
      chat_template_kwargs?: Record<string, unknown>
      /** Token budget for thinking; 0 ends it immediately. Both spellings are accepted. */
      reasoning_budget?: number
      thinking_budget?: number
      reasoning_budget_tokens?: number
      thinking_budget_tokens?: number
    }>(req)

    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      throw new BadRequest("'messages' must be a non-empty array")
    }

    const priority = client === 'local' ? 0 : 1
    const signal = abortOnDisconnect(res)

    const tools = body.tools?.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      tier: 'read' as const,
      parameters: t.function.parameters
    }))

    const opts = {
      messages: body.messages,
      temperature: body.temperature,
      topP: body.top_p,
      maxTokens: body.max_tokens,
      stop: body.stop,
      tools,
      // A client that hangs up stops the generation. Without this the model kept writing into a
      // closed socket, holding the one inference slot against everything queued behind it.
      signal,
      /*
       * Reasoning controls are forwarded rather than interpreted.
       *
       * A client that knows the loaded model — the whole point of an OpenAI-compatible endpoint
       * is that existing tooling can talk to it — should be able to ask for an effort level and
       * have it honoured. Dropping these silently would make the endpoint quietly less capable
       * than the app's own UI.
       */
      reasoningEffort: body.reasoning_effort,
      chatTemplateKwargs: body.chat_template_kwargs,
      // Forwarded for the same reason, and the only way an OpenAI-style client can stop a model
      // thinking when its template enumerates levels without offering a "none".
      reasoningBudget: body.reasoning_budget_tokens ?? body.thinking_budget_tokens ?? body.reasoning_budget ?? body.thinking_budget
    }

    /*
     * The model swap and the generation are ONE queue entry.
     *
     * Loading tears llama-server down and starts a new one, so it has to take its turn like any
     * other work. As an entry of its own it did, but another client's swap could then be queued
     * between this request's swap and its generation, and this request was answered (and labelled)
     * by the wrong model. `waitForTurn` runs the swap and then hands control to `generate` with
     * nothing able to run in between.
     */
    const waitForTurn = async (): Promise<string | null> => {
      if (signal.aborted) return null
      await this.ensureModel(body.model)
      // A client that gave up while it waited should not cost anybody a model swap, nor a generation.
      if (signal.aborted) return null
      if (!llama.loaded) throw new BadRequest('No model is loaded and JIT loading did not resolve one.', 503, 'overloaded_error')
      return llama.loaded.model.filename
    }

    if (!body.stream) {
      const turn = await requestQueue.enqueue(priority, async () => {
        const model = await waitForTurn()
        if (model === null) return null
        const reply = await collectReply(opts)
        return { model, reply, timings: llama.timings }
      })
      if (!turn) return
      const { model, reply: result, timings: t } = turn
      logRequest('/v1/chat/completions', model, t?.promptTokens ?? 0, t?.completionTokens ?? 0, Date.now() - started, client, ip, 200)
      json(res, 200, {
        id: `chatcmpl-${crypto.randomBytes(8).toString('hex')}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: result.text,
              /*
               * Present only when the model actually thought.
               *
               * Emitted for the same reason as the streaming branch, so that `stream:false`
               * clients are not told less than streaming ones — the two paths reporting
               * different things about the same turn is its own bug. Omitted entirely rather
               * than sent empty, so a non-reasoning model's response keeps the exact shape it
               * had before.
               */
              ...(result.reasoning ? { reasoning_content: result.reasoning } : {}),
              ...(result.toolCalls.length
                ? {
                    tool_calls: result.toolCalls.map((c) => ({
                      id: c.id,
                      type: 'function',
                      function: { name: c.name, arguments: JSON.stringify(c.args) }
                    }))
                  }
                : {})
            },
            finish_reason: mapFinish(result.finishReason, result.toolCalls.length > 0, 'openai')
          }
        ],
        usage: usageBlock(t)
      })
      return
    }

    const id = `chatcmpl-${crypto.randomBytes(8).toString('hex')}`
    await requestQueue.enqueue(priority, async () => {
      let model: string | null = null
      let status = 200
      try {
        model = await waitForTurn()
        if (model === null) return
        // Headers go out only now, so a swap that failed or found nothing to run can still be a
        // proper 4xx/5xx with a JSON body rather than a 200 that then breaks.
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        })
        let callIndex = 0
        let sawToolCall = false
        let finishReason: string | null = null
        for await (const ev of llama.streamEvents(opts)) {
          if (ev.type === 'text') {
            res.write(
              `data: ${JSON.stringify({
                id,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model,
                choices: [{ index: 0, delta: { content: ev.text }, finish_reason: null }]
              })}\n\n`
            )
          } else if (ev.type === 'reasoning') {
            /*
             * Thinking, in the field DeepSeek-style servers put it in.
             *
             * llama.cpp runs with `--reasoning-format deepseek`, which separates the chain of
             * thought from the answer and returns it as `reasoning_content`. The desktop UI reads
             * that and renders a thinking block; this loop handled text and tool calls and silently
             * dropped everything else, so an HTTP client had no way to see the model was reasoning
             * at all — and no way to tell a long think from a hung request.
             *
             * It stays in its own delta field rather than being merged into `content`. A client
             * that does not know the field ignores it and receives exactly the answer it did
             * before; one that does can render the thinking apart from the reply, which is the
             * whole point of the server having separated them.
             */
            res.write(
              `data: ${JSON.stringify({
                id,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model,
                choices: [{ index: 0, delta: { reasoning_content: ev.text }, finish_reason: null }]
              })}\n\n`
            )
          } else if (ev.type === 'tool_call') {
            sawToolCall = true
            res.write(
              `data: ${JSON.stringify({
                id,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model,
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: callIndex++,
                          id: ev.call.id,
                          type: 'function',
                          function: { name: ev.call.name, arguments: JSON.stringify(ev.call.args) }
                        }
                      ]
                    },
                    finish_reason: null
                  }
                ]
              })}\n\n`
            )
          } else if (ev.type === 'finish') {
            finishReason = ev.reason
          }
        }
        res.write(
          `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: mapFinish(finishReason, sawToolCall, 'openai') }] })}\n\n`
        )
        res.write('data: [DONE]\n\n')
        res.end()
      } catch (err) {
        status = this.failStream(res, err, 'openai', signal)
      }
      logRequest('/v1/chat/completions', model, 0, llama.timings?.completionTokens ?? 0, Date.now() - started, client, ip, status)
    })
  }

  /**
   * Ends a request that failed inside the queue, and says what status it should be logged with.
   *
   * Before any byte went out it is an ordinary JSON error. After the event stream began, the status
   * line is gone, so the failure is written into the stream where the client's SDK looks for one
   * and the stream is closed properly; ending it silently showed the client a 200 and a reply that
   * simply stopped. A client that hung up needs nothing written to it.
   */
  private failStream(res: http.ServerResponse, err: unknown, dialect: Dialect, signal: AbortSignal): number {
    const status = err instanceof BadRequest ? err.status : 500
    const type = err instanceof BadRequest ? err.type : 'api_error'
    const message = err instanceof Error ? err.message : String(err)
    if (signal.aborted || res.destroyed || res.writableEnded) {
      if (!res.writableEnded) res.end()
      return 499
    }
    if (res.headersSent) {
      try {
        res.write(streamErrorFrame(dialect, message, type))
      } catch {
        /* the socket went between the check and the write */
      }
      res.end()
    } else {
      json(res, status, errorBody(dialect, message, type))
    }
    logger.warn('api', 'a request failed', { status, message })
    return status
  }

  /** Anthropic Messages API, so Claude-compatible clients can use a local model. */
  private async anthropicMessages(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    client: ClientKind,
    ip: string
  ): Promise<void> {
    const started = Date.now()
    const body = await parseJson<{
      model?: string
      system?: string | { type: string; text: string }[]
      messages: { role: 'user' | 'assistant'; content: unknown }[]
      stream?: boolean
      max_tokens?: number
      temperature?: number
      /** Anthropic's shape for the same control; `type: 'disabled'` turns thinking off. */
      thinking?: { type?: string; budget_tokens?: number }
    }>(req)

    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      throw new BadRequest("'messages' must be a non-empty array")
    }

    const priority = client === 'local' ? 0 : 1
    const signal = abortOnDisconnect(res)

    const messages: ChatMessage[] = []
    if (body.system) {
      messages.push({
        role: 'system',
        content: typeof body.system === 'string' ? body.system : body.system.map((s) => s.text).join('\n')
      })
    }
    for (const m of body.messages) {
      messages.push({ role: m.role, content: flattenAnthropicContent(m.content) })
    }

    /*
     * Built once the requested model is the loaded one, because turning thinking off depends on
     * what the loaded model's template supports (see below), and with a swap pending the model
     * that is loaded now is not the one that will answer.
     */
    const buildOpts = (loadedReasoning: Parameters<typeof reasoningRequestFields>[0]) => ({
      messages,
      temperature: body.temperature,
      maxTokens: body.max_tokens,
      // As above: a disconnected client should not leave the model generating.
      signal,
      /*
       * Anthropic expresses thinking as a token budget, and llama.cpp has one too, so the two
       * now line up exactly rather than being approximated through a named level.
       *
       * `disabled` goes through the same path the UI's Off uses, which matters: sending
       * reasoning_effort 'none' to a template that validates against its own list of levels does
       * not disable anything, it raises and fails the request. That is what this used to do.
       */
      ...(body.thinking?.type === 'disabled'
        ? reasoningRequestFields(loadedReasoning, 'off')
        : body.thinking?.type === 'enabled' && typeof body.thinking.budget_tokens === 'number'
          ? { reasoningBudget: Math.max(0, body.thinking.budget_tokens) }
          : {})
    })
    const id = `msg_${crypto.randomBytes(10).toString('hex')}`

    // One queue entry for the swap and the generation, as in chatCompletions.
    const waitForTurn = async (): Promise<{ model: string; opts: ReturnType<typeof buildOpts> } | null> => {
      if (signal.aborted) return null
      await this.ensureModel(body.model)
      if (signal.aborted) return null
      if (!llama.loaded) throw new BadRequest('No model is loaded.', 503, 'overloaded_error')
      return { model: llama.loaded.model.filename, opts: buildOpts(llama.loaded.model.caps.reasoning) }
    }

    if (!body.stream) {
      /*
       * A collected reply, because `complete` returns text alone.
       *
       * This endpoint accepts a thinking budget and then threw away everything the model
       * produced under it — a client could ask for reasoning, pay for the tokens, and receive
       * no trace of them. A thinking block precedes the text, which is the order Anthropic's
       * own responses use, and is omitted when the model did not think.
       */
      const turn = await requestQueue.enqueue(priority, async () => {
        const ready = await waitForTurn()
        if (!ready) return null
        const reply = await collectReply(ready.opts)
        return { model: ready.model, reply, timings: llama.timings }
      })
      if (!turn) return
      const { model, reply: result, timings: t } = turn
      logRequest('/v1/messages', model, t?.promptTokens ?? 0, t?.completionTokens ?? 0, Date.now() - started, client, ip, 200)
      json(res, 200, {
        id,
        type: 'message',
        role: 'assistant',
        model,
        content: [
          ...(result.reasoning ? [{ type: 'thinking', thinking: result.reasoning }] : []),
          { type: 'text', text: result.text }
        ],
        stop_reason: mapFinish(result.finishReason, false, 'anthropic'),
        usage: anthropicUsage(t)
      })
      return
    }

    const sse = (event: string, data: unknown): void => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }

    await requestQueue.enqueue(priority, async () => {
      let model: string | null = null
      let status = 200
      try {
        const ready = await waitForTurn()
        if (!ready) return
        model = ready.model
        // Headers go out only now, so a failed swap can still be a proper JSON error (see chatCompletions).
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        })
        // input_tokens is not known until the prompt has been read; the message_delta below carries it.
        sse('message_start', {
          type: 'message_start',
          message: { id, type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: 0, output_tokens: 0 } }
        })
        /*
         * Blocks are opened as content arrives, rather than a text block up front.
         *
         * Anthropic carries thinking as its own content block ahead of the answer, each with its
         * own index — so which blocks exist cannot be decided before seeing what the model
         * produces. Opening a text block at index 0 unconditionally, as this did, left nowhere
         * for thinking to go, and `if (ev.type !== 'text') continue` then discarded it.
         *
         * Reasoning that somehow arrived after the answer had begun is dropped rather than
         * reopening a closed block or interleaving two open ones, either of which would produce a
         * stream no client could reassemble. llama.cpp does not do this, but the loop should not
         * depend on that to stay well-formed.
         */
        let nextIndex = 0
        let thinkingIndex = -1
        let textIndex = -1
        let finishReason: string | null = null

        for await (const ev of llama.streamEvents(ready.opts)) {
          if (ev.type === 'reasoning') {
            if (textIndex !== -1) continue
            if (thinkingIndex === -1) {
              thinkingIndex = nextIndex++
              sse('content_block_start', {
                type: 'content_block_start',
                index: thinkingIndex,
                content_block: { type: 'thinking', thinking: '' }
              })
            }
            sse('content_block_delta', {
              type: 'content_block_delta',
              index: thinkingIndex,
              delta: { type: 'thinking_delta', thinking: ev.text }
            })
          } else if (ev.type === 'text') {
            if (thinkingIndex !== -1 && textIndex === -1) {
              sse('content_block_stop', { type: 'content_block_stop', index: thinkingIndex })
            }
            if (textIndex === -1) {
              textIndex = nextIndex++
              sse('content_block_start', {
                type: 'content_block_start',
                index: textIndex,
                content_block: { type: 'text', text: '' }
              })
            }
            sse('content_block_delta', {
              type: 'content_block_delta',
              index: textIndex,
              delta: { type: 'text_delta', text: ev.text }
            })
          } else if (ev.type === 'finish') {
            finishReason = ev.reason
          }
        }

        /*
         * A turn that produced nothing still gets an empty text block.
         *
         * An immediate abort or a refusal can end a stream before any event arrives, and a message
         * with no content blocks at all is a shape clients are not obliged to handle. This is what
         * the previous version emitted in that case, so nothing downstream sees a change.
         */
        if (textIndex === -1 && thinkingIndex === -1) {
          sse('content_block_start', {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' }
          })
          textIndex = 0
        }
        // Whichever block is still open — thinking only if the model never got as far as answering.
        sse('content_block_stop', { type: 'content_block_stop', index: textIndex !== -1 ? textIndex : thinkingIndex })
        sse('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: mapFinish(finishReason, false, 'anthropic') },
          usage: anthropicUsage(llama.timings)
        })
        sse('message_stop', { type: 'message_stop' })
        res.end()
      } catch (err) {
        status = this.failStream(res, err, 'anthropic', signal)
      }
      logRequest('/v1/messages', model, llama.timings?.promptTokens ?? 0, llama.timings?.completionTokens ?? 0, Date.now() - started, client, ip, status)
    })
  }
}

export const apiServer = new ApiServer()
