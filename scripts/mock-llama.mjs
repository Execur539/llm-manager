#!/usr/bin/env node
/**
 * A stand-in for llama-server.
 *
 * Speaks the same HTTP surface the app talks to, so every code path above the process boundary
 * stays real: spawn, health polling, SSE parsing, tool-call fragment accumulation, timings,
 * priority queueing, unload. Only the inference is fake — which is the one part that needs a GPU
 * and the one part whose *content* does not matter for finding UI and lifecycle bugs.
 *
 * The app spawns this instead of the real binary when LLMM_MOCK_LLAMA=1.
 *
 * Behaviour is steered by markers in the prompt, so a test can ask for a specific shape of
 * response without any out-of-band channel:
 *
 *   [[mock:long]]        stream ~800 words, for scroll/compaction/perf behaviour
 *   [[mock:slow]]        250ms between tokens, for navigating away mid-stream
 *   [[mock:tool]]        emit a tool call instead of prose
 *   [[mock:calltool:X]]  emit a call to tool X specifically, e.g. write_file or run_command
 *   [[mock:tools:N]]     emit N tool calls in sequence
 *   [[mock:toolargs:{…}]] arguments for the emitted tool call, as JSON
 *   [[mock:params]]      reply with the reasoning fields the request actually carried
 *   [[mock:prompt]]      reply with the last user message exactly as received
 *   [[mock:think]]       emit reasoning_content before the answer, as a reasoning model does
 *   [[mock:error]]       return HTTP 500 mid-stream
 *   [[mock:stall]]       accept the request and never respond
 *   [[mock:empty]]       stream nothing and finish
 *   [[mock:unicode]]     emoji, RTL, CJK and combining marks, for layout defects
 *   [[mock:markdown]]    headings, lists, tables, code fences
 *   [[mock:longline]]    one very long unbroken token run, for overflow defects
 */

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '0' },
    host: { type: 'string', default: '127.0.0.1' },
    model: { type: 'string', default: 'mock-model.gguf' },
    'ctx-size': { type: 'string', default: '4096' },
    'slot-save-path': { type: 'string' }
  },
  strict: false
})

const PORT = Number(values.port)
/** Where slot saves go, as llama-server's --slot-save-path says. */
const SLOT_DIR = values['slot-save-path'] ? String(values['slot-save-path']) : null
/** What the one slot holds, as the text of the prompt it last read: saved and restored with it. */
let slotText = ''

/** A stand-in chat template: each message on a line, and the assistant's turn opened unless continuing. */
function renderTemplate(body) {
  // Pictures and sounds become the media marker, as llama-server renders them (pinned by LLAMA_MEDIA_MARKER).
  const marker = process.env.LLAMA_MEDIA_MARKER || '<__media__>'
  const lines = (body.messages ?? []).map((m) => {
    const content =
      typeof m.content === 'string'
        ? m.content
        : (m.content ?? []).map((p) => (p.type === 'text' ? (p.text ?? '') : marker)).join('')
    return `<${m.role}>${m.reasoning_content ? `<think>${m.reasoning_content}</think>` : ''}${content}`
  })
  if (body.continue_final_message) return lines.join('\n')
  return `${lines.join('\n')}\n<assistant>`
}
const HOST = values.host
const MODEL = String(values.model).split(/[\\/]/).pop()

// Startup delay so the app's health-polling loop is genuinely exercised rather than
// short-circuited by an instantly-ready server.
const READY_DELAY_MS = Number(process.env.LLMM_MOCK_READY_MS ?? 1200)
// Time between streamed tokens. Set LLMM_MOCK_TOKEN_MS=0 for a run that is held to a time
// limit and does not test streaming itself; [[mock:slow]] still streams slowly.
const TOKEN_MS = Math.max(0, Number(process.env.LLMM_MOCK_TOKEN_MS ?? 12))
let ready = false
setTimeout(() => {
  ready = true
  process.stderr.write(`mock-llama: model loaded '${MODEL}'\n`)
}, READY_DELAY_MS)

const DEFAULT_REPLY =
  'A state-space model represents a system through a hidden state that evolves over time, ' +
  'with observations produced from that state at each step. Unlike attention, its memory cost ' +
  'stays constant as the sequence grows, which is why hybrid architectures interleave the two.'

const LONG_REPLY = Array.from(
  { length: 60 },
  (_, i) =>
    `Paragraph ${i + 1}. This sentence exists to produce a long, scrollable response so that ` +
    `virtualisation, autoscroll, context accounting and compaction can all be observed under ` +
    `realistic length. It deliberately varies in length so wrapping is not uniform.`
).join('\n\n')

const UNICODE_REPLY =
  'Emoji: 👋🏽 🎉 🧑‍💻 👩‍👩‍👧‍👦 — zero-width joiners and skin tones.\n' +
  'CJK: 日本語のテキスト、中文文本，한국어 텍스트。\n' +
  'RTL: العربية مع نص إنجليزي mixed inline, then back.\n' +
  'Combining: é vs é (composed vs decomposed), a\u0301, o\u0308.\n' +
  'Math: ∑ ∫ √ ≈ ≠ ∞ ⟨ψ|H|ψ⟩\n' +
  'Box drawing: ┌─┬─┐ │ │ └─┴─┘'

const MARKDOWN_REPLY = `# Heading one

Some prose with **bold**, *italic*, \`inline code\` and a [link](https://example.com).

## Lists

- first item
- second item with a much longer body that should wrap across lines in a narrow pane
  - nested item
1. ordered
2. also ordered

## Table

| column | another column | numeric |
|--------|----------------|---------|
| a      | some text      |   1,234 |
| b      | longer text here | 56,789 |

## Code

\`\`\`typescript
export function example(input: string): number {
  // A long line that should scroll horizontally inside its own container rather than the page
  return input.split('').reduce((total, character) => total + character.charCodeAt(0), 0)
}
\`\`\`
`

const LONGLINE_REPLY =
  'Unbroken: ' + 'A'.repeat(400) + ' and a long path: ' +
  'C:\\Users\\someone\\AppData\\Local\\Very\\Deeply\\Nested\\Directory\\Structure\\That\\Keeps\\Going\\file.gguf'

function marker(messages, name) {
  const text = messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join(' ')
  return text.includes(`[[mock:${name}]]`)
}

/** Extract a named marker value, e.g. [[mock:calltool:write_file]]. */
function markerName(messages, name) {
  const text = messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join(' ')
  const m = text.match(new RegExp(`\\[\\[mock:${name}:([a-z_]+)\\]\\]`))
  return m ? m[1] : null
}

/**
 * Extract a JSON payload marker, e.g. [[mock:toolargs:{"path":"a.txt"}]].
 *
 * Braces are counted rather than regex-matched so nested objects survive intact.
 */
function markerJson(messages, name) {
  const text = messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join(' ')
  const open = text.indexOf(`[[mock:${name}:`)
  if (open === -1) return null
  const start = text.indexOf('{', open)
  if (start === -1) return null
  let depth = 0
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}') {
      depth--
      if (depth === 0) {
        const raw = text.slice(start, i + 1)
        try {
          return JSON.parse(raw)
        } catch {
          // A message sent as content parts arrives here stringified, its quotes escaped.
          try {
            return JSON.parse(raw.replace(/\\"/g, '"'))
          } catch {
            return null
          }
        }
      }
    }
  }
  return null
}

function markerValue(messages, name) {
  const text = messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join(' ')
  const m = text.match(new RegExp(`\\[\\[mock:${name}:(\\d+)\\]\\]`))
  return m ? Number(m[1]) : null
}

/**
 * Echo back the reasoning-related fields of the request.
 *
 * Asserting on the UI alone would pass even if nothing were ever sent; this makes the wire
 * contents observable from a test.
 */
/** The last user turn, verbatim, so a test can see what actually reached the model. */
function promptReply(messages) {
  const last = [...messages].reverse().find((m) => m.role === 'user')
  return typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content ?? null)
}

/*
 * Every reasoning field the request could carry, so a scenario can assert on any of them.
 *
 * This reported only the two the template reads. The budget fields arrived later — they are how
 * Off works on a template that enumerates levels and offers no way to say "none" — and were
 * invisible here, so the assertion that Off actually sets a budget could not pass however
 * correct the app was. Both spellings, because the request sends both.
 */
function paramsReply(body) {
  return JSON.stringify({
    reasoning_effort: body.reasoning_effort ?? null,
    chat_template_kwargs: body.chat_template_kwargs ?? null,
    reasoning_budget: body.reasoning_budget ?? null,
    thinking_budget: body.thinking_budget ?? null
  })
}

/**
 * The roles of the messages a request carried, so a test can see how a history was rebuilt.
 *
 * `assistant[2]` is an assistant turn carrying two tool calls.
 */
function shapeReply(messages) {
  return (
    'SHAPE: ' +
    messages.map((m) => `${m.role}${m.tool_calls?.length ? `[${m.tool_calls.length}]` : ''}`).join(' ')
  )
}

/** How many replies have been cut off by [[mock:streamerror:N]] so far. */
let streamErrorsSent = 0

function pickReply(messages) {
  if (marker(messages, 'shape')) return shapeReply(messages)
  if (marker(messages, 'announce')) {
    // Announces a step and stops, until it is told to act on it.
    const last = messages.at(-1)
    const told = typeof last?.content === 'string' && last.content.includes('did not call a tool')
    return told ? 'ACTED: the event log is clean.' : 'I found the cause. Let me check the event log.'
  }
  if (marker(messages, 'long')) return LONG_REPLY
  if (marker(messages, 'unicode')) return UNICODE_REPLY
  if (marker(messages, 'markdown')) return MARKDOWN_REPLY
  if (marker(messages, 'longline')) return LONGLINE_REPLY
  if (marker(messages, 'empty')) return ''
  return DEFAULT_REPLY
}

/** Split into token-ish chunks so streaming looks like real token emission. */
function tokenise(text) {
  return text.match(/\s*\S+|\s+/g) ?? []
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (c) => {
      data += c
    })
    req.on('end', () => resolve(data))
    req.on('error', reject)
  })
}

function json(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) })
  res.end(text)
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`)

  if (url.pathname === '/health') {
    if (!ready) return json(res, 503, { status: 'loading model' })
    return json(res, 200, { status: 'ok' })
  }

  if (url.pathname === '/tokenize' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}')
    const n = Math.ceil(String(body.content ?? '').length / 4)
    return json(res, 200, { tokens: Array.from({ length: n }, (_, i) => i) })
  }

  if (url.pathname === '/v1/embeddings' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}')
    const inputs = Array.isArray(body.input) ? body.input : [body.input]
    // Deterministic pseudo-embeddings: same text always yields the same vector, and similar
    // text yields similar vectors, so retrieval ordering is meaningful in tests.
    const data = inputs.map((text, index) => {
      const vec = new Array(384).fill(0)
      for (let i = 0; i < String(text).length; i++) {
        vec[String(text).charCodeAt(i) % 384] += 1
      }
      const norm = Math.sqrt(vec.reduce((a, b) => a + b * b, 0)) || 1
      return { object: 'embedding', index, embedding: vec.map((v) => v / norm) }
    })
    return json(res, 200, { object: 'list', data })
  }

  if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}')
    const messages = body.messages ?? []

    if (marker(messages, 'stall')) return // never respond, so cancel/abort can be exercised
    if (marker(messages, 'error')) return json(res, 500, { error: { message: 'mock: simulated server error' } })

    const namedTool = markerName(messages, 'calltool')
    const forcedArgs = markerJson(messages, 'toolargs')
    // [[mock:toolonce]] calls a tool until one has answered, then replies in words.
    // [[mock:continuetool]] answers in words, then goes straight to a tool call when continued.
    const continueTool =
      marker(messages, 'continuetool') && body.continue_final_message && !messages.some((m) => m.role === 'tool')
    const toolOnce = (marker(messages, 'toolonce') && !messages.some((m) => m.role === 'tool')) || continueTool
    const wantsTool =
      (marker(messages, 'tool') || toolOnce || markerValue(messages, 'tools') !== null ||
        // A named tool is called every step, unless [[mock:toolonce]] says once is enough.
        (namedTool && !marker(messages, 'toolonce'))) &&
      body.tools?.length
    const toolCount = markerValue(messages, 'tools') ?? 1
    const delay = marker(messages, 'slow') ? 250 : TOKEN_MS
    const reply = marker(messages, 'params')
      ? paramsReply(body)
      : marker(messages, 'prompt')
        ? promptReply(messages)
        : pickReply(messages)
    const id = `chatcmpl-mock-${Date.now().toString(36)}`

    if (!body.stream) {
      const message = wantsTool
        ? {
            role: 'assistant',
            content: '',
            tool_calls: buildToolCalls(body.tools, toolCount, namedTool, forcedArgs)
          }
        : { role: 'assistant', content: reply }
      return json(res, 200, {
        id,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: MODEL,
        choices: [{ index: 0, message, finish_reason: wantsTool ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: tokenise(reply).length }
      })
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    })

    let aborted = false
    req.on('close', () => {
      aborted = true
    })

    const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`)
    const frame = (delta, finish = null) => ({
      id,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: MODEL,
      choices: [{ index: 0, delta, finish_reason: finish }]
    })

    /*
     * A reply the server gives up on part-way through, the way llama.cpp does when its parser
     * rejects a tool call: some thinking, then an error frame, then the connection closes with no
     * finish reason and no [DONE]. [[mock:streamerror:N]] does this to the first N replies.
     */
    const failures = markerValue(messages, 'streamerror')
    if (failures !== null && streamErrorsSent < failures) {
      streamErrorsSent++
      send(frame({ reasoning_content: 'Let me check the adapter' }))
      await sleep(30)
      send({ error: { code: 500, message: 'mock: the reply does not match the expected format', type: 'server_error' } })
      return res.end()
    }

    if (wantsTool) {
      // A reasoning model thinks first and then goes straight to the call, with no words between.
      if (marker(messages, 'think')) {
        for (const token of tokenise(THINKING).slice(0, 24)) {
          if (aborted) return
          send(frame({ reasoning_content: token }))
          await pause(delay)
        }
      }
      const calls = buildToolCalls(body.tools, toolCount, namedTool, forcedArgs)
      // Emit arguments split across frames, the way llama.cpp does, so the client's fragment
      // accumulation is genuinely exercised rather than receiving one tidy object.
      for (const [index, call] of calls.entries()) {
        send(frame({ tool_calls: [{ index, id: call.id, function: { name: call.function.name, arguments: '' } }] }))
        const args = call.function.arguments
        /*
         * Arguments stream at the same pace as prose under [[mock:slow]].
         *
         * A real model writes a tool call token by token like anything else, and a long argument
         * — a file's contents, a command — takes seconds. This was pinned at 6ms regardless, so
         * a whole call completed in about a tenth of a second and nothing that happens *while* a
         * call is being written could be observed at all.
         */
        for (let i = 0; i < args.length; i += 7) {
          if (aborted) return
          send(frame({ tool_calls: [{ index, function: { arguments: args.slice(i, i + 7) } }] }))
          await pause(delay)
        }
      }
      send(frame({}, 'tool_calls'))
      res.write('data: [DONE]\n\n')
      return res.end()
    }

    send(frame({ role: 'assistant', content: '' }))

    /*
     * Prompt-reading progress, which llama.cpp reports when asked for it.
     *
     * Only when the client sets `return_progress`, exactly as the real server behaves — a client
     * that does not ask must not receive these, or the test would pass against a server that
     * cannot be told to stay quiet. Reported in a few steps rather than one so the receiving end
     * has to accumulate them, and the last frame lands on the total the way llama.cpp's does.
     *
     * Without this the mock reached the end of a stream before saying anything about the prompt
     * at all, so a turn that was stopped part-way through — which is most of them in this suite —
     * never reported its size, and everything downstream of that number went untested.
     */
    if (body.return_progress) {
      const promptTotal = 100
      for (const processed of [12, 48, 84, promptTotal]) {
        if (aborted) return
        send({
          ...frame({ role: 'assistant', content: null }),
          prompt_progress: { total: promptTotal, cache: 0, processed, time_ms: processed * 3 }
        })
        await sleep(8)
      }
    }

    /*
     * Continuing the final assistant message (continue_final_message): only what comes after what
     * it already says, as llama.cpp streams it. The slot holds what was read and written so far.
     */
    const last = messages.at(-1)
    const resuming = body.continue_final_message && last?.role === 'assistant'
    const wroteThinking = resuming ? (last.reasoning_content ?? '') : ''
    const wroteAnswer = resuming && typeof last.content === 'string' ? last.content : ''
    slotText = renderTemplate(body)

    // A reasoning model returns its chain of thought in reasoning_content, separately from the
    // answer, which is what llama.cpp does with --reasoning-format deepseek.
    if (marker(messages, 'think') && !wroteAnswer && wroteThinking.length < THINKING.length) {
      for (const token of tokenise(THINKING.slice(wroteThinking.length))) {
        if (aborted) return
        send(frame({ reasoning_content: token }))
        slotText += token
        await pause(delay)
      }
    }
    for (const token of tokenise(reply.slice(wroteAnswer.length))) {
      if (aborted) return
      send(frame({ content: token }))
      slotText += token
      await pause(delay)
    }
    send(frame({}, 'stop'))
    // A final usage frame, as llama.cpp sends — without it the client's prompt-token
    // accounting is never exercised in a streaming test.
    send({ ...frame({}), usage: { prompt_tokens: 100, completion_tokens: tokenise(reply).length } })
    res.write('data: [DONE]\n\n')
    return res.end()
  }

  if (url.pathname === '/apply-template' && req.method === 'POST') {
    return json(res, 200, { prompt: renderTemplate(JSON.parse((await readBody(req)) || '{}')) })
  }

  if (url.pathname === '/completion' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}')
    // A plain prompt, or one with its pictures sent alongside ({ prompt_string, multimodal_data }).
    if (typeof body.prompt === 'string') slotText = body.prompt
    else if (typeof body.prompt?.prompt_string === 'string') slotText = body.prompt.prompt_string
    return json(res, 200, { content: '', stop: true })
  }

  /*
   * Slot saves, as llama-server does them: the file written to --slot-save-path under the name
   * given, a little at a time (so a client watching it grow sees it grow), and read back by
   * restore. The file starts with what the slot held, so a restore can say how many "tokens" it got.
   */
  if (url.pathname.startsWith('/slots/') && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}')
    const action = url.searchParams.get('action')
    if (!SLOT_DIR || typeof body.filename !== 'string' || /[\\/]/.test(body.filename)) {
      return json(res, 400, { error: { message: 'mock: no slot save path, or a bad file name' } })
    }
    const file = path.join(SLOT_DIR, body.filename)
    if (action === 'save') {
      fs.mkdirSync(SLOT_DIR, { recursive: true })
      const tokens = tokenise(slotText).length
      const head = Buffer.from(JSON.stringify({ text: slotText }) + '\n')
      const pad = Buffer.alloc(256 * 1024, 7)
      fs.writeFileSync(file, head)
      for (let i = 0; i < 6; i++) {
        fs.appendFileSync(file, pad)
        await sleep(120)
      }
      return json(res, 200, { id_slot: 0, filename: body.filename, n_saved: tokens, n_written: head.length + pad.length * 6 })
    }
    if (action === 'restore') {
      try {
        const raw = fs.readFileSync(file)
        const text = JSON.parse(raw.subarray(0, raw.indexOf(10)).toString()).text
        slotText = text
        return json(res, 200, { id_slot: 0, filename: body.filename, n_restored: tokenise(text).length, n_read: raw.length })
      } catch (err) {
        return json(res, 400, { error: { message: `mock: could not restore: ${err.message}` } })
      }
    }
    if (action === 'erase') {
      slotText = ''
      return json(res, 200, { id_slot: 0, n_erased: 0 })
    }
  }

  json(res, 404, { error: { message: `mock-llama: no route ${url.pathname}` } })
})

function buildToolCalls(tools, count, namedTool, forcedArgs) {
  const preferred = namedTool ? [namedTool] : ['list_dir', 'read_file', 'glob', 'web_search']
  const chosen = []
  for (let i = 0; i < count; i++) {
    const tool =
      tools.find((t) => t.function?.name === preferred[i % preferred.length]) ?? tools[i % tools.length]
    const name = tool.function?.name ?? 'list_dir'
    const args = forcedArgs ?? argsFor(name)
    chosen.push({ id: `call_mock_${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })
  }
  return chosen
}

/** Plausible arguments per tool, so approval prompts render realistically. */
function argsFor(name) {
  switch (name) {
    case 'read_file': return { path: 'package.json' }
    case 'glob': return { pattern: 'src/**/*.ts' }
    case 'grep': return { pattern: 'TODO', path: 'src' }
    case 'write_file': return { path: 'mock-output.txt', content: 'written by the mock model' }
    case 'run_command': return { command: 'echo hello from the mock' }
    case 'web_search': return { query: 'state space models' }
    case 'fetch_url': return { url: 'https://example.com' }
    default: return { path: '.' }
  }
}

/** Stand-in chain of thought, long enough to exercise scrolling inside the block. */
const THINKING = [
  'Let me work through this carefully.',
  'First, the question is asking about the relationship between the two quantities.',
  'One approach would be to consider the direct case, but that misses the boundary condition.',
  'Actually, re-reading it, the constraint changes things: the second term dominates.',
  'So the answer follows from the second case, not the first.'
].join(' ')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// Between streamed tokens. A timer on Windows waits about 15 ms whatever it is asked for, so 0 skips
// it and only yields, letting each token go out as its own write.
const pause = (ms) => (ms > 0 ? sleep(ms) : new Promise((r) => setImmediate(r)))

server.listen(PORT, HOST, () => {
  const addr = server.address()
  process.stderr.write(`mock-llama: listening on ${HOST}:${addr.port}, model '${MODEL}'\n`)
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 500)
  })
}
