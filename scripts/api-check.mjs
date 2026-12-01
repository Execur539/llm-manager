/**
 * The local API server's decisions, run against the shipping modules with a stand-in for the model.
 *
 *   - Who may call it from a browser (CORS, Host, Origin), with and without an API key.
 *   - A model swap and the generation it is for are one queue entry, so another client's swap
 *     cannot slip in between and leave a reply labelled and produced by the wrong model.
 *   - A reply cut off by max_tokens/context says so (length / max_tokens).
 *   - A failure after an event stream has begun is written into the stream and logged, instead of
 *     the connection quietly ending as a 200.
 *   - Errors on /v1/messages use Anthropic's envelope.
 *
 * The runtime singleton is given a scripted `loaded` and `streamEvents`; no llama-server, no model.
 *
 *   node scripts/api-check.mjs
 */

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

let pass = 0
let fail = 0
const check = (name, cond, extra = '') => {
  if (cond) {
    pass++
    console.log(`  PASS  ${name}`)
  } else {
    fail++
    console.log(`  FAIL  ${name}${extra ? ` - ${extra}` : ''}`)
  }
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-api-'))
process.env.LLMM_APPDATA_DIR = path.join(work, 'appdata')

const out = path.join(work, 'api.mjs')
await esbuild.build({
  stdin: {
    contents: `
      export { ApiServer, requestQueue } from './src/main/api/server'
      export * from './src/main/api/protocol'
      export { llama } from './src/main/runtime/llama'
      export { all, closeDb } from './src/main/storage/db'`,
    resolveDir: ROOT,
    loader: 'ts'
  },
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: ['node:sqlite'],
  logLevel: 'error',
  alias: { '@shared': path.join(ROOT, 'src/shared'), electron: path.join(ROOT, 'scripts/electron-stub.mjs') }
})
const m = await import(`file://${out.replace(/\\/g, '/')}`)

// ---------------------------------------------------------------- pure decisions

console.log('\nWho may call the API from a browser')
{
  const v = (h, key) => m.corsVerdict(h, key)
  check('a client that is not a browser (no Origin, no Fetch-Site) is fine with no key', v({ host: '127.0.0.1:8080' }, false).ok)
  check('a page on localhost is fine with no key and is echoed back', (() => {
    const r = v({ host: 'localhost:8080', origin: 'http://localhost:3000' }, false)
    return r.ok && r.headers['Access-Control-Allow-Origin'] === 'http://localhost:3000' && r.headers.Vary === 'Origin'
  })())
  check('a page on 127.0.0.1 or [::1] is fine', v({ host: 'localhost', origin: 'http://127.0.0.1:5173' }, false).ok && v({ host: '[::1]:80', origin: 'http://[::1]:5173' }, false).ok)
  check('a page on another site is refused with no key', !v({ host: 'localhost:8080', origin: 'https://evil.example' }, false).ok)
  check('an opaque origin (a sandboxed page, file://) is refused with no key', !v({ host: 'localhost', origin: 'null' }, false).ok)
  check('a browser-marked cross-site request is refused with no key', !v({ host: 'localhost', 'sec-fetch-site': 'cross-site' }, false).ok)
  // A page on localhost calling 127.0.0.1 is "cross-site" to a real browser, and it sends an Origin.
  check('a localhost page calling 127.0.0.1 (cross-site, with a loopback Origin) is fine with no key',
    v({ host: '127.0.0.1:8080', origin: 'http://localhost:5173', 'sec-fetch-site': 'cross-site' }, false).ok)
  check('the same with a page on another site is refused',
    !v({ host: '127.0.0.1:8080', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }, false).ok)
  check('a same-site localhost request is fine', v({ host: 'localhost', origin: 'http://localhost:1', 'sec-fetch-site': 'same-site' }, false).ok)
  check('a Host that is not this machine is refused with no key (DNS rebinding)', !v({ host: 'attacker.example:8080' }, false).ok)
  check('a hostname that merely starts with localhost is not loopback', !v({ host: 'localhost.evil.example' }, false).ok)
  const keyed = v({ host: 'pc.lan:8080', origin: 'https://chat.example', 'access-control-request-headers': 'authorization, x-custom' }, true)
  check('with a key, another origin is let through and reflected', keyed.ok && keyed.headers['Access-Control-Allow-Origin'] === 'https://chat.example')
  check('and the headers it asks to send are allowed, not a fixed list', keyed.ok && keyed.headers['Access-Control-Allow-Headers'] === 'authorization, x-custom')
  check('Private Network Access is granted only when asked for', v({ origin: 'https://a.example', 'access-control-request-private-network': 'true' }, true).headers?.['Access-Control-Allow-Private-Network'] === 'true' && !v({ origin: 'https://a.example' }, true).headers?.['Access-Control-Allow-Private-Network'])
}

console.log('\nWhen the API listens beyond this machine')
{
  check('own-domain remote running: yes', m.exposeApiToNetwork({ enabled: true, mode: 'own-domain' }, true) === true)
  check('a stale saved flag with nothing running: no', m.exposeApiToNetwork({ enabled: true, mode: 'own-domain' }, false) === false)
  check('a tunnel only needs loopback: no', m.exposeApiToNetwork({ enabled: true, mode: 'tunnel' }, true) === false)
  check('remote off: no', m.exposeApiToNetwork({ enabled: false, mode: 'own-domain' }, true) === false)
}

console.log('\nHow a reply is reported as finished')
{
  check('ran out of tokens or context: length', m.mapFinish('length', false, 'openai') === 'length')
  check('and max_tokens for Anthropic', m.mapFinish('length', false, 'anthropic') === 'max_tokens')
  check('tool calls: tool_calls / tool_use', m.mapFinish('stop', true, 'openai') === 'tool_calls' && m.mapFinish('stop', true, 'anthropic') === 'tool_use')
  check('the server saying tool_calls counts too', m.mapFinish('tool_calls', false, 'openai') === 'tool_calls')
  check('a normal stop: stop / end_turn', m.mapFinish('stop', false, 'openai') === 'stop' && m.mapFinish('stop', false, 'anthropic') === 'end_turn')
  check('no reason given: a normal stop', m.mapFinish(null, false, 'openai') === 'stop' && m.mapFinish(undefined, false, 'anthropic') === 'end_turn')
}

console.log('\nWhat an error looks like')
{
  check('OpenAI envelope', JSON.stringify(m.errorBody('openai', 'x', 'api_error')) === '{"error":{"message":"x","type":"api_error"}}')
  check('Anthropic envelope', JSON.stringify(m.errorBody('anthropic', 'x', 'api_error')) === '{"type":"error","error":{"type":"api_error","message":"x"}}')
  const o = m.streamErrorFrame('openai', 'boom', 'api_error')
  check('an OpenAI stream ends with the error then [DONE]', o.startsWith('data: {"error":') && o.endsWith('data: [DONE]\n\n'))
  const a = m.streamErrorFrame('anthropic', 'boom', 'api_error')
  check('an Anthropic stream carries a named error event', a.startsWith('event: error\ndata: {"type":"error"') && a.endsWith('\n\n') && !a.includes('message_stop'))
  check('paths are told apart', m.dialectOf('/v1/messages') === 'anthropic' && m.dialectOf('/v1/messages/count_tokens') === 'anthropic' && m.dialectOf('/v1/chat/completions') === 'openai')
}

console.log('\nThe queue runs a request\'s swap and generation together')
{
  const q = new m.PriorityQueue()
  const log = []
  const turn = (name) =>
    q.enqueue(1, async () => {
      log.push(`swap${name}`)
      await new Promise((r) => setTimeout(r, 15))
      log.push(`gen${name}`)
      await new Promise((r) => setTimeout(r, 5))
    })
  await Promise.all([turn('A'), turn('B')])
  check('two clients on different models interleave as swapA genA swapB genB', log.join(',') === 'swapA,genA,swapB,genB', log.join(','))
  const order = []
  const slow = q.enqueue(1, async () => {
    await new Promise((r) => setTimeout(r, 20))
    order.push('first')
  })
  const remote = q.enqueue(1, async () => void order.push('remote'))
  const local = q.enqueue(0, async () => void order.push('local'))
  await Promise.all([slow, remote, local])
  check('a local request overtakes a queued remote one', order.join(',') === 'first,local,remote', order.join(','))
}

// ---------------------------------------------------------------- the live server, with a scripted model

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

const request = (port, method, urlPath, { headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      let data = ''
      res.on('data', (c) => (data += c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }))
    })
    req.on('error', reject)
    req.end(body ? JSON.stringify(body) : undefined)
  })

// What the stand-in model does, per test.
const events = [] // order things happened in
let current = null // the model that is loaded
let script = null // async generator function for the next generation
const models = [
  { id: 'A', filename: 'model-a.gguf', bytes: 1 },
  { id: 'B', filename: 'model-b.gguf', bytes: 1 }
]
Object.defineProperty(m.llama, 'loaded', { get: () => current, configurable: true })
Object.defineProperty(m.llama, 'timings', { get: () => ({ ttftMs: 1, totalMs: 2, promptTokens: 11, completionTokens: 5 }), configurable: true })
m.llama.streamEvents = async function* (opts) {
  yield* script(opts, current)
}
const loadModel = async (id) => {
  const model = models.find((x) => x.id === id)
  events.push(`swap:${model.filename}`)
  await new Promise((r) => setTimeout(r, 25))
  current = { model: { filename: model.filename, caps: { reasoning: null } } }
}
const sayModel = async function* (_opts, loaded) {
  events.push(`gen:${loaded.model.filename}`)
  await new Promise((r) => setTimeout(r, 10))
  yield { type: 'text', text: `from ${loaded.model.filename}` }
  yield { type: 'finish', reason: 'stop' }
}

const start = async (apiKey) => {
  const server = new m.ApiServer()
  const port = await freePort()
  await server.start({ port, apiKey, jitLoad: true, exposeToNetwork: false, loadModel, listModels: () => models })
  return { server, port }
}
const chat = (port, model, extra = {}, headers = {}) =>
  request(port, 'POST', '/v1/chat/completions', { headers, body: { model, messages: [{ role: 'user', content: 'hi' }], ...extra } })
const messages = (port, model, extra = {}, headers = {}) =>
  request(port, 'POST', '/v1/messages', { headers, body: { model, max_tokens: 50, messages: [{ role: 'user', content: 'hi' }], ...extra } })
/** Poll until `cond()` holds, for at most `ms`; the answer says whether it did. */
const until = async (cond, ms = 2000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await new Promise((r) => setTimeout(r, 10))
  }
  return cond()
}
const statusesLogged = () => m.all('SELECT endpoint, status FROM requests ORDER BY id')

try {
  console.log('\nThe live server, no API key')
  {
    const { server, port } = await start(null)
    try {
      script = sayModel
      check('/health answers a plain client', (await request(port, 'GET', '/health')).status === 200)
      const evil = await request(port, 'GET', '/v1/models', { headers: { Origin: 'https://evil.example' } })
      check('a page on another site is refused (403)', evil.status === 403, String(evil.status))
      const rebind = await request(port, 'GET', '/v1/models', { headers: { Host: 'attacker.example' } })
      check('a rebinding Host is refused (403)', rebind.status === 403, String(rebind.status))
      const evilPreflight = await request(port, 'OPTIONS', '/v1/chat/completions', { headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } })
      check('and so is its preflight', evilPreflight.status === 403)
      const sdk = await request(port, 'GET', '/v1/models')
      check('a plain client (SDK, curl, an editor) is unaffected', sdk.status === 200 && JSON.parse(sdk.body).data.length === 2)
      const local = await request(port, 'GET', '/v1/models', { headers: { Origin: 'http://localhost:3000' } })
      check('a local web page works and is echoed', local.status === 200 && local.headers['access-control-allow-origin'] === 'http://localhost:3000')
      const pre = await request(port, 'OPTIONS', '/v1/chat/completions', { headers: { Origin: 'http://localhost:3000', 'Access-Control-Request-Headers': 'content-type,authorization' } })
      check('a local page\'s preflight allows what it asked for', pre.status === 204 && pre.headers['access-control-allow-headers'] === 'content-type,authorization')
      const msg = await request(port, 'GET', '/v1/messages/count_tokens', { headers: { Origin: 'https://evil.example' } })
      check('refusals on /v1/messages use the Anthropic envelope', msg.status === 403 && JSON.parse(msg.body).type === 'error')
    } finally {
      await server.stop()
    }
  }

  console.log('\nThe live server, with an API key')
  {
    const { server, port } = await start('secret-key')
    try {
      script = sayModel
      current = null
      const noKey = await request(port, 'POST', '/v1/messages', { body: {} })
      const env = JSON.parse(noKey.body)
      check('a missing key on /v1/messages is 401 in the Anthropic envelope', noKey.status === 401 && env.type === 'error' && env.error.type === 'authentication_error', noKey.body)
      const oa = await request(port, 'GET', '/v1/models')
      check('and on the OpenAI side in the OpenAI envelope', oa.status === 401 && JSON.parse(oa.body).error.type === 'authentication_error')
      const cross = await request(port, 'GET', '/v1/models', { headers: { Authorization: 'Bearer secret-key', Origin: 'https://chat.example' } })
      check('with the key, a page on another site works and is reflected', cross.status === 200 && cross.headers['access-control-allow-origin'] === 'https://chat.example')
      const pre = await request(port, 'OPTIONS', '/v1/chat/completions', { headers: { Origin: 'https://chat.example', 'Access-Control-Request-Headers': 'authorization,x-stainless-lang' } })
      check('and its preflight is answered with what it asked to send', pre.status === 204 && pre.headers['access-control-allow-headers'] === 'authorization,x-stainless-lang')
    } finally {
      await server.stop()
    }
  }

  console.log('\nTwo clients on different models')
  {
    const { server, port } = await start(null)
    try {
      script = sayModel
      current = null
      events.length = 0
      const [a, b] = await Promise.all([chat(port, 'model-a.gguf'), chat(port, 'model-b.gguf')])
      const ja = JSON.parse(a.body)
      const jb = JSON.parse(b.body)
      check('each is answered by the model it asked for', ja.choices[0].message.content === 'from model-a.gguf' && jb.choices[0].message.content === 'from model-b.gguf', `${ja.choices?.[0]?.message?.content} / ${jb.choices?.[0]?.message?.content}`)
      check('and labelled with it', ja.model === 'model-a.gguf' && jb.model === 'model-b.gguf')
      check('swap and generation stay together: swapA genA swapB genB', events.join(',') === 'swap:model-a.gguf,gen:model-a.gguf,swap:model-b.gguf,gen:model-b.gguf', events.join(','))
      events.length = 0
      const [c, d] = await Promise.all([messages(port, 'model-a.gguf'), chat(port, 'model-b.gguf')])
      check('the same holds across both endpoints', JSON.parse(c.body).content[0].text === 'from model-a.gguf' && JSON.parse(d.body).choices[0].message.content === 'from model-b.gguf', `${c.body} / ${d.body}`)
    } finally {
      await server.stop()
    }
  }

  console.log('\nA reply that was cut off says so')
  {
    const { server, port } = await start(null)
    try {
      current = { model: { filename: 'model-a.gguf', caps: { reasoning: null } } }
      script = async function* () {
        yield { type: 'text', text: 'partial' }
        yield { type: 'finish', reason: 'length' }
      }
      const oa = JSON.parse((await chat(port, undefined)).body)
      check('OpenAI non-streaming: finish_reason length', oa.choices[0].finish_reason === 'length', JSON.stringify(oa.choices?.[0]))
      const an = JSON.parse((await messages(port, undefined)).body)
      check('Anthropic non-streaming: stop_reason max_tokens', an.stop_reason === 'max_tokens', an.stop_reason)
      check('and input_tokens comes from the prompt count', an.usage.input_tokens === 11 && an.usage.output_tokens === 5, JSON.stringify(an.usage))
      const so = (await chat(port, undefined, { stream: true })).body
      check('OpenAI streaming: the last chunk says length', /"finish_reason":"length"/.test(so) && so.includes('data: [DONE]'))
      const sa = (await messages(port, undefined, { stream: true })).body
      check('Anthropic streaming: message_delta says max_tokens', /"stop_reason":"max_tokens"/.test(sa) && sa.includes('message_stop'))
      script = sayModel
      const normal = JSON.parse((await chat(port, undefined)).body)
      check('a normal reply is still stop', normal.choices[0].finish_reason === 'stop')
    } finally {
      await server.stop()
    }
  }

  console.log('\nA failure after streaming has begun')
  {
    const { server, port } = await start(null)
    try {
      current = { model: { filename: 'model-a.gguf', caps: { reasoning: null } } }
      script = async function* () {
        yield { type: 'text', text: 'one' }
        throw new Error('the server closed the connection before the reply was finished')
      }
      const before = statusesLogged().length
      const oa = await chat(port, undefined, { stream: true })
      check('an OpenAI stream carries the error and still ends with [DONE]', oa.status === 200 && /data: \{"error":\{"message":"the server closed/.test(oa.body) && oa.body.trimEnd().endsWith('data: [DONE]'), oa.body)
      const an = await messages(port, undefined, { stream: true })
      check('an Anthropic stream carries an error event and no message_stop', /event: error\ndata: \{"type":"error","error":\{"type":"api_error"/.test(an.body) && !an.body.includes('message_stop'), an.body)
      const logged = statusesLogged().slice(before)
      check('both requests are logged as failures (500)', logged.length === 2 && logged.every((r) => r.status === 500), JSON.stringify(logged))

      // Headers go out once the model is ready and before it has said anything, so a client waiting
      // out a long prompt is not left with a silent connection; a failure from there on is in-band.
      script = async function* () {
        throw new Error('llama-server is not reachable')
      }
      const early = await chat(port, undefined, { stream: true })
      check('a failure before the first token is still reported inside the stream', early.status === 200 && /llama-server is not reachable/.test(early.body) && early.body.trimEnd().endsWith('data: [DONE]'), early.body)
      const earlyA = await messages(port, undefined, { stream: true })
      check('and on /v1/messages as an error event', /event: error/.test(earlyA.body) && !earlyA.body.includes('message_stop'), earlyA.body)
      const nonStream = await chat(port, undefined)
      check('without streaming it is an ordinary JSON 500', nonStream.status === 500 && JSON.parse(nonStream.body).error.message === 'llama-server is not reachable', nonStream.body)
      const nonStreamA = await messages(port, undefined)
      check('in the Anthropic envelope on /v1/messages', nonStreamA.status === 500 && JSON.parse(nonStreamA.body).type === 'error', nonStreamA.body)

      // A swap that fails is a status too, not a broken stream.
      current = null
      const failingLoad = new m.ApiServer()
      const p2 = await freePort()
      await failingLoad.start({ port: p2, apiKey: null, jitLoad: true, exposeToNetwork: false, loadModel: async () => { throw new Error('out of memory') }, listModels: () => models })
      const swap = await chat(p2, 'model-a.gguf', { stream: true })
      check('a model that will not load is a JSON 500 even when streaming', swap.status === 500 && /out of memory/.test(swap.body), swap.body)
      const noModel = await chat(p2, 'unknown.gguf', { stream: true })
      check('no model at all is a 503', noModel.status === 503 && JSON.parse(noModel.body).error.type === 'overloaded_error', noModel.body)
      const noModelA = await messages(p2, 'unknown.gguf')
      check('and on /v1/messages in the Anthropic envelope', noModelA.status === 503 && JSON.parse(noModelA.body).type === 'error', noModelA.body)
      await failingLoad.stop()

      // A swap would tear the model down under a reply the desktop is writing; the request is turned away instead.
      current = { model: { filename: 'model-b.gguf', caps: { reasoning: null } } }
      script = sayModel
      events.length = 0
      let busy = 'The desktop is answering a message; try again when it has finished.'
      const guarded = new m.ApiServer()
      const p3 = await freePort()
      await guarded.start({ port: p3, apiKey: null, jitLoad: true, exposeToNetwork: false, loadModel, listModels: () => models, swapBlocked: () => busy })
      const blocked = await chat(p3, 'model-a.gguf')
      check('a swap is refused with a 503 while the desktop is answering', blocked.status === 503 && JSON.parse(blocked.body).error.type === 'overloaded_error', blocked.body)
      check('and nothing was swapped', !events.some((e) => e.startsWith('swap:')) && current.model.filename === 'model-b.gguf', events.join(','))
      const sameModel = await chat(p3, 'model-b.gguf')
      check('the model already loaded is still served', sameModel.status === 200, sameModel.body)
      busy = null
      const free = await chat(p3, 'model-a.gguf')
      check('and the swap goes ahead once it has finished', free.status === 200 && events.includes('swap:model-a.gguf'), free.body)
      await guarded.stop()
    } finally {
      await server.stop()
    }
  }

  console.log('\nThe key, /health and embeddings')
  {
    const { server, port } = await start('secret-key')
    try {
      const lower = await request(port, 'GET', '/v1/models', { headers: { Authorization: 'bearer secret-key' } })
      check('the Bearer scheme is matched without regard to case', lower.status === 200, String(lower.status))
      const wrong = await request(port, 'GET', '/v1/models', { headers: { Authorization: 'bearer not-it' } })
      check('and a wrong key is still refused', wrong.status === 401)

      current = { model: { filename: 'model-a.gguf', caps: { reasoning: null } } }
      const here = JSON.parse((await request(port, 'GET', '/health')).body)
      check('/health tells this machine what is loaded', here.status === 'ok' && here.loaded === 'model-a.gguf' && 'queue' in here, JSON.stringify(here))
      server.clientKind = () => 'remote' // the test client is always loopback
      const away = JSON.parse((await request(port, 'GET', '/health')).body)
      check('but a network caller without the key learns only that it is up', JSON.stringify(away) === '{"status":"ok"}', JSON.stringify(away))
      const awayKeyed = JSON.parse((await request(port, 'GET', '/health', { headers: { Authorization: 'Bearer secret-key' } })).body)
      check('and one holding the key gets the full answer', awayKeyed.loaded === 'model-a.gguf', JSON.stringify(awayKeyed))
    } finally {
      await server.stop()
    }
    const open = await start(null)
    try {
      open.server.clientKind = () => 'remote'
      const noKey = JSON.parse((await request(open.port, 'GET', '/health')).body)
      check('with no key configured /health is unchanged', 'loaded' in noKey && 'queue' in noKey)
    } finally {
      await open.server.stop()
    }

    // Embeddings go to the dedicated embedding model when the app supplies one.
    const seen = []
    const embedding = new m.ApiServer()
    const ep = await freePort()
    let available = true
    let failure = null // an error the embedder throws instead, when set
    await embedding.start({
      port: ep, apiKey: null, jitLoad: true, exposeToNetwork: false, loadModel, listModels: () => models,
      embed: async (texts) => {
        seen.push(texts)
        if (failure) throw failure
        if (!available) throw new Error('the embedding model is missing')
        return texts.map((_, i) => [i, 0.5])
      }
    })
    try {
      const r = await request(ep, 'POST', '/v1/embeddings', { body: { model: 'nomic', input: ['hello world', 'abcd'] } })
      const j = JSON.parse(r.body)
      check('embeddings come from the supplied embedder, not the chat server', r.status === 200 && seen.length === 1 && seen[0].length === 2 && j.data[1].embedding[0] === 1, r.body)
      check('and the reply names a model and counts tokens', j.model === 'nomic' && j.usage.prompt_tokens === 4 && j.usage.total_tokens === 4, JSON.stringify(j.usage))
      available = false
      const down = await request(ep, 'POST', '/v1/embeddings', { body: { input: 'x' } })
      check('an embedding model that is not there is a 503 with the reason', down.status === 503 && /embedding model is missing/.test(down.body), down.body)
      available = true
      failure = Object.assign(new Error('Embedding request failed: HTTP 500 (input is too large to process)'), { status: 500 })
      const big = await request(ep, 'POST', '/v1/embeddings', { body: { input: 'x' } })
      check('an input the embedding model cannot fit is a 400, not an outage', big.status === 400 && /invalid_request_error/.test(big.body), `${big.status} ${big.body}`)
      failure = Object.assign(new Error('Embedding request failed: HTTP 422 (bad input)'), { status: 422 })
      const bad = await request(ep, 'POST', '/v1/embeddings', { body: { input: 'x' } })
      check('a 4xx from the embedding model is a 400', bad.status === 400, `${bad.status} ${bad.body}`)
      failure = Object.assign(new Error('Embedding request failed: HTTP 500 (boom)'), { status: 500 })
      const broke = await request(ep, 'POST', '/v1/embeddings', { body: { input: 'x' } })
      check('any other answer from a running embedding model is a 502, not a retried 503', broke.status === 502, `${broke.status} ${broke.body}`)
    } finally {
      await embedding.stop()
    }
  }

  console.log('\nA client that left the queue costs no model swap')
  {
    const { server, port } = await start(null)
    try {
      current = { model: { filename: 'model-a.gguf', caps: { reasoning: null } } }
      events.length = 0
      let release
      const gate = new Promise((r) => (release = r))
      script = async function* (_o, loaded) {
        events.push(`gen:${loaded.model.filename}`)
        await gate
        yield { type: 'text', text: 'ok' }
        yield { type: 'finish', reason: 'stop' }
      }
      const first = chat(port, 'model-a.gguf')
      check('the first request is generating', await until(() => events.includes('gen:model-a.gguf')), events.join(','))
      for (const label of ['chat completions', 'messages']) {
        // A second client that is queued behind the first for the other model, then goes away.
        const waiting = m.requestQueue.depth
        const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: label === 'messages' ? '/v1/messages' : '/v1/chat/completions', headers: { 'Content-Type': 'application/json' } })
        const closed = new Promise((r) => req.on('close', r))
        req.on('error', () => undefined)
        req.end(JSON.stringify({ model: 'model-b.gguf', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] }))
        // Only a request the server has queued tests anything; one that never arrived is not "dropped".
        check(`the ${label} request is in the queue before it leaves`, await until(() => m.requestQueue.depth === waiting + 1), `depth ${m.requestQueue.depth}, was ${waiting}`)
        req.destroy()
        await closed
        // A round trip on a new connection: the server has handled the hang-up that came before it.
        await request(port, 'GET', '/health')
      }
      release()
      await first
      check('the queue drains', await until(() => m.requestQueue.depth === 0), String(m.requestQueue.depth))
      check('no swap to the other model happened for either dead request', !events.some((e) => e.startsWith('swap:')), events.join(','))
    } finally {
      await server.stop()
    }
  }
} finally {
  m.closeDb?.()
  fs.rmSync(work, { recursive: true, force: true })
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
