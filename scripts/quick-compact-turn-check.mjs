/**
 * Checks, through the real bridge and a stand-in model server, that what Quick compact counts is
 * what the next turn sends.
 *
 * The preview, the meter after applying and the next message are three separate pieces of code
 * (quickRenderer, settleMeter, chat:send and Agent.run). quick-compact-check proves the pieces
 * each do their own part; nothing else proves they agree, and a disagreement is the whole of the
 * complaint "it does not clear what it says". So here the bridge is bundled against a stub of
 * Electron and a model server that only records what it is asked, a model is "loaded", and for a
 * chat and an agent session, with thinking kept and not kept, with and without a summary:
 *
 *   - the request the preview counted for the strength chosen (what it asked /apply-template to
 *     render) is the request the meter was settled on after applying, and
 *   - the request the next message sends (/v1/chat/completions) is that same request with the new
 *     message at its end, whose text carries the note the preview counted, when there is one.
 *
 * Nothing is counted for real: the stub's /tokenize is one token to four characters, which is all
 * the comparison needs. No window opens and no model runs.
 *
 *   node scripts/quick-compact-turn-check.mjs
 */

import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let pass = 0
let fail = 0
const check = (name, cond, extra = '') => {
  if (cond) {
    pass++
    console.log(`  PASS  ${name}`)
  } else {
    fail++
    console.log(`  FAIL  ${name} ${extra}`)
  }
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-qc-turn-'))
const exeBase = path.join(work, 'exe')
fs.mkdirSync(exeBase, { recursive: true })
process.env.LLMM_APPDATA_DIR = path.join(work, 'appdata')
process.env.LLMM_PORTABLE_DIR = exeBase
process.env.LOCALAPPDATA = path.join(work, 'local')

const stub = path.join(work, 'electron-stub.mjs')
fs.writeFileSync(
  stub,
  `
const inert = new Proxy(function () {}, { get: () => inert, apply: () => inert })
export const app = { isPackaged: false, getPath: () => ${JSON.stringify(work)}, getAppPath: () => ${JSON.stringify(ROOT)}, getVersion: () => '0.0.0', quit() {}, exit() {}, on() {} }
export const safeStorage = { isEncryptionAvailable: () => false }
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true }) }
export const shell = { showItemInFolder() {}, openExternal: async () => {} }
export const BrowserWindow = { getAllWindows: () => [] }
export const nativeImage = inert
export const clipboard = inert
export const desktopCapturer = inert
export const Notification = class { static isSupported() { return false } show() {} on() {} }
export const screen = inert
export default { app, safeStorage }
`
)

const out = path.join(work, 'bridge.mjs')
await build({
  stdin: {
    contents: `
      export * from './src/main/bridge'
      export { llama } from './src/main/runtime/llama'
      export * as chatRepo from './src/main/chat/repo'`,
    resolveDir: ROOT,
    loader: 'ts'
  },
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: ['node:sqlite', 'playwright-core', 'playwright', 'chromium-bidi', 'chromium-bidi/*'],
  logLevel: 'error',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  alias: { '@shared': path.join(ROOT, 'src/shared'), electron: stub }
})

// ---------------------------------------------------------------- a model server that records
/** Every body the stand-in was asked to render, to tokenise and to complete, in the order asked. */
const seen = { rendered: [], tokenised: [], completed: [] }
const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    let body = {}
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    } catch {
      /* not JSON */
    }
    const json = (o) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(o))
    }
    if (req.url === '/apply-template') {
      seen.rendered.push(body)
      return json({ prompt: JSON.stringify(body) })
    }
    if (req.url === '/tokenize') {
      seen.tokenised.push(body)
      return json({ tokens: new Array(Math.ceil(String(body.content ?? '').length / 4)).fill(1) })
    }
    if (req.url === '/v1/chat/completions') {
      seen.completed.push(body)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const frame = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`)
      frame({ choices: [{ index: 0, delta: { content: 'Understood.' } }] })
      frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 2 }, timings: { prompt_n: 100, predicted_n: 2, predicted_per_second: 50 } })
      res.write('data: [DONE]\n\n')
      return res.end()
    }
    return json({})
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port

const bridge = await import(pathToFileURL(out).href)
const { invokeBridge, llama, chatRepo } = bridge

const finish = (code) => {
  console.log(`\n${pass} passed, ${fail} failed`)
  server.close()
  try {
    fs.rmSync(work, { recursive: true, force: true })
  } catch {
    /* a handle still open; the OS temp folder gets it */
  }
  process.exit(code)
}

try {
  await invokeBridge('settings:get', [])
  llama.current = {
    model: { id: 'stub', filename: 'stub.gguf', path: path.join(work, 'stub.gguf'), caps: { tools: true, reasoning: null, vision: false }, arch: null },
    plan: { contextLength: 16384 },
    port,
    startedAt: Date.now()
  }
  const settings = await invokeBridge('settings:get', [])
  const lines = (tag, n) => Array.from({ length: n }, (_, i) => `${String(i + 1).padStart(4)}  const ${tag}${i} = compute(${i * 7}, "key${i}")`).join('\n')

  /** A conversation of eight turns: a question, a step with its thinking and a tool result, an answer. */
  const seed = (id, after = 0) => {
    let t = after
    for (let k = 1; k <= 8; k++) {
      chatRepo.appendMessage(id, { id: `${id}-u${k}`, role: 'user', content: `question ${k}: what does module ${k} do?`, createdAt: ++t })
      chatRepo.appendMessage(id, { id: `${id}-s${k}`, role: 'assistant', content: `Reading module ${k}.`, reasoning: `I should look at module ${k} before answering.`, createdAt: ++t })
      chatRepo.appendMessage(id, {
        id: `${id}-t${k}`,
        role: 'tool',
        content: lines(`m${k}_`, 60),
        toolCalls: [{ id: `c${k}`, name: 'read_file', args: { path: `src/m${k}.ts` }, batch: `b${k}` }],
        toolResult: { callId: `c${k}`, content: 'x', ok: true, durationMs: 3 },
        createdAt: ++t
      })
      chatRepo.appendMessage(id, { id: `${id}-a${k}`, role: 'assistant', content: `Module ${k} computes things. It is used by module ${k + 1}.`, reasoning: `Answering about module ${k}.`, createdAt: ++t })
    }
  }

  const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  /** The folder-and-date note an agent message may carry above its words. */
  const NOTE = /^\[(Session information|Update) from the app/

  for (const kind of ['chat', 'agent']) {
    for (const preserve of [false, true]) {
      for (const summarised of [false, true]) {
        const label = `${kind}, thinking ${preserve ? 'kept' : 'not kept'}${summarised ? ', with a summary' : ''}`
        await invokeBridge('settings:patch', [{ reasoning: { ...settings.reasoning, preserve } }])
        const id = (await invokeBridge('chat:create', kind === 'agent' ? [{ kind: 'agent', cwd: path.join(work, 'mine') }] : [{ kind: 'chat' }])).id
        fs.mkdirSync(path.join(work, 'mine'), { recursive: true })
        seed(id)
        if (summarised) chatRepo.setSummary(id, 'The first turns were about modules 1 and 2.', `${id}-a2`)
        const key = `${kind}:${id}`
        const send = kind === 'agent' ? (text) => invokeBridge('agent:run', [id, text]) : (text) => invokeBridge('chat:send', [id, text])

        if (kind === 'agent') {
          // The model has been told about this folder; then another session, in another folder, runs last.
          await send('warm up')
          const other = (await invokeBridge('chat:create', [{ kind: 'agent', cwd: path.join(work, 'elsewhere') }])).id
          fs.mkdirSync(path.join(work, 'elsewhere'), { recursive: true })
          await invokeBridge('agent:run', [other, 'hello from the other one'])
        }

        seen.rendered.length = 0
        seen.tokenised.length = 0
        const preview = await invokeBridge('compact:preview', [key])
        const level = preview.options?.find((o) => o.level === 4)?.level ?? preview.recommended
        check(`${label}: a preview is made, with a strength to choose`, preview.ok === true && preview.options.length > 1 && level > 0, JSON.stringify(preview).slice(0, 300))
        const previewed = seen.rendered.map((b) => JSON.stringify({ messages: b.messages, tools: b.tools }))
        const previewNotes = seen.tokenised.map((b) => b.content).filter((c) => NOTE.test(String(c)))

        seen.rendered.length = 0
        seen.tokenised.length = 0
        const applied = await invokeBridge('compact:quick', [key, level, preview.stamp, false])
        check(`${label}: it applies at the strength shown`, applied.ok === true, JSON.stringify(applied).slice(0, 300))
        const measured = seen.rendered.at(-1)
        const measuredJson = JSON.stringify({ messages: measured.messages, tools: measured.tools })
        check(`${label}: the request the meter is settled on is one the preview counted`, previewed.includes(measuredJson))
        const note = previewNotes.at(-1) ?? null
        const settledTokens = Math.ceil(JSON.stringify(measured).length / 4) + (seen.tokenised.some((b) => NOTE.test(String(b.content))) ? Math.ceil(String(seen.tokenised.findLast((b) => NOTE.test(String(b.content))).content).length / 4) : 0)
        check(`${label}: and the meter shows its count`, chatRepo.getContextUsed(id) === settledTokens && applied.afterTokens === settledTokens, `${chatRepo.getContextUsed(id)} ${applied.afterTokens} ${settledTokens}`)

        seen.completed.length = 0
        const text = 'and now the next thing'
        await send(text)
        const real = seen.completed.at(-1)
        const head = real.messages.slice(0, -1)
        check(`${label}: the next message sends the request that was counted, then the new message`, sameJson(head, measured.messages), `${JSON.stringify(head).length} chars sent, ${JSON.stringify(measured.messages).length} counted`)
        const last = real.messages.at(-1)
        const lastText = typeof last.content === 'string' ? last.content : last.content.map((p) => p.text ?? '').join('')
        const sentNote = lastText.endsWith(text) ? lastText.slice(0, lastText.length - text.length).trim() : lastText
        check(`${label}: the new message carries the note the preview counted, and nothing else`, last.role === 'user' && lastText.endsWith(text) && (sentNote === '' ? note === null : sentNote === String(note).trim()), JSON.stringify({ sentNote: sentNote.slice(0, 160), note: String(note).slice(0, 160) }))
        const toolNames = (real.tools ?? []).map((t) => t.function.name).join()
        const countedNames = (measured.tools ?? []).map((t) => t.function.name).join()
        check(`${label}: with the tools that were counted`, toolNames === countedNames && (kind === 'chat' || toolNames.includes('recall_search')), `${toolNames.slice(0, 120)} vs ${countedNames.slice(0, 120)}`)
      }
    }
  }

  // ---- taking a quick compact off sends the conversation as it was, without telling the model its session twice
  {
    // A window the whole conversation fits in, since taking the compact off sends all of it again.
    llama.current.plan.contextLength = 100000
    await invokeBridge('settings:patch', [{ reasoning: { ...settings.reasoning, preserve: false } }])
    const id = (await invokeBridge('chat:create', [{ kind: 'agent', cwd: path.join(work, 'mine') }])).id
    // The first message is where the model was told about the session; later messages follow it.
    await invokeBridge('agent:run', [id, 'first question'])
    seed(id, Date.now() + 1000)
    const key = `agent:${id}`
    const preview = await invokeBridge('compact:preview', [key])
    const level = preview.options?.find((o) => o.level === 4)?.level ?? preview.recommended
    const applied = await invokeBridge('compact:quick', [key, level, preview.stamp, false])
    seen.completed.length = 0
    const removed = await invokeBridge('compact:remove-quick', [key])
    await invokeBridge('agent:run', [id, 'and again'])
    const sentAfter = seen.completed.at(-1)
    const first = sentAfter.messages.find((m) => m.role === 'user')
    const firstText = typeof first.content === 'string' ? first.content : first.content.map((p) => p.text ?? '').join('')
    const lastAfter = sentAfter.messages.at(-1)
    check('removing a quick compact applied', applied.ok === true && removed.ok === true, JSON.stringify({ applied, removed }).slice(0, 300))
    check('the first message is sent whole again, with what the model was told in it', /^\[Session information from the app/.test(firstText), firstText.slice(0, 80))
    check('so the next message does not tell it again', lastAfter.content === 'and again', JSON.stringify(lastAfter.content).slice(0, 200))
  }

  finish(fail ? 1 : 0)
} catch (err) {
  console.log(`  FAIL  unexpected error: ${err instanceof Error ? err.stack : err}`)
  fail++
  finish(1)
}
