/**
 * Quick compact's numbers against a real llama-server: what the preview says each strength leaves,
 * what the old guess said, and what the server actually reads. By hand, never part of `npm test`.
 *
 *   node scripts/manual/quick-compact-count.mjs [--json out.json]
 *
 *   LLAMA_MODEL=<a small .gguf> node scripts/manual/quick-compact-count.mjs
 *
 * Starts one llama-server, hidden, on the GPU named by LLMM_GPU (default 0, a PCI-bus index), with
 * the model in LLAMA_MODEL, and kills only the process it started. The whole run is held under 30
 * seconds: it kills the server and exits if that passes. LLAMA_SERVER overrides the server, which
 * defaults to the CUDA build in vendor/.
 *
 * A long agent session is made from this repository's own files (read_file output with line
 * numbers, test output with colour codes, JSON, Japanese, Chinese and Russian text, thinking), and
 * for each of "now" and the five strengths it prints:
 *
 *   real      the server's own `timings.prompt_n` for the request, nothing cached
 *   counted   what the preview shows now: /apply-template then /tokenize, through request-count.ts
 *   guessed   what the preview shows when the server cannot count (token-estimate.ts). "now" is the
 *             raw guess, with no reading to go by; each strength is that guess scaled by the ratio
 *             counted/guessed of "now" (the last reading of the conversation, in the app), so only
 *             the strengths are corrected by a count
 *   old       what it showed before: characters over four of the messages, instructions and tools
 *
 * It exits non-zero when a counted figure is more than 2% from the real one.
 */

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
// The CUDA build `npm run fetch-vendor` puts in vendor/. The model has no default: any small GGUF
// with a chat template will do (a 2B model at Q4 loads in a second or two).
const EXE = process.env.LLAMA_SERVER ?? path.join(ROOT, 'vendor', 'llama.cpp', 'cuda', 'llama-server.exe')
const MODEL = process.env.LLAMA_MODEL ?? ''
const GPU = process.env.LLMM_GPU ?? '0'
const WINDOW = 40960
const DEADLINE_MS = 29_000
const jsonOut = process.argv.includes('--json') ? process.argv[process.argv.indexOf('--json') + 1] : null

if (!fs.existsSync(EXE) || !fs.existsSync(MODEL)) {
  console.error(`Needs a llama-server and a model.\n  server: ${EXE}\n  model:  ${MODEL}\nSet LLAMA_SERVER and LLAMA_MODEL.`)
  process.exit(2)
}

// ------------------------------------------------------------------ the code under test

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-qc-count-'))
await build({
  entryPoints: {
    qc: path.join(ROOT, 'src/main/chat/quick-compact.ts'),
    est: path.join(ROOT, 'src/main/chat/token-estimate.ts'),
    count: path.join(ROOT, 'src/main/runtime/request-count.ts'),
    history: path.join(ROOT, 'src/main/agent/history.ts'),
    recall: path.join(ROOT, 'src/main/chat/recall.ts')
  },
  outdir: work,
  bundle: true,
  platform: 'node',
  format: 'esm',
  logLevel: 'error',
  alias: { '@shared': path.join(ROOT, 'src/shared') }
})
const load = (n) => import(pathToFileURL(path.join(work, `${n}.js`)).href)
const [qc, est, rc, hist, recall] = await Promise.all(['qc', 'est', 'count', 'history', 'recall'].map(load))

// ------------------------------------------------------------------ the server

let server = null
const stop = () => {
  if (!server) return
  try {
    process.kill(server.pid)
  } catch {
    /* already gone */
  }
  server = null
}
process.on('exit', stop)
setTimeout(() => {
  console.error('DEADLINE: 29 s passed, killing the server')
  stop()
  process.exit(3)
}, DEADLINE_MS).unref()

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

const started = Date.now()
const port = await freePort()
const base = `http://127.0.0.1:${port}`
server = spawn(EXE, ['-m', MODEL, '-c', String(WINDOW), '-ngl', '99', '--port', String(port), '--host', '127.0.0.1', '--jinja', '--reasoning-preserve'], {
  windowsHide: true,
  stdio: 'ignore',
  env: { ...process.env, CUDA_DEVICE_ORDER: 'PCI_BUS_ID', CUDA_VISIBLE_DEVICES: GPU }
})
for (;;) {
  if (Date.now() - started > 20_000) {
    stop()
    throw new Error('the server did not start in 20 s')
  }
  try {
    if ((await fetch(`${base}/health`)).ok) break
  } catch {
    /* not up yet */
  }
  await new Promise((r) => setTimeout(r, 100))
}
console.log(`server up in ${Date.now() - started} ms (context ${WINDOW})`)

const asTools = (tools) => tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }))
/** The server's own count: it reads the request, and says how much of the prompt it had to process. */
async function realPromptTokens(messages, tools) {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages, tools: asTools(tools), max_tokens: 1, cache_prompt: false, stream: false, temperature: 0 })
  })
  if (!res.ok) throw new Error(`chat/completions ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const json = await res.json()
  return json.timings?.prompt_n ?? json.usage?.prompt_tokens
}

// ------------------------------------------------------------------ a conversation

const SYSTEM =
  'You are a coding agent working in a project folder on Windows. Read before you change anything, make the smallest change that fixes the cause, run the checks, and report what you did. '.repeat(14)
const verbs = ['read', 'search', 'list', 'run', 'edit', 'write', 'fetch', 'inspect', 'open', 'close', 'copy', 'move', 'delete', 'diff', 'commit', 'test', 'build', 'format', 'lint', 'find']
const TOOLS = [
  ...verbs.map((v, i) => ({
    name: `${v}_${['file', 'files', 'folder', 'command', 'page', 'task'][i % 6]}`,
    description: `${v[0].toUpperCase()}${v.slice(1)} something in the project. Use it when the user asks to ${v} a thing, and prefer it over doing the same by hand. Paths are relative to the working folder unless they are absolute.`,
    tier: 'read',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'The file or folder to act on, relative to the working folder.' },
        pattern: { type: 'string', description: 'A pattern to match, when the tool takes one.' },
        limit: { type: 'number', description: 'The most results to return.' }
      },
      required: ['path']
    }
  })),
  ...recall.RECALL_TOOLS
]

function conversation(turns) {
  const read = (file, from, to) => {
    const p = path.join(ROOT, file)
    if (!fs.existsSync(p)) return null
    return fs
      .readFileSync(p, 'utf8')
      .split('\n')
      .slice(from - 1, to)
      .map((l, i) => `${String(from + i).padStart(5)}\t${l}`)
      .join('\n')
  }
  const files = [
    ['src/main/chat/quick-compact.ts', 1, 150],
    ['src/main/chat/recall.ts', 100, 240],
    ['src/main/agent/history.ts', 1, 100],
    ['src/main/agent/loop.ts', 700, 840],
    ['src/main/runtime/state-cache.ts', 200, 330],
    ['src/main/agent/prompt-state.ts', 1, 120],
    ['src/shared/types.ts', 540, 640],
    ['package.json', 1, 90],
    ['src/main/agent/compaction.ts', 1, 150],
    ['src/renderer/src/components/CompactMenu.tsx', 1, 160]
  ].filter(([f, a, b]) => read(f, a, b))
  const msgs = []
  let t = 1_700_000_000_000
  let n = 0
  const id = () => `m${String(++n).padStart(4, '0')}`
  const ansi = (s) => `\u001b[32m${s}\u001b[0m`
  const think = (k) => `Thinking about topic ${k}: I should read the files first, then compare the number shown with a real count. ${'The template adds tokens per message and per tool call, and code costs more per character than prose. '.repeat(4 + (k % 4))}`
  const tool = (name, args, content, ok = true, batch = 'b') => {
    const mid = id()
    msgs.push({ id: mid, role: 'tool', content, toolCalls: [{ id: `call_${mid}`, name, args, batch }], toolResult: { callId: `call_${mid}`, content, ok, durationMs: 40 }, createdAt: t++ })
  }
  for (let k = 1; k <= turns; k++) {
    msgs.push({ id: id(), role: 'user', content: `Question ${k}: how is the context size worked out for topic ${k}, and can the number shown be trusted? Check the code and the tests.`, createdAt: t++ })
    msgs.push({ id: id(), role: 'assistant', content: `I'll read the code for topic ${k} first.`, reasoning: think(k), createdAt: t++ })
    const a = files[k % files.length]
    const b = files[(k + 4) % files.length]
    tool('read_files', { path: a[0] }, read(...a), true, `b${k}a`)
    tool('read_files', { path: b[0], limit: 100 }, read(...b), true, `b${k}a`)
    tool('find_files', { pattern: 'estimateTokens', path: 'src/main' }, Array.from({ length: 25 }, (_, i) => `src/main/${['bridge', 'agent/loop', 'chat/recall', 'runtime/llama'][i % 4]}.ts:${100 + i * 17}:  const n = estimateTokens(m.content)`).join('\n'), true, `b${k}b`)
    tool('run_command', { command: 'npm test' }, `${ansi('RUN')} v2.1.0\n${Array.from({ length: 30 }, (_, i) => `${ansi('✓')} src/test/case${i}.test.ts (${3 + (i % 7)} tests) ${12 + i}ms`).join('\n')}\n${ansi('Test Files  30 passed (30)')}\n`, true, `b${k}c`)
    if (k % 3 === 0) tool('edit_file', { path: 'src/main/chat/quick-compact.ts', old_string: 'x'.repeat(400), new_string: `const changed${k} = true\n`.repeat(30) }, 'Edited src/main/chat/quick-compact.ts (1 replacement).', true, `b${k}d`)
    if (k % 2 === 0) tool('read_files', { path: 'notes.txt' }, ['この関数は会話の文脈の大きさを計算します。トークン数は文字数の四分の一ではありません。', '这个函数计算对话的上下文大小。中文字符通常比英文占用更多的标记。', 'Эта функция считает размер контекста разговора. Кириллица занимает больше токенов.'].join('\n').repeat(6), true, `b${k}e`)
    if (k % 4 === 0) tool('fetch_page', { url: 'https://example.com/api' }, JSON.stringify({ models: Array.from({ length: 30 }, (_, i) => ({ id: `model-${i}`, size: 1000 * i, tags: ['chat', 'tools'], url: `https://huggingface.co/org/model-${i}/file-${i}.gguf` })) }, null, 2), true, `b${k}f`)
    msgs.push({ id: id(), role: 'assistant', content: `Findings for topic ${k}:\n\n## Summary\n\nThe number shown is a guess (characters over four). It undercounts code and non-English text.\n\n\`\`\`ts\nfunction estimateTokens(text: string): number {\n  return Math.ceil(text.length / 4)\n}\n\`\`\`\n\n- The meter shows the real count after a turn\n- The preview showed the guess\n- Compare them with the server\n\nDetails: ${'The helper counts message bodies and tool arguments but not the template. '.repeat(4)}`, reasoning: think(k + 50), createdAt: t++ })
  }
  return msgs
}

// ------------------------------------------------------------------ what the app did before

const old4 = (s) => Math.ceil((s?.length ?? 0) / 4)
function oldCost(m, sent) {
  const body = (m.role === 'user' ? sent?.(m.id) : undefined) ?? m.content
  const calls = m.role === 'tool' ? old4(JSON.stringify(m.toolCalls?.[0]?.args ?? {})) + 12 : 0
  return old4(body) + old4(m.reasoning) + calls + ((m.attachments?.filter((a) => a.kind === 'image').length ?? 0) + (m.toolImages ?? 0)) * 1200
}
const oldFixed = old4(SYSTEM) + old4(JSON.stringify(TOOLS))
const oldNumber = (view) => oldFixed + view.messages.reduce((a, m) => a + oldCost(m), 0)

// ------------------------------------------------------------------ the comparison

const PRESERVE = true
const pct = (a, real) => `${a >= real ? '+' : ''}${(((a - real) / real) * 100).toFixed(1)}%`
const all = conversation(5)
const request = (spec, preserveReasoning = PRESERVE) => {
  const view = qc.quickView(all, spec, { recall: true })
  const rebuilt = hist.rebuildHistory(view.messages, { preserveReasoning, sentContentFor: () => undefined })
  return { view, messages: [{ role: 'system', content: SYSTEM }, ...rebuilt] }
}
const rows = []
const out = { window: WINDOW, preserve: PRESERVE }

const prior = qc.priorSpec(all, null, 0)
const now = request(prior)
const guessNow = est.estimateRequest(now.messages, TOOLS)
const t0 = Date.now()
const counted = await rc.countRequest(base, { messages: now.messages, tools: TOOLS })
const countMs = Date.now() - t0
const scale = Math.min(4, Math.max(0.5, counted.tokens / guessNow))
console.log(`conversation: ${all.length} messages, counted ${counted.tokens.toLocaleString()} tokens (${countMs} ms for the count); the guess with no reading to go by was ${guessNow.toLocaleString()} (${pct(guessNow, counted.tokens)}), so scale ${scale.toFixed(2)}`)

const draft = qc.draftQuick(all, WINDOW, 0, { recall: true, preserveReasoning: PRESERVE, scale })
const t1 = Date.now()
// The preview as the bridge runs it: the request now and one per strength, counted at once.
const [before, ...afters] = await Promise.all([now, ...draft.options.map((o) => request(o.spec))].map((r) => rc.countRequest(base, { messages: r.messages, tools: TOOLS })))
const previewMs = Date.now() - t1
const plan = qc.finishQuick(draft, { before: before.tokens, after: Object.fromEntries(draft.options.map((o, i) => [o.level, afters[i].tokens])), basis: 'counted' })
const guessedPlan = qc.finishQuick(draft, {
  before: Math.round(guessNow * scale),
  after: Object.fromEntries(draft.options.map((o) => [o.level, Math.round(est.estimateRequest(request(o.spec).messages, TOOLS) * scale)])),
  basis: 'estimated'
})
console.log(`the preview (now and five strengths, counted at once): ${previewMs} ms\n`)

const check = async (label, spec, countedTokens, guessed) => {
  const r = request(spec)
  const real = await realPromptTokens(r.messages, TOOLS)
  const row = { label, real, counted: countedTokens, guessed, old: oldNumber(r.view) }
  rows.push(row)
  return row
}
// "now" unscaled: scaled by its own count it would always read +0.0% and prove nothing.
await check('now', prior, before.tokens, guessNow)
for (const o of draft.options) await check(`strength ${o.level}`, o.spec, afters[o.level - 1].tokens, guessedPlan.options.find((g) => g.level === o.level)?.afterTokens ?? NaN)

const w = (s, n) => String(s).padStart(n)
console.log(`${'request'.padEnd(12)}${w('real', 8)}${w('counted', 9)}${w('err', 8)}${w('guessed', 9)}${w('err', 8)}${w('old', 8)}${w('err', 8)}`)
let worst = 0
for (const r of rows) {
  worst = Math.max(worst, Math.abs((r.counted - r.real) / r.real) * 100)
  console.log(`${r.label.padEnd(12)}${w(r.real, 8)}${w(r.counted, 9)}${w(pct(r.counted, r.real), 8)}${w(r.guessed, 9)}${w(pct(r.guessed, r.real), 8)}${w(r.old, 8)}${w(pct(r.old, r.real), 8)}`)
}
const nowRow = rows[0]
console.log('\nwhat each strength frees (real / counted / old):')
for (const r of rows.slice(1)) {
  console.log(`  ${r.label.padEnd(12)}${w(nowRow.real - r.real, 8)}${w(nowRow.counted - r.counted, 9)}${w(nowRow.old - r.old, 8)}`)
}
const target = Math.floor(WINDOW * 0.1)
console.log(`\nsuggested: strength ${plan.recommended} (target ${target}); its real size ${rows[plan.recommended]?.real} ${rows[plan.recommended]?.real <= target ? 'reaches' : 'does not reach'} the target`)

// What the setting changes: the same request with thinking not resent.
const noThinking = await rc.countRequest(base, { messages: request(prior, false).messages, tools: TOOLS })
console.log(`thinking resent off: now ${noThinking.tokens} (on ${before.tokens}); the old guess counted it either way (${nowRow.old})`)

Object.assign(out, { countMs, previewMs, scale, rows, worstCountedErrorPct: +worst.toFixed(3), recommended: plan.recommended, basis: plan.basis, thinkingOff: noThinking.tokens })
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify(out, null, 1))
console.log(`\nworst counted error ${worst.toFixed(3)}%; ${((Date.now() - started) / 1000).toFixed(1)} s in all`)
stop()
fs.rmSync(work, { recursive: true, force: true })
process.exit(worst > 2 ? 1 : 0)
