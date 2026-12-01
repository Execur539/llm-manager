/**
 * Checks quick compact and the recall tools, in plain Node (no app, no windows).
 *
 *   node scripts/quick-compact-check.mjs
 *
 * A made-up agent session heavy with tool output is planned and compacted at every strength, and
 * searched and read back through the recall tools.
 */

import fs from 'node:fs'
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

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-quick-'))
await build({
  entryPoints: {
    qc: path.join(ROOT, 'src/main/chat/quick-compact.ts'),
    recall: path.join(ROOT, 'src/main/chat/recall.ts'),
    est: path.join(ROOT, 'src/main/chat/token-estimate.ts'),
    count: path.join(ROOT, 'src/main/runtime/request-count.ts'),
    state: path.join(ROOT, 'src/main/agent/prompt-state.ts'),
    history: path.join(ROOT, 'src/main/agent/history.ts')
  },
  outdir: work,
  bundle: true,
  platform: 'node',
  format: 'esm',
  logLevel: 'error',
  alias: { '@shared': path.join(ROOT, 'src/shared') }
})
const qc = await import(pathToFileURL(path.join(work, 'qc.js')).href)
const rc = await import(pathToFileURL(path.join(work, 'recall.js')).href)
const est = await import(pathToFileURL(path.join(work, 'est.js')).href)
const cnt = await import(pathToFileURL(path.join(work, 'count.js')).href)
const ps = await import(pathToFileURL(path.join(work, 'state.js')).href)
const hist = await import(pathToFileURL(path.join(work, 'history.js')).href)

try {
  // Twelve turns: a question; reads, an edit, a question to the user, a failing command, a remark; an answer.
  const messages = []
  let t = 1000
  const file = (turn, k) => Array.from({ length: 300 }, (_, i) => `line ${i + 1} of file ${k} in turn ${turn}: const value${i} = compute(${i})`).join('\n')
  const tool = (id, name, args, content, ok = true, batch = 'b') => ({
    id,
    role: 'tool',
    content,
    toolCalls: [{ id: `c_${id}`, name, args, batch }],
    toolResult: { callId: `c_${id}`, content, ok, durationMs: 5 },
    createdAt: t++
  })
  for (let turn = 1; turn <= 12; turn++) {
    messages.push({ id: `u${turn}`, role: 'user', content: `Question ${turn}: please look into module ${turn}.`, createdAt: t++ })
    messages.push(tool(`t${turn}_1`, 'read_file', { path: `src/mod${turn}/file1.ts` }, `\u001b[32mok\u001b[0m\n${file(turn, 1)}`))
    messages.push(tool(`t${turn}_2`, 'read_file', { path: `src/mod${turn}/file1.ts` }, `\u001b[32mok\u001b[0m\n${file(turn, 1)}`))
    messages.push({ id: `n${turn}`, role: 'assistant', content: `The parser in module ${turn} drops quoted commas. I will patch the tokenizer instead.`, createdAt: t++ })
    messages.push(
      tool(`t${turn}_3`, 'edit_file', { path: `src/mod${turn}/tokenizer.ts`, old_text: 'x'.repeat(300), new_text: `const marmalade${turn} = splitQuoted(input)\n`.repeat(12) }, 'Edited.')
    )
    messages.push(tool(`t${turn}_q`, 'ask_user', { question: `Keep the old flag in module ${turn}?` }, `No, remove it, and call the new one strictMode${turn}.`))
    messages.push(tool(`t${turn}_4`, 'run_command', { command: 'npm test' }, `npm ERR! Test failed in turn ${turn}\nTypeError: zebra is not a function`, false))
    messages.push({
      id: `a${turn}`,
      role: 'assistant',
      reasoning: 'thinking '.repeat(200),
      content: `# Findings for ${turn}\n\nModule ${turn} computes values. It has a failing test about a zebra. The cause is the tokenizer.\n\n\`\`\`ts\nconst a = 1\nconst b = 2\n\`\`\`\n\n- first point about module ${turn}\n- second point`,
      createdAt: t++
    })
  }
  const total = (list) => list.reduce((n, m) => n + qc.costOf(m, undefined, { preserveReasoning: true }), 0)
  const at = (level, upto = 'a10') => qc.quickView(messages, { v: 2, segments: [{ upto, level }] })
  const text = (list) => list.map((m) => m.content).join('\n')

  console.log('the strengths')
  const sizes = [1, 2, 3, 4, 5].map((l) => total(at(l).messages))
  check('each strength is smaller than the one before', sizes.every((s, i) => i === 0 || s < sizes[i - 1]), sizes.join(' > '))
  const l1 = at(1).messages
  check('1 drops thinking and colour codes, keeps the text', !l1.find((m) => m.id === 'a3').reasoning && !l1.find((m) => m.id === 't3_2').content.includes('\u001b') && l1.find((m) => m.id === 't3_2').content.includes('line 300'))
  const l2 = at(2).messages
  check('2 drops the earlier of two identical reads, not the later', /same call was made again/.test(l2.find((m) => m.id === 't3_1').content) && l2.find((m) => m.id === 't3_2').content.includes('line 300'))
  const l3 = at(3)
  const stubbed = l3.messages.find((m) => m.id === 't3_2')
  check('3 turns a result into one line that says how to get it back', /301 lines, starting "ok"/.test(stubbed.content) && stubbed.content.includes('recall_read("t3_2")') && stubbed.content.length < 300, stubbed.content)
  check('a long argument is left out of the call, and its result says so with the way back to it', !('new_text' in l3.messages.find((m) => m.id === 't3_3').toolCalls[0].args) && /arguments of this call .* are not shown again\. recall_read\("t3_3"\)/.test(l3.messages.find((m) => m.id === 't3_3').content))
  check("the user's answer to a question is never shortened", l3.messages.find((m) => m.id === 't3_q').content.includes('strictMode3'))
  check('attachments stop being sent for the compacted part only', l3.dropSent.has('u1') && !l3.dropSent.has('u11'))
  const l4 = at(4).messages
  const turn3 = l4.find((m) => m.id === 'u3').content
  check('4 makes each turn a question and an answer', l4.slice(0, 20).every((m, i) => m.role === (i % 2 ? 'assistant' : 'user')))
  check('the account says which files changed, apart from those looked at', /changed: src\/mod3\/tokenizer\.ts/.test(turn3) && /looked at: src\/mod3\/file1\.ts/.test(turn3), turn3)
  check('commands are said to have been run, not looked at', /ran: npm test/.test(turn3) && !/looked at:[^.]*npm test/.test(turn3), turn3)
  const gentle = at(1)
  check('the opening note travels with a recorded copy of the first message too', gentle.preface?.id === 'u1' && qc.withPreface(gentle, 'u1', 'as sent').startsWith('[The earlier part') && qc.withPreface(gentle, 'u2', 'as sent') === 'as sent' && qc.withPreface(gentle, 'u1', [{ type: 'text', text: 'x' }]).length === 2)
  check('and what failed, with its error', /failed: run_command npm test: npm ERR! Test failed in turn 3/.test(turn3))
  check("and the user's answer, in full", turn3.includes('the user answered "No, remove it, and call the new one strictMode3."'))
  check('and what the model remarked on the way', turn3.includes('The parser in module 3 drops quoted commas.'))
  check('and its turn number, for searching', /\[Turn 3, shortened\./.test(turn3) && /from_turn 3 and to_turn 3/.test(turn3))
  check('the answer is whole', l4.find((m) => m.id === 'a3').content.includes('const a = 1'))
  check('the model is told once that the start is shortened and how to look back', l4[0].content.startsWith('[The earlier part of this conversation is shown in a shortened form') && !l4[2].content.startsWith('[The earlier'))
  const l5 = at(5).messages.find((m) => m.id === 'a3').content
  check('5 outlines the answer but keeps a short code block and two sentences', l5.includes('# Findings for 3') && l5.includes('const a = 1') && l5.includes('failing test about a zebra.') && !l5.includes('The cause is the tokenizer'), l5)
  check('what comes after the compacted part is untouched', JSON.stringify(at(5).messages.slice(-16)) === JSON.stringify(messages.slice(-16)))
  check('a model without tools is not told about tools it does not have', !text(qc.quickView(messages, { v: 2, segments: [{ upto: 'a10', level: 4 }] }, { recall: false }).messages).includes('recall_'))

  console.log('stretches')
  const two = { v: 2, segments: [{ upto: 'a6', level: 5 }, { upto: 'a10', level: 3 }] }
  const mixed = qc.quickView(messages, two).messages
  check('a later stretch can be gentler than an earlier one', !mixed.find((m) => m.id === 'a2').content.includes('The cause is the tokenizer') && mixed.some((m) => m.id === 't8_1'))
  const first = JSON.stringify(qc.quickView(messages, { v: 2, segments: [{ upto: 'a6', level: 5 }] }).messages.slice(0, 12))
  check('adding a stretch leaves the earlier one exactly as it was', JSON.stringify(mixed.slice(0, 12)) === first)
  check('a stretch whose end was rewound away stops applying, with those after it', qc.quickView(messages, { v: 2, segments: [{ upto: 'gone', level: 5 }, { upto: 'a10', level: 5 }] }).messages === messages)
  const behind = qc.quickView(messages, two, { skip: messages.findIndex((m) => m.id === 'a6') + 1 }).messages
  check('a stretch a summary now stands in front of is passed over', behind[0].id === 'u7' && behind.some((m) => m.id === 't8_1'))
  const midTurn = qc.quickView(messages, { v: 2, segments: [{ upto: 't12_3', level: 4 }] }).messages
  const open = midTurn.find((m) => m.id === 'u12')
  check('a stretch can end part way through a turn', !!open && /changed: src\/mod12\/tokenizer\.ts/.test(open.content) && midTurn[midTurn.indexOf(open) + 1].id === 't12_q', midTurn.slice(-5).map((m) => m.id).join(','))

  console.log('planning')
  const before = total(messages)
  const plan = qc.planQuick(messages, before * 4, 500, { preserveReasoning: true })
  check('every strength is offered with the size it would leave', plan.ok && plan.options.length === 5 && plan.options.every((o, i) => i === 0 || o.afterTokens <= plan.options[i - 1].afterTokens), JSON.stringify(plan.options?.map((o) => o.afterTokens)))
  check('the gentlest that reaches the target is suggested', plan.options.find((o) => o.level === plan.recommended).afterTokens <= plan.targetTokens && (plan.recommended === 1 || plan.options[plan.recommended - 2].afterTokens > plan.targetTokens), String(plan.recommended))
  const hard = plan.options[4].spec.segments
  check('at the hardest, the newer half is done one strength gentler', hard.length === 2 && hard[0].level === 5 && hard[1].level === 4 && /^a\d+$/.test(hard[0].upto), JSON.stringify(hard))
  check('the most recent messages are kept', qc.quickView(messages, plan.options[4].spec).messages.at(-1).id === 'a12')
  const oneTurn = [messages[0], ...Array.from({ length: 60 }, (_, i) => tool(`big${i}`, 'read_file', { path: `f${i}.ts` }, file(99, i)))]
  const single = qc.planQuick(oneTurn, total(oneTurn) * 2, 500, { preserveReasoning: true })
  check('one long turn can be compacted', single.ok && single.messages > 30 && single.options[2].afterTokens < single.beforeTokens / 2, single.message)
  const tiny = qc.planQuick(messages.slice(0, 2), 100000, 500)
  check('with only the most recent messages there is nothing to compact, and it says so', !tiny.ok && /most recent messages/.test(tiny.message), tiny.message)
  const chatter = Array.from({ length: 24 }, (_, i) => ({ id: `s${i}`, role: i % 2 ? 'assistant' : 'user', content: 'plain words with no full stop '.repeat(8), createdAt: i }))
  const cramped = qc.planQuick(chatter, 12000, 11000)
  check('when little can be freed it says why', !cramped.ok && cramped.message.length > 20, cramped.message)
  const again = qc.planQuick(messages, before * 4, 500, { preserveReasoning: true, previous: { v: 2, segments: [{ upto: 'a4', level: 5 }] } })
  check('a second compact keeps the first as it was and offers every strength for the rest', again.ok && again.options[0].spec.segments[0].level === 5 && again.options[0].spec.segments[1].level === 1, JSON.stringify(again.options?.[0]?.spec))
  const done = qc.planQuick(messages, before * 4, 500, { preserveReasoning: true, previous: plan.options[2].spec })
  check('with nothing new since the last, it says so', !done.ok && /Nothing new/.test(done.message), done.message)

  console.log('counting')
  const withThinking = messages.find((m) => m.id === 'a3')
  check('thinking is only charged for when it is resent', qc.costOf(withThinking) < qc.costOf(withThinking, undefined, { preserveReasoning: true }) && qc.costOf({ ...withThinking, reasoning: undefined }) === qc.costOf(withThinking))
  const pic = { id: 'p1', role: 'user', content: 'look at this', attachments: [{ kind: 'image', name: 'a.png' }], createdAt: 1 }
  check('a picture that is not sent is not charged for', qc.costOf(pic, undefined, { media: false }) + 1100 < qc.costOf(pic) && qc.costOf(pic) - qc.costOf({ ...pic, attachments: [] }) === 1200)
  const withPicture = messages.map((m) => (m.id === 'u1' ? { ...m, attachments: [{ kind: 'image', name: 'a.png' }] } : m))
  const planWith = qc.planQuick(withPicture, before * 4, 500, { preserveReasoning: true })
  check('strength 3 does not charge for pictures it no longer sends, the gentler ones do', planWith.options[2].afterTokens - plan.options[2].afterTokens < 100 && planWith.options[0].afterTokens - plan.options[0].afterTokens >= 1200, `${planWith.options[2].afterTokens} vs ${plan.options[2].afterTokens}`)
  check('a model that cannot see is charged for none', planWith.beforeTokens - qc.planQuick(withPicture, before * 4, 500, { preserveReasoning: true, vision: false }).beforeTokens >= 1200)
  check('an estimate says that it is one', plan.basis === 'estimated')

  // The server's numbers decide what is offered and suggested, not the guesses beside them.
  const draft = qc.draftQuick(messages, before * 4, 500, { preserveReasoning: true })
  const counts = (b, a, basis = 'counted') => ({ before: b, after: Object.fromEntries(a.map((n, i) => [i + 1, n])), basis })
  const target = Math.floor(before * 4 * 0.1)
  const counted = qc.finishQuick(draft, counts(target * 5, [target * 5 - 50, target * 4, target * 3, target * 2, target * 0.9]))
  check('every size shown is the one counted', counted.beforeTokens === target * 5 && counted.options.map((o) => o.afterTokens).join() === [target * 4, target * 3, target * 2, target * 0.9].join(), JSON.stringify(counted.options.map((o) => [o.level, o.afterTokens])))
  check('a strength that frees nothing by the count is not offered', counted.options.every((o) => o.level !== 1))
  check('the suggestion is the gentlest whose counted size reaches the target', counted.recommended === 5, String(counted.recommended))
  const guessedHigh = qc.finishQuick(draft, counts(target * 5, [target * 4, target * 3, target * 1.2, target * 1.1, target * 1.05]))
  check('and when the count says none does, the gentlest that frees nearly all the hardest does is suggested', guessedHigh.recommended === 3 && !guessedHigh.reachesTarget && guessedHigh.options.at(-1).afterTokens > target, String(guessedHigh.recommended))
  check('the counted basis is carried to the plan', counted.basis === 'counted' && qc.finishQuick(draft, counts(1000, [1, 1, 1, 1, 1], 'pictures')).basis === 'pictures')
  const flat = qc.finishQuick(draft, counts(target * 5, [target * 5 - 20, target * 5 - 40, target * 5 - 60, target * 5 - 80, target * 5 - 100]))
  check('when the counts show little is freed it says why, from the counts', !flat.ok && /free very little/.test(flat.message), flat.message)
  check('the floor is what is left when every message that can be shortened is gone', counted.floorTokens === Math.round(counted.beforeTokens - draft.shortenable))
  const scaled = qc.draftQuick(messages, before * 4, 500, { preserveReasoning: true, scale: 3 })
  check('what a guess runs short by moves where the most recent messages begin', scaled.plan.messages > draft.plan.messages, `${scaled.plan.messages} vs ${draft.plan.messages}`)

  // The count itself, against a server that only keeps what it is sent.
  const http = await import('node:http')
  const seen = []
  const stub = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw || '{}')
      seen.push({ url: req.url, body })
      res.setHeader('Content-Type', 'application/json')
      if (req.url === '/apply-template') return res.end(JSON.stringify(body.messages.some((m) => m.content === 'boom') ? { error: { message: 'no' } } : { prompt: JSON.stringify(body.messages) }))
      if (req.url === '/tokenize') return res.end(JSON.stringify({ tokens: Array.from({ length: Math.ceil(body.content.length / 4) }, (_, i) => i) }))
      res.statusCode = 404
      res.end('{}')
    })
  })
  await new Promise((r) => stub.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${stub.address().port}`
  try {
    const request = {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAABBBBCCCC' } }, { type: 'text', text: 'what is this' }] }
      ],
      tools: [{ name: 't', description: 'd', tier: 'read', sensitive: true, parameters: { type: 'object' } }],
      reasoningEffort: 'high',
      chatTemplateKwargs: { enable_thinking: true }
    }
    const got = await cnt.countRequest(base, request)
    const sent = seen.find((x) => x.url === '/apply-template').body
    check('a request is rendered, then the rendering counted', got.tokens > 0 && seen.map((x) => x.url).join() === '/apply-template,/tokenize' && seen[1].body.add_special === true && seen[1].body.parse_special === true)
    check('the tools go as the turn sends them, without the app\'s own fields', JSON.stringify(sent.tools) === JSON.stringify([{ type: 'function', function: { name: 't', description: 'd', parameters: { type: 'object' } } }]))
    check('the effort and template settings go with it', sent.reasoning_effort === 'high' && sent.chat_template_kwargs.enable_thinking === true)
    check('a picture is never sent to be counted, and is said to be there', !JSON.stringify(sent).includes('AAAABBBB') && got.media === 1 && cnt.totalOf(got) === got.tokens + 1200)
    let failed = false
    await cnt.countRequest(base, { messages: [{ role: 'user', content: 'boom' }] }).catch(() => (failed = true))
    check('a server that refuses is an error to fall back from, not a number', failed)
  } finally {
    stub.close()
  }

  console.log('estimates')
  const prose = 'The quick brown fox jumps over the lazy dog and keeps running. '.repeat(20)
  check('English prose costs about a token in four and a bit characters', Math.abs(est.estimateText(prose) - prose.length / 4.3) / (prose.length / 4.3) < 0.2, `${est.estimateText(prose)} for ${prose.length}`)
  const numbered = Array.from({ length: 60 }, (_, i) => `${String(100 + i).padStart(5)}\t  const value${i} = compute(${i * 7}, "key${i}");`).join('\n')
  check('numbered source costs far more per character than prose', numbered.length / est.estimateText(numbered) < 3.4 && numbered.length / est.estimateText(numbered) > 2.2, `${(numbered.length / est.estimateText(numbered)).toFixed(2)} chars a token`)
  check('Chinese costs more than a token in four characters', est.estimateText('这个函数计算对话的上下文大小。'.repeat(10)) > 140 * 0.4)
  const framed = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello', tool_calls: [{ id: 'c', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } }] }, { role: 'tool', content: 'ok' }]
  check('a request is charged for the template around each message and call', est.estimateRequest(framed) > 6 + 12 + 12 + 19 + 5 && est.estimateRequest(framed, [{ name: 'a', description: 'b', parameters: {} }]) > est.estimateRequest(framed))
  check('pictures in a request are charged at the flat figure', est.estimateRequest([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }, { type: 'text', text: 'hi' }] }]) >= 1200)

  console.log('the prompt state after a compact')
  const state = { system: 's', tools: [{ name: 'read_file' }], announced: [{ messageId: 'u1', facts: {} }, { messageId: 'u11', facts: {} }] }
  const after = ps.afterQuick(state, new Set(['u1']), [{ name: 'recall_search' }, { name: 'recall_read' }])
  check('the recall tools are added once, after the others', after.tools.map((t) => t.name).join() === 'read_file,recall_search,recall_read' && ps.afterQuick(after, new Set(), [{ name: 'recall_search' }]).tools.length === 3)
  check('what a message told the model is forgotten only when that message is no longer sent', after.announced.map((a) => a.messageId).join() === 'u11' && after.system === 's')
  check('a gentle strength tells the model nothing again', ps.afterQuick(state, new Set(), []).announced.length === 2)
  const order = ['u1', 'u5', 'u11', 'u20']
  const richer = { ...state, announced: [{ messageId: 'u1', facts: { date: 'a' } }, { messageId: 'u5', facts: { date: 'b' } }, { messageId: 'u11', facts: { date: 'c' } }] }
  const dropped = ps.afterQuick(richer, new Set(['u1', 'u5']), [])
  const twice = ps.afterQuick(dropped, new Set(['u1', 'u5', 'u11']), [])
  check('what a compact sets aside is kept, across a second compact', dropped.quickDropped.length === 2 && twice.quickDropped.length === 3 && twice.announced.length === 0)
  const back = ps.restoreDropped(twice, order)
  check('taking the compact off puts the announcements back in the order of the messages, so nothing is told twice', back.announced.map((x) => x.messageId + x.facts.date).join() === 'u1a,u5b,u11c' && !('quickDropped' in back))
  check('an announcement of a message that is gone is not put back, and a state with none set aside is returned as it is', ps.restoreDropped(twice, ['u11']).announced.map((x) => x.messageId).join() === 'u11' && ps.restoreDropped(richer, order) === richer)
  check('and it survives being stored', ps.parsePromptState(JSON.stringify(dropped)).quickDropped.length === 2)
  const replanned = ps.afterQuick(ps.restoreDropped(twice, order), new Set(['u1']), [])
  check('planning again from the restored state forgets only what the new strengths leave unsent', replanned.announced.map((x) => x.messageId).join() === 'u5,u11')

  console.log('recall: finding')
  const opts = { visibleFrom: messages.findIndex((m) => m.id === 'a10') + 1 }
  const found = await rc.recallSearch(messages, { query: 'zebra function' }, opts)
  check('matches are listed with ids, turns and one line each', /\[t\d+_4\] turn \d+ · tool run_command npm test \(failed\) · line \d+: TypeError: zebra is not a function/.test(found), found.slice(0, 300))
  check('never the whole result, nor anything still in front of the model', found.length < 3000 && !found.includes('line 300') && !/\[(t|a|u)1[12]/.test(found))
  const natural = await rc.recallSearch(messages, { query: 'why did the parser dropping the quoted commas' }, opts)
  check('a question in plain words still finds it: filler ignored, endings ignored', /\[n\d+\] turn \d+ · assistant/.test(natural.split('\n').find((l) => l.startsWith('[')) ?? '') && !natural.includes('No single earlier item'), natural.slice(0, 260))
  const close = await rc.recallSearch(messages, { query: 'zebra hippopotamus' }, opts)
  check('when no item has every word, the closest are given and said to be only close', /No single earlier item has all of those words/.test(close) && /zebra/.test(close), close.slice(0, 200))
  const none = await rc.recallSearch(messages, { query: 'hippopotamus' }, opts)
  check('no match says what to try next', /No match/.test(none) && /list the turns/.test(none), none)
  const args = await rc.recallSearch(messages, { query: 'marmalade3' }, opts)
  check('what a call was given is searched, not only what it returned', /\[t3_3\] turn 3 · tool edit_file/.test(args), args.slice(0, 200))
  const said = await rc.recallSearch(messages, { query: 'strictMode5', limit: 3 }, opts)
  check("the user's answer to a question is found", /\[t5_q\]/.test(said), said.slice(0, 200))
  const big = await rc.recallSearch(messages, { query: 'zebra', limit: 3 }, opts)
  check('what was said outranks a tool result with the same word', /assistant/.test(big.split('\n')[1] ?? ''), big.slice(0, 200))
  const many = await rc.recallSearch(messages, { query: 'compute', tool: 'read_file', path: 'mod3', limit: 2, context: 1 }, opts)
  check('filters narrow it; other matching lines are counted; context shows neighbours', /turn 3/.test(many) && !/turn 4/.test(many) && /\(\+\d+ more lines\)/.test(many) && />/.test(many), many.slice(0, 300))
  const errors = await rc.recallSearch(messages, { query: 'test', errors_only: true, from_turn: 2, to_turn: 3 }, opts)
  check('errors only, within turns', /2 matches/.test(errors), errors.slice(0, 120))
  const re = await rc.recallSearch(messages, { query: 'value1[0-9]{2} = compute', mode: 'regex', limit: 3 }, opts)
  check('regular expressions work and page', /more: call again with offset 3/.test(re), re.slice(0, 160))
  check('a broken one is explained', /not a valid regular expression/.test(await rc.recallSearch(messages, { query: '(', mode: 'regex' }, opts)))
  const evil = [{ id: 'e1', role: 'user', content: 'a'.repeat(3000) + '!', createdAt: 1 }, { id: 'e2', role: 'assistant', content: 'x', createdAt: 2 }]
  const started = Date.now()
  const slow = await rc.recallSearch(evil, { query: '^(a+)+$', mode: 'regex' }, { visibleFrom: 2 })
  check('a pattern that never finishes is cut off, not waited for', /takes too long/.test(slow) && Date.now() - started < 5000, `${Date.now() - started} ms: ${slow}`)

  console.log('recall: browsing and meaning')
  const toc = await rc.recallSearch(messages, {}, opts)
  check('with no query it lists the turns', /10 earlier turns/.test(toc) && /turn 3: "Question 3: please look into module 3\." · 5 tool calls/.test(toc), toc.slice(0, 300))
  const turn = await rc.recallSearch(messages, { from_turn: 3, to_turn: 3, limit: 20 }, opts)
  check('with a turn and no query, everything in it in order', /8 items, in order/.test(turn) && turn.indexOf('[u3]') < turn.indexOf('[a3]'), turn.slice(0, 200))
  const fake = async (texts) => texts.map((x) => [x.includes('zebra') || x.includes('striped horse') ? 1 : 0, x.includes('compute') ? 1 : 0, 0.1])
  const vectors = new Map()
  const meaning = await rc.recallSearch(messages, { query: 'the striped horse problem', mode: 'meaning', limit: 3 }, { ...opts, embed: fake, vectors })
  check('search by meaning finds what the words do not', /_4\]|\[a\d+\]/.test(meaning.split('\n').find((l) => l.startsWith('[')) ?? ''), meaning.slice(0, 300))
  check('it covers a bounded amount per call and says how much', /Searched by meaning across \d+ of \d+/.test(meaning) || vectors.size > 0, meaning.slice(0, 120))
  const noModel = await rc.recallSearch(messages, { query: 'zebra', mode: 'meaning' }, opts)
  check('with no embedding model it falls back to words and says so', /not available/.test(noModel) && /zebra/.test(noModel))
  check('with nothing compacted it says the conversation is all still there', /still in front of you/.test(await rc.recallSearch(messages, { query: 'zebra' }, { visibleFrom: 0 })))

  console.log('recall: reading')
  const edit = rc.recallRead(messages, { id: 't3_3' }, {})
  check('a call is read with its arguments, then its result', edit.includes('[call] edit_file') && edit.includes('const marmalade3 = splitQuoted(input)') && edit.includes('[result]') && edit.includes('Edited.'), edit.slice(0, 200))
  const part = rc.recallRead(messages, { id: 't3_2', around: 'value150' }, {})
  check('reading gives the lines around what was asked for, numbered', /lines \d+-\d+ of \d+/.test(part) && part.includes('line 151 of file 1'), part.slice(0, 120))
  const range = rc.recallRead(messages, { id: 't3_2', start_line: 10, end_line: 12 }, {})
  check('or a line range, saying how to read on', range.split('\n').length === 5 && range.includes('start_line 13'), range)
  check('a long one is capped', rc.recallRead(messages, { id: 't3_2' }, {}).length < 6600)
  check("a shortened turn's own id reads its first message", String(rc.recallRead(messages, { id: 'u3:end' }, {})).includes('Question 3'))
  const pictures = rc.recallRead(messages, { id: 'u3', images: true }, { sentParts: () => [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }, { type: 'text', text: 'x' }] })
  check('pictures come back when asked for', typeof pictures === 'object' && pictures.media.length === 1)
  check('an unknown id is explained', /Nothing in this conversation has the id/.test(rc.recallRead(messages, { id: 'nope' }, {})))

  console.log('text helpers')
  const outlined = qc.outline('Edited src/main.ts and then ran the tests. Next one. Third sentence here.')
  check('a file name does not end a sentence', outlined === 'Edited src/main.ts and then ran the tests. Next one.', outlined)
  check('nor does a version number', qc.outline('Upgraded to v3.14 and it works. Done. More.').startsWith('Upgraded to v3.14 and it works. Done.'))
  const bar = Array.from({ length: 30 }, (_, i) => `Downloading ${(i + 1) * 100 / 30 | 0}%`).join('\r') + '\r100%, done\n'
  check('a redrawn progress line of a command squeezes to its last state', qc.squeeze(bar, { command: true }).trim() === '100%, done', JSON.stringify(qc.squeeze(bar, { command: true })))
  const crlf = 'first\r\nsecond\r\nthird'
  check('CRLF line endings are only normalised', qc.squeeze(crlf) === 'first\nsecond\nthird', JSON.stringify(qc.squeeze(crlf)))
  const longBar = Array.from({ length: 200 }, (_, i) => `Progress ${i}% of the work so far`).join('\r') + '\rfinal state: done'
  check('a long redrawn line is not cut before its end', qc.squeeze(longBar, { command: true }) === 'final state: done', qc.squeeze(longBar, { command: true }))
  const lone = (s) => !s.isWellFormed()
  const emoji = `${'a'.repeat(299)}😀${'b'.repeat(200)}`
  check('squeeze does not cut an emoji in half', !lone(qc.squeeze(emoji, { command: true })) && qc.squeeze(emoji, { command: true }).startsWith('a'.repeat(299)), qc.squeeze(emoji, { command: true }).slice(290, 310))
  const slices = [qc.safeSlice('x😀y', 0, 2), qc.safeSlice('x😀y', 2), qc.safeSlice('x😀y', -2), qc.safeSlice('x😀y', 0, 3), qc.safeSlice('abc', 1, 2), qc.safeSlice('abc', -2)]
  check('safeSlice leaves no lone surrogate at either end', slices.every((s) => !lone(s)), JSON.stringify(slices))
  check('and behaves like slice otherwise', slices[3] === 'x😀' && slices[4] === 'b' && slices[5] === 'bc' && slices[0] === 'x')
  // ---------------------------------------------------------------- what a shortened conversation says and how it is shaped
  const build = (all, spec, opts) => {
    const v = qc.quickView(all, spec, opts)
    return { view: v, sent: hist.rebuildHistory(v.messages, { preserveReasoning: false, sentContentFor: (id) => (v.dropSent.has(id) ? undefined : qc.withPreface(v, id, undefined)) }) }
  }
  /** What Mistral v0.3 and Gemma 2 style templates enforce, and the other ways a request is malformed. */
  const faults = (msgs) => {
    const out = []
    if (msgs.length && msgs[0].role !== 'user') out.push('first-not-user')
    let open = null
    for (const m of msgs) {
      if (m.role === 'assistant') {
        if (open?.size) out.push('call-without-result')
        open = new Set((m.tool_calls ?? []).map((c) => c.id))
        if (!String(m.content ?? '').trim() && !m.tool_calls?.length) out.push('empty-assistant')
      } else if (m.role === 'tool') {
        if (!open?.has(m.tool_call_id)) out.push('result-without-call')
        else open.delete(m.tool_call_id)
      }
    }
    const spoken = msgs.filter((m) => m.role !== 'tool' && !m.tool_calls?.length && m.role !== 'system')
    if (spoken.some((m, i) => (m.role === 'user') !== (i % 2 === 0))) out.push('alternation-broken')
    return [...new Set(out)]
  }

  console.log('shortening that does not break the conversation')
  const lcg = (seed) => () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
  const transcript = (seed) => {
    const r = lcg(seed)
    const pick = (k) => Math.floor(r() * k)
    const list = []
    let c = 0
    const id = (p) => `${p}${++c}`
    const turns = 3 + pick(3)
    for (let k = 1; k <= turns; k++) {
      const onlyPictures = r() < 0.15
      list.push({ id: id('u'), role: 'user', content: onlyPictures ? '' : `question ${k}`, attachments: onlyPictures ? [{ kind: 'image', name: 'a.png' }] : undefined, createdAt: c })
      const last = k === turns
      if (last && r() < 0.3) break
      for (let s = 0, steps = pick(3); s < steps; s++) {
        list.push(r() < 0.3 ? { id: id('r'), role: 'assistant', content: '', reasoning: 'thinking', createdAt: c } : { id: id('r'), role: 'assistant', content: `remark ${k}.${s}. More.`, createdAt: c })
        for (let p = 0, par = 1 + pick(2); p < par; p++) {
          const t = id('t')
          list.push({ id: t, role: 'tool', content: `result ${t}\n`.repeat(5), toolCalls: [{ id: `c_${t}`, name: ['read_file', 'edit_file', 'run_command'][pick(3)], args: { path: `f${pick(4)}.ts`, command: 'npm test' }, batch: `b${k}_${s}` }], toolResult: { callId: `c_${t}`, content: 'x', ok: r() < 0.8, durationMs: 1 }, createdAt: c })
        }
      }
      if (!(last && r() < 0.3)) list.push({ id: id('a'), role: 'assistant', content: `answer ${k}. Second sentence.`, createdAt: c })
    }
    return list
  }
  let broken = 0
  let views = 0
  let worst = null
  const seenFaults = new Set()
  for (let seed = 1; seed <= 25; seed++) {
    const all = transcript(seed)
    if (all.length < 5 || faults(build(all, null).sent).length) continue
    const last = all.length - 2
    for (let a = 0; a <= last; a++) {
      for (let la = 1; la <= 5; la++) {
        const specs = [{ v: 2, segments: [{ upto: all[a].id, level: la }] }]
        for (let b = a + 1; b <= last; b++) for (let lb = 1; lb <= 5; lb++) specs.push({ v: 2, segments: [{ upto: all[a].id, level: la }, { upto: all[b].id, level: lb }] })
        for (const spec of specs) {
          views++
          const found = faults(build(all, spec).sent)
          if (found.length) {
            broken++
            for (const f of found) seenFaults.add(f)
            if (process.env.SHOW && (!worst || all.length < worst.all.length)) worst = { all, spec, found }
          }
        }
      }
    }
  }
  if (worst) {
    console.log(worst.found, JSON.stringify(worst.spec.segments))
    console.log(worst.all.map((m) => m.id + ':' + m.role + ':' + JSON.stringify(m.content.slice(0, 20)) + (m.toolCalls ? ' b=' + m.toolCalls[0].batch : '')).join('\n'))
    console.log(build(worst.all, worst.spec).sent.map((m) => m.role + (m.tool_calls ? '[calls]' : '') + ':' + JSON.stringify(String(m.content).slice(0, 60))).join('\n'))
  }
  check('every stretch, strength and pair of stretches of many conversations sends a well formed request', views > 3000 && broken === 0, `${broken} of ${views} broken: ${[...seenFaults].join(', ')}`)

  const mid = [
    { id: 'u1', role: 'user', content: 'refactor the parser', createdAt: 0 },
    { id: 'r1', role: 'assistant', content: 'Reading the parser first.', createdAt: 1 },
    tool('t1', 'read_file', { path: 'parser.ts' }, 'one\n'.repeat(30), true, 'b1'),
    tool('t2', 'edit_file', { path: 'parser.ts', old_text: 'a', new_text: 'b' }, 'Edited.', true, 'b1'),
    { id: 'r2', role: 'assistant', content: 'Now the tokenizer.', createdAt: 5 },
    tool('t3', 'read_file', { path: 'tokenizer.ts' }, 'two\n'.repeat(30), false, 'b2'),
    { id: 'a1', role: 'assistant', content: 'Refactored: the parser now uses the tokenizer.', createdAt: 9 },
    { id: 'u2', role: 'user', content: 'thanks, now the lexer', createdAt: 10 },
    { id: 'a2', role: 'assistant', content: 'On it.', createdAt: 11 },
    { id: 'u3', role: 'user', content: 'and the printer', createdAt: 12 },
    { id: 'a3', role: 'assistant', content: 'Done.', createdAt: 13 }
  ]
  const second = build(mid, { v: 2, segments: [{ upto: 't2', level: 2 }, { upto: 'a1', level: 4 }] }).sent
  check('a stretch that begins part way through a turn does not make the user speak in the middle of it', faults(second).length === 0 && second.filter((m) => m.role === 'user').length === 3, JSON.stringify(second.map((m) => m.role)))
  const closing = second.find((m) => m.role === 'assistant' && /Refactored/.test(m.content))
  check('its account is put in front of the answer that closes the turn', !!closing && /^\[Turn 1, shortened\..*tokenizer\.ts/s.test(closing.content) && /failed: read_file tokenizer\.ts/.test(closing.content), closing?.content)
  const stopped = [mid[0], tool('s1', 'read_file', { path: 'a.ts' }, 'x\n'.repeat(9), true, 'b1'), tool('s2', 'read_file', { path: 'b.ts' }, 'y\n'.repeat(9), true, 'b2'), { id: 'su2', role: 'user', content: 'stop, do the lexer', createdAt: 8 }, { id: 'sa2', role: 'assistant', content: 'On it.', createdAt: 9 }, { id: 'su3', role: 'user', content: 'and?', createdAt: 10 }, { id: 'sa3', role: 'assistant', content: 'Yes.', createdAt: 11 }]
  const stoppedView = build(stopped, { v: 2, segments: [{ upto: 's1', level: 4 }, { upto: 's2', level: 4 }] }).sent
  check('a stretch that holds only the tail of a stopped turn ends it, with its account, and the roles still alternate', faults(stoppedView).length === 0 && /^\[Turn 1, shortened\..*\n\n\(This turn ended without a written answer\.\)/s.test(stoppedView.find((m) => m.role === 'assistant' && /ended without/.test(m.content))?.content ?? ''), JSON.stringify(stoppedView.map((m) => m.role)))
  const onlyTools = [mid[0], tool('o1', 'read_file', { path: 'a.ts' }, 'x\n'.repeat(9), true, 'b1'), tool('o2', 'read_file', { path: 'b.ts' }, 'y\n'.repeat(9), true, 'b2'), tool('o3', 'read_file', { path: 'c.ts' }, 'z\n'.repeat(9), true, 'b3'), tool('o4', 'read_file', { path: 'd.ts' }, 'w\n'.repeat(9), true, 'b4'), { id: 'oa', role: 'assistant', content: 'Done.', createdAt: 9 }]
  const throughTurn = build(onlyTools, { v: 2, segments: [{ upto: 'o1', level: 4 }, { upto: 'o2', level: 4 }] }).sent
  check('a stretch that only passes through a turn is shortened a strength gentler, not given a message it cannot place', faults(throughTurn).length === 0 && throughTurn.some((m) => m.role === 'tool' && /left out/.test(m.content)), JSON.stringify(throughTurn.map((m) => m.role)))

  const pictureOnly = [{ id: 'p1', role: 'user', content: '', attachments: [{ kind: 'image', name: 'a.png' }], createdAt: 1 }, { id: 'p2', role: 'assistant', content: 'It is a pelican.', createdAt: 2 }, ...messages.slice(0, 12)]
  for (const lvl of [3, 4, 5]) {
    const shown = qc.quickView(pictureOnly, { v: 2, segments: [{ upto: 'a1', level: lvl }] })
    const first = shown.messages[0]
    check(`a message that is only pictures is still the user speaking at strength ${lvl}, and says they are not shown again`, first.role === 'user' && /Attachments not shown again/.test(first.content) && !first.attachments, JSON.stringify(first))
  }
  check('the view then starts with the opening note', qc.quickView(pictureOnly, { v: 2, segments: [{ upto: 'a1', level: 4 }] }).preface?.id === 'p1')

  const pics = messages.map((m) => (m.id === 'u1' ? { ...m, attachments: [{ kind: 'image', name: 'a.png' }] } : m))
  const shown3 = qc.quickView(pics, { v: 2, segments: [{ upto: 'a10', level: 3 }] })
  check('what is not sent carries no attachments, so nothing counts them', !shown3.messages.find((m) => m.id === 'u1').attachments && shown3.dropSent.has('u1'))

  check('the last message is never inside a stretch, whatever a spec says', qc.standing(messages, { v: 2, segments: [{ upto: messages.at(-1).id, level: 4 }] }).length === 0 && qc.standing(messages, { v: 2, segments: [{ upto: messages.at(-2).id, level: 4 }] }).length === 1 && qc.standing(messages, { v: 2, segments: [{ upto: messages.at(-3).id, level: 4 }] }).length === 1)
  // Rewind and regenerate: the last answer goes, the question is last, and the stretch planned to end just before it must still stand.
  const planned = { v: 2, segments: [{ upto: messages.at(-9).id, level: 3 }, { upto: messages.at(-3).id, level: 5 }] }
  const afterRewind = messages.slice(0, -1)
  const standingAfter = qc.standing(afterRewind, planned)
  check('removing the last answer after a plan keeps every stretch standing', qc.standing(messages, planned).length === 2 && standingAfter.length === 2, JSON.stringify(standingAfter))
  check('and what is sent for it is the stretches and the question, the same as before', build(afterRewind, planned).sent.length < hist.rebuildHistory(afterRewind, { preserveReasoning: false }).length && faults(build(afterRewind, planned).sent).length === 0)
  const rewound = messages.slice(0, 17)
  const atEdit = build(rewound, { v: 2, segments: [{ upto: 'u3', level: 4 }] }).sent
  check('a question rewound to the end of a stretch is sent as the question, not as an account of itself', rewound.at(-1).id === 'u3' && atEdit.at(-1).role === 'user' && atEdit.at(-1).content === rewound.at(-1).content && !atEdit.some((m) => /ended without a written answer/.test(String(m.content))))

  console.log('shortening that says what it does')
  const asked = (answer, question = 'Which file?') => [{ id: 'q1', role: 'user', content: 'go', createdAt: 1 }, tool('qa', 'ask_user', { question }, answer), { id: 'q2', role: 'assistant', content: 'ok', createdAt: 3 }, ...messages.slice(0, 6)]
  const longAnswer = Array.from({ length: 30 }, (_, i) => `requirement ${i}: keep the importer muted`).join('\n')
  const keptAnswer = qc.quickView(asked(longAnswer), { v: 2, segments: [{ upto: 'q2', level: 4 }] }).messages[0].content
  check("the user's answer to a question is kept whole, with its line breaks", keptAnswer.includes(longAnswer) && longAnswer.length > 600)
  const hugeAnswer = 'x'.repeat(9000)
  const cutAnswer = qc.quickView(asked(hugeAnswer), { v: 2, segments: [{ upto: 'q2', level: 4 }] }).messages[0].content
  check('and when it is enormous the cut says how many characters and where to read them', /… \(5000 more characters; recall_read\("qa"\) shows the rest\)/.test(cutAnswer), cutAnswer.slice(3000, 3300))
  const longQuestion = 'Which of the files in the repository should the importer read first? '.repeat(6)
  check('the question put to the user is kept whole too, up to a generous length', qc.quickView(asked('a.ts', longQuestion), { v: 2, segments: [{ upto: 'q2', level: 4 }] }).messages[0].content.includes(longQuestion.trim()))

  const message = `Please look at the logs.\n${'filler line about the build. '.repeat(40)}\nIMPORTANT: do NOT touch the database folder.\n${'more filler about the logs. '.repeat(40)}`
  const talked = (text) => [{ id: 'w1', role: 'user', content: text, createdAt: 1 }, { id: 'w2', role: 'assistant', content: 'Understood. All good.', createdAt: 2 }, ...messages.slice(0, 6)]
  check('what the user wrote is not cut at the hardest strength when it is of ordinary length', message.length > 2000 && message.length < 6000 && qc.quickView(talked(message), { v: 2, segments: [{ upto: 'w2', level: 5 }] }).messages[0].content.includes('do NOT touch the database folder'))
  const pasted = `${'log line 1234567890 warning\n'.repeat(500)}`
  const cutPaste = qc.quickView(talked(pasted), { v: 2, segments: [{ upto: 'w2', level: 5 }] }).messages[0].content
  check('a pasted log beyond that keeps its two ends and says how to read the rest', pasted.length > 6000 && cutPaste.length < 7000 && /characters left out; recall_read\("w1"\) has the whole message\)/.test(cutPaste), cutPaste.slice(4000, 4300))
  check('strength 4 never cuts it', qc.quickView(talked(pasted), { v: 2, segments: [{ upto: 'w2', level: 4 }] }).messages[0].content.includes(pasted))

  const files = Array.from({ length: 20 }, (_, i) => tool(`w${i}`, 'write_file', { path: `src/deep/folder/module${i}.ts`, content: 'x'.repeat(300) }, 'Wrote file.', true, `b${i}`))
  const wrote = [{ id: 'wu', role: 'user', content: 'rewrite everything', createdAt: 1 }, ...files, { id: 'wa', role: 'assistant', content: 'Done.', createdAt: 99 }, ...messages.slice(0, 6)]
  const wroteAccount = qc.quickView(wrote, { v: 2, segments: [{ upto: 'wa', level: 4 }] }).messages[0].content
  check('every file a turn changed is named, however many', Array.from({ length: 20 }, (_, i) => `src/deep/folder/module${i}.ts`).every((p) => wroteAccount.includes(p)), wroteAccount.slice(0, 300))
  const longPath = `src/${'nested/'.repeat(25)}file.ts`
  const longPaths = qc.quickView([{ id: 'lu', role: 'user', content: 'go', createdAt: 1 }, tool('l1', 'edit_file', { path: `${longPath}a` }, 'ok', true, 'b1'), tool('l2', 'edit_file', { path: `${longPath}b` }, 'ok', true, 'b2'), { id: 'la', role: 'assistant', content: 'ok', createdAt: 5 }, ...messages.slice(0, 6)], { v: 2, segments: [{ upto: 'la', level: 4 }] }).messages[0].content
  check('a long path is not cut, and two that share a start are two files', longPaths.includes(`${longPath}a`) && longPaths.includes(`${longPath}b`))
  const manyRemarks = Array.from({ length: 12 }, (_, i) => [{ id: `rm${i}`, role: 'assistant', content: `Remark number ${i} about the thing.`, createdAt: i }, tool(`rt${i}`, 'read_file', { path: `r${i}.ts` }, 'x', true, `rb${i}`)]).flat()
  const remarked = qc.quickView([{ id: 'ru', role: 'user', content: 'go', createdAt: 0 }, ...manyRemarks, { id: 'ra', role: 'assistant', content: 'Done.', createdAt: 99 }, ...messages.slice(0, 6)], { v: 2, segments: [{ upto: 'ra', level: 4 }] }).messages[0].content
  check('the short remarks the model made on the way are all kept', Array.from({ length: 12 }, (_, i) => `Remark number ${i}`).every((r) => remarked.includes(r)))
  const failures = Array.from({ length: 6 }, (_, i) => tool(`f${i}`, 'run_command', { command: `step${i}` }, `error: step ${i} broke\nroot cause: disk ${i} is full`, false, `fb${i}`))
  const failedAccount = qc.quickView([{ id: 'fu', role: 'user', content: 'go', createdAt: 0 }, ...failures, { id: 'fa', role: 'assistant', content: 'Done.', createdAt: 99 }, ...messages.slice(0, 6)], { v: 2, segments: [{ upto: 'fa', level: 4 }] }).messages[0].content
  check('every failure is listed', Array.from({ length: 6 }, (_, i) => `step${i}`).every((s) => failedAccount.includes(`run_command ${s}: error: step`)) && !/and \d+ more/.test(failedAccount), failedAccount)
  const tsc = tool('tsc', 'run_command', { command: 'tsc' }, `Build failed with 1 error\n${Array.from({ length: 30 }, (_, i) => `  checking file ${i}`).join('\n')}\nerror TS2322 (src/a.ts:42): not assignable\nDone in 3s`, false)
  check('a failed result keeps the line that says why, not only its first', /Build failed with 1 error".*TS2322.*Done in 3s/.test(qc.quickView([{ id: 'tu', role: 'user', content: 'go', createdAt: 0 }, tsc, { id: 'tx', role: 'assistant', content: 'ok', createdAt: 5 }, ...messages.slice(0, 6)], { v: 2, segments: [{ upto: 'tx', level: 3 }] }).messages[1].content))
  const rerun = [tool('r1', 'run_command', { command: 'npm test' }, 'FAIL 3 tests\nTypeError: x', false, 'b1'), tool('r2', 'run_command', { command: 'npm test' }, 'PASS', true, 'b2'), ...messages.slice(0, 6)]
  const stale2 = qc.quickView(rerun, { v: 2, segments: [{ upto: 'r2', level: 2 }] }).messages[0].content
  check('an earlier try that failed and was repeated is still said to have failed', /failed \("FAIL 3 tests"\), and the same call was made again later/.test(stale2), stale2)

  console.log('tidying that leaves content as it is')
  const blanky = 'first\n\n\n\nsecond\n// ---\n// ---\n// ---\nthird'
  check('a file or page is not touched beyond colour codes and line ends', qc.squeeze(`\u001b[1m${blanky}\u001b[0m`) === blanky && qc.squeeze('a\r\nb') === 'a\nb')
  check('a command\'s blank runs and repeated lines are collapsed', /\(the line above, 2 more times\)/.test(qc.squeeze(blanky, { command: true })) && !/\n\n\n/.test(qc.squeeze(blanky, { command: true })))
  const minified = `{"data":"${'abc'.repeat(3000)}"}`
  check('an endless line of a file is not cut, one of a command is, with the way to the rest', qc.squeeze(minified) === minified && /characters — recall_read\("x1"\) has the whole line\)/.test(qc.squeeze(minified, { command: true, hint: ' — recall_read("x1") has the whole line' })))
  const rows = Array.from({ length: 20 }, (_, i) => `row ${i},value ${i}`).join('\r')
  check('rows that end in a bare carriage return are rows, not a progress bar', qc.squeeze(rows, { command: true }) === rows && qc.squeeze(rows) === rows)
  const level1 = qc.quickView([{ id: 'x0', role: 'user', content: 'go', createdAt: 0 }, tool('x1', 'read_file', { path: 'a.json' }, minified, true, 'b'), tool('x2', 'run_command', { command: 'dump' }, `${'ok\n'.repeat(6)}${minified}`, true, 'b2'), ...messages.slice(0, 6)], { v: 2, segments: [{ upto: 'x2', level: 1 }] }).messages
  check('at strength 1 a file read stays whole and a command\'s endless line is cut with the way back', level1[1].content === minified && /recall_read\("x2"\) has the whole line/.test(level1[2].content))

  console.log('what is suggested and what is applied')
  const crowded = qc.planQuick(messages, 16384, 5600, { preserveReasoning: true })
  const freed = (o) => crowded.beforeTokens - o.afterTokens
  const bestFreed = Math.max(...crowded.options.map(freed))
  const pick = crowded.options.find((o) => o.level === crowded.recommended)
  check('when the instructions and tools alone are over the target, the hardest is not suggested for a few tokens more', crowded.ok && !crowded.reachesTarget && freed(pick) >= bestFreed * 0.9 && crowded.options.filter((o) => o.level < pick.level).every((o) => freed(o) < bestFreed * 0.9), `suggested ${crowded.recommended}: ${crowded.options.map((o) => `${o.level}:${freed(o)}`).join(' ')}`)
  check('a reachable target still decides it', plan.reachesTarget === true && plan.options.find((o) => o.level === plan.recommended).afterTokens <= plan.targetTokens)
  check('a strength that is no longer offered is not swapped for the suggested one', qc.strengthFor({ options: plan.options.slice(2), recommended: 5 }, 1) === null && qc.strengthFor(plan, 3).level === 3 && qc.strengthFor(plan).level === plan.recommended)
  const stampA = qc.quickStamp(messages, 0, null, false)
  check('a plan is stamped with what it measured, and any change shows', stampA === qc.quickStamp(messages, 0, null, false) && stampA !== qc.quickStamp([...messages, { id: 'new', role: 'user', content: 'hi', createdAt: 1 }], 0, null, false) && stampA !== qc.quickStamp(messages, 0, null, true) && stampA !== qc.quickStamp(messages, 0, plan.options[2].spec, false))
  const stampWith = (p) => qc.quickStamp(messages, 0, null, false, p)
  check('and with the window and cuts it was made for: another window, or another cut, shows', stampWith(plan) === stampWith(plan) && stampWith(plan) !== stampWith({ ...plan, windowTokens: plan.windowTokens * 2 }) && stampWith(plan) !== stampWith({ ...plan, options: plan.options.map((o, i) => (i === 2 ? { ...o, spec: { v: 2, segments: [{ upto: messages[3].id, level: 3 }] } } : o)) }) && stampWith(plan) !== stampA)
  const early = { v: 2, segments: [{ upto: 'a4', level: 1 }] }
  const kept = qc.planQuick(messages, before * 4, 500, { preserveReasoning: true, previous: early })
  const over = qc.planQuick(messages, before * 4, 500, { preserveReasoning: true, previous: null, fresh: true })
  check('starting over shortens what an earlier gentle stretch had left whole', over.ok && over.options.at(-1).afterTokens < kept.options.at(-1).afterTokens && over.options[4].spec.segments.every((s) => s.upto !== 'a4' || s.level === 5), `${over.options?.at(-1)?.afterTokens} vs ${kept.options?.at(-1)?.afterTokens}`)

  console.log('recall: search by meaning follows an edit')
  const wordsOf = (texts) => texts.map((x) => [/zebra/.test(x) ? 1 : 0, /pelican/.test(x) ? 1 : 0, 0.1])
  const edited = [{ id: 'e1', role: 'user', content: 'I like the zebra', createdAt: 1 }, { id: 'e2', role: 'assistant', content: 'Noted.', createdAt: 2 }, { id: 'e3', role: 'user', content: 'ok', createdAt: 3 }]
  const held = new Map()
  const ask = (msgs, query) => rc.recallSearch(msgs, { query, mode: 'meaning', limit: 3 }, { visibleFrom: 2, embed: async (t) => wordsOf(t), vectors: held })
  check('before the edit the old wording finds the message', /\[e1\]/.test(await ask(edited, 'zebra')))
  const rewritten = edited.map((m) => (m.id === 'e1' ? { ...m, content: 'I like the pelican' } : m))
  const afterEdit = await ask(rewritten, 'zebra')
  check('after it the old wording does not, and the new wording does', !/\[e1\]/.test(afterEdit) && /\[e1\]/.test(await ask(rewritten, 'pelican')), afterEdit)
} finally {
  fs.rmSync(work, { recursive: true, force: true })
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
