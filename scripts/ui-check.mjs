/**
 * Checks the renderer's plain-logic helpers, in plain Node (no app, no windows, no DOM).
 *
 *   node scripts/ui-check.mjs
 *
 * The React components are not rendered here; what is tested is the logic they were changed to
 * call: keyboard predicates, IPC error cleaning, the remote reply reader, the optimistic-setting
 * helper and the stale-result guard.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const R = path.join(ROOT, 'src/renderer/src')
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

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-ui-'))
const entries = { keys: path.join(R, 'lib/keys.ts'), api: path.join(R, 'lib/api.ts'),
  optimistic: path.join(R, 'lib/optimistic.ts'),
  downloads: path.join(R, 'lib/downloads.ts'),
  dragdrop: path.join(R, 'lib/dragdrop.ts'),
  modal: path.join(R, 'lib/useModal.ts'),
  store: path.join(R, 'lib/store.ts')
}
await build({
  entryPoints: entries,
  outdir: work,
  bundle: true,
  platform: 'node',
  format: 'esm',
  logLevel: 'error',
  alias: { '@shared': path.join(ROOT, 'src/shared') }
})

const load = (name) => import(pathToFileURL(path.join(work, `${name}.js`)).href)
const keys = await load('keys')
const api = await load('api')
const opt = await load('optimistic')
const dl = await load('downloads')
const dd = await load('dragdrop')
const modal = await load('modal')

// The store wires itself to `window.api` when it is imported, so the fake has to exist first.
const emitted = {}
globalThis.window = {
  api: { isDesktop: true, invoke: async () => undefined, send: () => undefined, on: (channel, cb) => ((emitted[channel] = cb), () => undefined) }
}
const store = await load('store')

try {
  // ---- keys: Enter-to-send and Enter/Space activation
  console.log('keys')
  check('plain Enter sends', keys.isPlainEnter({ key: 'Enter' }))
  check('Shift+Enter does not', !keys.isPlainEnter({ key: 'Enter', shiftKey: true }))
  check('another key does not', !keys.isPlainEnter({ key: 'a' }))
  check('IME composing (native flag) does not', !keys.isPlainEnter({ key: 'Enter', nativeEvent: { isComposing: true } }))
  check('IME composing (event flag) does not', !keys.isPlainEnter({ key: 'Enter', isComposing: true }))
  check('keyCode 229 does not', !keys.isPlainEnter({ key: 'Enter', keyCode: 229 }))
  check('keyCode 229 on the native event does not', !keys.isPlainEnter({ key: 'Enter', nativeEvent: { keyCode: 229 } }))
  check('a real Enter keyCode sends', keys.isPlainEnter({ key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } }))

  const row = {}
  const inner = {}
  check('Enter on the row activates', keys.isActivateKey({ key: 'Enter', target: row, currentTarget: row }))
  check('Space on the row activates', keys.isActivateKey({ key: ' ', target: row, currentTarget: row }))
  check('Enter inside a nested control does not', !keys.isActivateKey({ key: 'Enter', target: inner, currentTarget: row }))
  check('Tab does not', !keys.isActivateKey({ key: 'Tab', target: row, currentTarget: row }))

  // ---- api: IPC error cleaning and remote replies
  console.log('api')
  check(
    'IPC wrapper stripped',
    api.cleanIpcError("Error invoking remote method 'chat:send': Error: No model loaded") === 'No model loaded'
  )
  check(
    'IPC wrapper stripped with another error class',
    api.cleanIpcError("Error invoking remote method 'x:y': TypeError: bad thing") === 'bad thing'
  )
  check(
    'wrapper without a class stripped',
    api.cleanIpcError("Error invoking remote method 'x:y': plain reason") === 'plain reason'
  )
  check('a plain message is left alone', api.cleanIpcError('Session expired') === 'Session expired')
  check('a message that merely mentions the wrapper is left alone', api.cleanIpcError("see: Error invoking remote method 'a': b") === "see: Error invoking remote method 'a': b")
  check('errorMessage of an Error', api.errorMessage(new Error("Error invoking remote method 'a': Error: boom")) === 'boom')
  check('errorMessage of a string', api.errorMessage('nope') === 'nope')

  const ok = api.readBridgeReply(200, 'application/json; charset=utf-8', '{"result":{"a":1}}')
  check('JSON result read', ok.result?.a === 1 && !ok.error)
  const err = api.readBridgeReply(200, 'application/json', '{"error":"bad"}')
  check('JSON error read', err.error === 'bad')
  const html = api.readBridgeReply(502, 'text/html', '<html>Bad gateway</html>')
  check('HTML reply reported with its status, not a parse error', /HTTP 502/.test(html.error ?? '') && !/Unexpected token/.test(html.error ?? ''))
  const noType = api.readBridgeReply(200, null, '')
  check('missing content type reported', !!noType.error)
  const broken = api.readBridgeReply(200, 'application/json', '{"result":')
  check('truncated JSON reported', /could not be read/.test(broken.error ?? ''))
  console.log('formatters')
  check('119.6 s is 2m 0s, not 1m 60s', api.fmtDuration(119600) === '2m 0s')
  check('59.99 s moves to the minutes form', api.fmtDuration(59990) === '1m 0s')
  check('59.9 s stays in seconds', api.fmtDuration(59900) === '59.9s')
  check('90 s is 1m 30s', api.fmtDuration(90000) === '1m 30s')
  check('sub-second durations in ms', api.fmtDuration(420) === '420ms')
  check('context 32768 is 32K, not 33K', api.fmtContext(32768) === '32K')
  check('context 262144 is 256K', api.fmtContext(262144) === '256K')
  check('context 1048576 is 1M', api.fmtContext(1048576) === '1M')
  check('context 1572864 is 1.5M', api.fmtContext(1572864) === '1.5M')
  check('a small context is plain', api.fmtContext(512) === '512')
  check('token counts share the units', api.fmtTokens(32768) === '32K' && api.fmtTokens(84500) === '82.5K' && api.fmtTokens(900) === '900')

  console.log('dragdrop')
  check('a file drag is recognised', dd.isFileDrag(['text/plain', 'Files']))
  check('dragged text is not a file drag', !dd.isFileDrag(['text/plain']))
  check('no types is not a file drag', !dd.isFileDrag(null) && !dd.isFileDrag(undefined))
  {
    const handlers = {}
    dd.blockStrayFileDrops({ addEventListener: (type, fn) => (handlers[type] = fn) })
    let stopped = 0
    const ev = (types) => ({ dataTransfer: { types }, preventDefault: () => stopped++ })
    handlers.dragover(ev(['Files']))
    handlers.drop(ev(['Files']))
    handlers.drop(ev(['text/plain']))
    check('stray file drag and drop are prevented, other drags are not', stopped === 2 && !!handlers.dragover && !!handlers.drop)
  }

  console.log('modal focus')
  check('Tab from the last control wraps to the first', modal.nextFocusIndex(3, 2, false) === 0)
  check('Shift+Tab from the first control wraps to the last', modal.nextFocusIndex(3, 0, true) === 2)
  check('Tab from outside enters at the first, Shift+Tab at the last', modal.nextFocusIndex(3, -1, false) === 0 && modal.nextFocusIndex(3, -1, true) === 2)
  check('a middle control moves one step', modal.nextFocusIndex(4, 1, false) === 2 && modal.nextFocusIndex(4, 1, true) === 0)
  check('no controls gives no target', modal.nextFocusIndex(0, -1, false) === -1)

  // ---- optimistic settings and the stale-answer guard
  console.log('optimistic')
  {
    const shown = []
    const failures = []
    const okSave = await opt.commitSetting({
      previous: false,
      next: true,
      show: (v) => shown.push(v),
      save: async () => ({ agent: { remoteToolsEnabled: true } }),
      read: (r) => r.agent.remoteToolsEnabled,
      fail: (e) => failures.push(e)
    })
    check('a saved toggle stays on', okSave === true && shown.at(-1) === true && failures.length === 0)

    const shown2 = []
    const failures2 = []
    const badSave = await opt.commitSetting({
      previous: false,
      next: true,
      show: (v) => shown2.push(v),
      save: async () => {
        throw new Error('"agent" must be changed on the desktop app.')
      },
      read: () => true,
      fail: (e) => failures2.push(e.message)
    })
    check('a rejected toggle goes back to its old value', badSave === false && shown2.join() === 'true,false')
    check('and reports why', failures2[0] === '"agent" must be changed on the desktop app.')

    const shown3 = []
    await opt.commitSetting({
      previous: 8080,
      next: 99999,
      show: (v) => shown3.push(v),
      save: async () => ({ port: 65535 }),
      read: (r) => r.port,
      fail: () => {}
    })
    check('the value on screen is the one the save reported', shown3.at(-1) === 65535)

    const guard = opt.latestOnly()
    const first = guard.next()
    const second = guard.next()
    check('an older request is no longer current', !guard.isCurrent(first) && guard.isCurrent(second))
    guard.cancel()
    check('cancel invalidates the one in flight', !guard.isCurrent(second))
  }

  // ---- downloads: a failed row can be dismissed
  console.log('downloads')
  {
    const item = (over) => ({ id: 'a', repo: 'o/r', filename: 'm.gguf', bytesTotal: 100, bytesDone: 10, status: 'failed', error: 'boom', speed: 0, ...over })
    const groups = dl.groupDownloads([item({})])
    check('a queued variant is already in the queue', dl.variantInQueue([item({ status: 'queued' })], 'o/r', ['m.gguf']))
    check('a paused one still is', dl.variantInQueue([item({ status: 'paused' })], 'o/r', ['sub/m.gguf']))
    check('a failed or finished one is not, so it can be retried', !dl.variantInQueue([item({ status: 'failed' })], 'o/r', ['m.gguf']) && !dl.variantInQueue([item({ status: 'done' })], 'o/r', ['m.gguf']))
    check('only the newest entry for a file counts', !dl.variantInQueue([item({ id: 'b', status: 'failed' }), item({ id: 'a', status: 'queued' })], 'o/r', ['m.gguf']))
    check('another repo is not the same variant', !dl.variantInQueue([item({ status: 'queued' })], 'x/y', ['m.gguf']))
    check('a failed download keeps its row', groups.length === 1 && groups[0].status === 'failed')
    check('Cancel acts on a failed entry', groups[0].items.every((d) => dl.DOWNLOAD_ACTIONS.cancel.includes(d.status)))
    check('Resume still acts on a failed entry', dl.DOWNLOAD_ACTIONS.resume.includes('failed'))
    check('Pause acts on an entry that is being verified, where the button is shown', dl.DOWNLOAD_ACTIONS.pause.includes('verifying'))
    check('Cancel does not touch finished entries', !dl.DOWNLOAD_ACTIONS.cancel.includes('done'))
    const split = dl.groupDownloads([
      item({ id: 'p1', filename: 'm-00001-of-00002.gguf', status: 'done' }),
      item({ id: 'p2', filename: 'm-00002-of-00002.gguf', status: 'failed' })
    ])
    check('split model is one row with its parts counted', split.length === 1 && split[0].parts === 2 && split[0].partsDone === 1)
    check('a finished model has no row', dl.groupDownloads([item({ status: 'done' })]).length === 0)
  }

  // ---- store: a turn that has ended leaves no prompt behind
  console.log('store')
  {
    emitted['agent:question']({ id: 'q1', question: 'Which file?', options: [] })
    emitted['agent:permission-request']({ id: 'p1', tool: 'write_file', tier: 'write', args: {}, resolved: 'write x', hardBlocked: false })
    let seen = store.streamSnapshot()
    check('a question and a permission request queue up', seen.questionQueue.length === 1 && seen.permissionQueue.length === 1)
    emitted['agent:done']({ sessionId: 's1' })
    seen = store.streamSnapshot()
    check('the end of the turn clears both queues', seen.questionQueue.length === 0 && seen.permissionQueue.length === 0)
    emitted['agent:question']({ id: 'q2', question: 'Again?', options: ['a'] })
    emitted['agent:permission-request']({ id: 'p2', tool: 'run_command', tier: 'exec', args: {}, resolved: 'run y', hardBlocked: false })
    emitted['agent:error']({ sessionId: 's1', message: 'boom' })
    seen = store.streamSnapshot()
    check('a failed turn clears both queues too', seen.questionQueue.length === 0 && seen.permissionQueue.length === 0)
    check('and records the error', seen.errors.s1 === 'boom')
  }

  // ---- store: unsent text is kept per conversation
  console.log('drafts')
  {
    check('nothing typed reads as empty', store.getDraft('c1') === '')
    store.setDraft('c1', 'half a thought')
    check('a draft is read back for its own conversation only', store.getDraft('c1') === 'half a thought' && store.getDraft('c2') === '')
    store.setDraft('c1', '')
    check('emptying a draft forgets it', store.getDraft('c1') === '')

    store.setDraft(store.DRAFT_CHAT, 'typed before a chat existed')
    store.adoptDraft(store.DRAFT_CHAT, 'c3')
    check('the draft typed before a chat existed moves to the new one', store.getDraft('c3') === 'typed before a chat existed' && store.getDraft(store.DRAFT_CHAT) === '')
    store.setDraft(store.DRAFT_CHAT, 'later words')
    store.adoptDraft(store.DRAFT_CHAT, 'c3')
    check('adopting never overwrites what the chat already holds', store.getDraft('c3') === 'typed before a chat existed')

    check('giving words back fills an empty draft', store.restoreDraft('c4', 'refused text') === 'refused text' && store.getDraft('c4') === 'refused text')
    check('and keeps what was typed since', store.restoreDraft('c4', 'older') === 'refused text')
    store.clearFor('c4')
    check('deleting the conversation drops its draft', store.getDraft('c4') === '')
  }

  // ---- store: an update's progress and failure outlive the page that started it
  console.log('update')
  {
    let release
    let apply = () => new Promise((resolve) => (release = resolve))
    const real = globalThis.window.api.invoke
    globalThis.window.api.invoke = async (channel) => (channel === 'update:apply' ? apply() : undefined)
    const started = store.installUpdate('https://example.test/u.exe', 900)
    check('starting shows progress at once', store.streamSnapshot().updateProgress?.total === 900 && store.streamSnapshot().updateError === null)
    emitted['update:progress']({ done: 300, total: 900 })
    check('progress frames are kept with no page listening', store.streamSnapshot().updateProgress?.done === 300)
    release({ ok: false, message: 'Not enough disk space' })
    await started
    check('a refusal ends the progress and keeps the reason', store.streamSnapshot().updateProgress === null && store.streamSnapshot().updateError === 'Not enough disk space')

    apply = () => Promise.reject(new Error("Error invoking remote method 'update:apply': Error: offline"))
    await store.installUpdate(null, 0)
    check('a rejected call is reported without the IPC wrapper', store.streamSnapshot().updateProgress === null && store.streamSnapshot().updateError === 'offline')
    globalThis.window.api.invoke = real

    // A surface that did not start the install only sees the broadcast frames.
    emitted['update:progress']({ done: 100, total: 900 })
    check('a broadcast progress frame shows with no install started here', store.streamSnapshot().updateProgress?.done === 100)
    emitted['update:failed']({ message: 'Disk full' })
    check('a broadcast failure ends it and keeps the reason', store.streamSnapshot().updateProgress === null && store.streamSnapshot().updateError === 'Disk full')
    store.clearUpdateError()
    check('a new check forgets the failure', store.streamSnapshot().updateError === null)
  }

  // ---- store: a live tool call is for the turn that streams it
  console.log('tool calls')
  {
    emitted['agent:tool-call']({ sessionId: 'tc1', call: { id: 'call-1', name: 'read_file', args: {} } })
    check('a call shows while the turn streams, whichever surface started it', store.streamSnapshot().toolCalls.tc1?.length === 1)
    emitted['agent:done']({ sessionId: 'tc1' })
    check('and is gone when the turn ends, so a deleted message cannot bring it back', (store.streamSnapshot().toolCalls.tc1 ?? []).length === 0)
    emitted['agent:tool-call']({ sessionId: 'tc2', call: { id: 'call-2', name: 'read_file', args: {} } })
    emitted['agent:error']({ sessionId: 'tc2', message: 'boom' })
    check('an error ends them too', (store.streamSnapshot().toolCalls.tc2 ?? []).length === 0)
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true })
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
