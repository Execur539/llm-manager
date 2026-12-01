/**
 * Checks the bridge's own guards in plain Node, by bundling the real bridge against a stand-in
 * for Electron and calling its handlers the way the IPC layer and the remote server do.
 *
 *   - A second agent turn is refused while one is being set up or run, before its first await.
 *   - A turn started by a remote caller is offered read-tier tools only, and the next turn started
 *     at the desktop is not left with that restriction.
 *   - A remote caller cannot answer an approval prompt while remote tools are off.
 *   - Relocation acts on the proposal its own check produced, never on one a caller sends.
 *   - A running API server is restarted by a new or cleared key and by a change in whether remote
 *     access reaches it, and only then; protecting a chat drops its plain scratchpad files only.
 *
 * No model is loaded: the turns fail for want of one, which is fine, because what is checked is
 * what the handlers do before and around that failure.
 *
 *   node scripts/bridge-check.mjs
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
const rejects = async (p) => {
  try {
    await p
    return null
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-bridge-'))
const exeBase = path.join(work, 'exe')
fs.mkdirSync(exeBase, { recursive: true })
process.env.LLMM_APPDATA_DIR = path.join(work, 'appdata')
process.env.LLMM_PORTABLE_DIR = exeBase
process.env.LOCALAPPDATA = path.join(work, 'local')

// A stand-in that offers every name the main process imports and does nothing with any of them.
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
  // The bridge, plus the two singletons it uses that the checks below stand in for or fill: the API
  // server (so a restart can be seen without listening on a port) and the scratchpad.
  stdin: {
    contents: `
      export * from './src/main/bridge'
      export { apiServer } from './src/main/api/server'
      export { scratchpad } from './src/main/scratchpad'
      export * as chatRepo from './src/main/chat/repo'`,
    resolveDir: ROOT,
    loader: 'ts'
  },
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  // The browser tool's automation library is never reached by anything under test.
  external: ['node:sqlite', 'playwright-core', 'playwright', 'chromium-bidi', 'chromium-bidi/*'],
  logLevel: 'error',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  alias: { '@shared': path.join(ROOT, 'src/shared'), electron: stub }
})

const bridge = await import(pathToFileURL(out).href)
const { invokeBridge } = bridge
const remote = { remote: true }

const finish = (code) => {
  console.log(`\n${pass} passed, ${fail} failed`)
  try {
    fs.rmSync(work, { recursive: true, force: true })
  } catch {
    /* a handle still open; the OS temp folder gets it */
  }
  process.exit(code)
}

try {
  await invokeBridge('settings:get', [])

  // ---- one agent turn at a time
  const sessionId = (await invokeBridge('chat:create', [{ kind: 'agent', cwd: work }])).id

  const first = invokeBridge('agent:run', [sessionId, 'hello'])
  const second = invokeBridge('agent:run', [sessionId, 'hello again'])
  const secondError = await rejects(second)
  check('a second agent:run is refused while the first is claimed', /busy/i.test(secondError ?? ''), String(secondError))
  const continueError = await rejects(invokeBridge('agent:continue', [sessionId]))
  check('agent:continue is refused too', /busy/i.test(continueError ?? ''), String(continueError))
  const rewindError = await rejects(invokeBridge('agent:rewind', [sessionId, 'x']))
  check('agent:rewind is refused too', /busy/i.test(rewindError ?? ''), String(rewindError))
  await rejects(first)
  const third = await rejects(invokeBridge('agent:continue', [sessionId]))
  check('the claim is released when the first turn fails', !/busy/i.test(third ?? ''), String(third))

  // ---- a remote-origin turn sees read-tier tools only
  const everyTier = async () => ((await invokeBridge('agent:tools', [])) ?? []).map((t) => t.tier)
  const desktopTiers = await everyTier()
  check('the desktop is offered more than read-tier tools', desktopTiers.some((t) => t !== 'read'), desktopTiers.join(','))

  const remoteRun = invokeBridge('agent:run', [sessionId, 'from the browser'], remote)
  const duringTiers = await everyTier()
  check('while a remote turn runs, only read-tier tools are offered', duringTiers.length > 0 && duringTiers.every((t) => t === 'read'), duringTiers.join(','))
  await rejects(remoteRun)
  const afterTiers = await everyTier()
  check('the restriction ends with the remote turn', afterTiers.some((t) => t !== 'read'), afterTiers.join(','))

  const desktopRun = invokeBridge('agent:run', [sessionId, 'from the desktop'])
  const desktopDuring = await everyTier()
  check('a desktop turn is not restricted', desktopDuring.some((t) => t !== 'read'), desktopDuring.join(','))
  await rejects(desktopRun)

  // ---- approving tool use from a remote caller
  const refused = await rejects(invokeBridge('agent:permission-response', ['x', 'allow'], remote))
  check('a remote approval is refused while remote tools are off', !!refused, 'accepted')
  check('the desktop can answer', (await rejects(invokeBridge('agent:permission-response', ['x', 'deny']))) === null)
  const settings = await invokeBridge('settings:get', [])

  // ---- rewinding restores or deletes files on this machine, so it needs the same grant as a write tool
  const remoteRewind = await rejects(invokeBridge('agent:rewind', [sessionId, 'no-such-checkpoint'], remote))
  check('a remote rewind is refused while remote tools are off', /turned off/.test(remoteRewind ?? ''), String(remoteRewind))
  const afterRefusal = await rejects(invokeBridge('agent:continue', [sessionId]))
  check('the turn claim is released after that refusal', !/busy/i.test(afterRefusal ?? ''), String(afterRefusal))

  await invokeBridge('settings:patch', [{ agent: { ...settings.agent, remoteToolsEnabled: true } }])
  const remoteRewindOn = await rejects(invokeBridge('agent:rewind', [sessionId, 'no-such-checkpoint'], remote))
  check('a remote rewind passes the gate once remote tools are on', !/turned off/.test(remoteRewindOn ?? ''), String(remoteRewindOn))
  check('a remote approval is accepted once remote tools are on', (await rejects(invokeBridge('agent:permission-response', ['x', 'deny'], remote))) === null)

  // ---- the library: the user's stars survive raw scan output, and a shared projector outlives one quant
  const record = (id, file, projector) => ({
    id, filename: path.basename(file), path: file, bytes: 1, favourite: false, lastUsedAt: null, tags: [], caps: projector ? { mmprojPath: projector } : {}
  })
  await invokeBridge('library:set-favourite', ['starred-model', true])
  bridge.setLibrary([record('starred-model', path.join(work, 'x.gguf')), record('plain-model', path.join(work, 'y.gguf'))])
  const lib = bridge.getLibrary()
  check('a record handed to setLibrary carries its favourite', lib.find((m) => m.id === 'starred-model')?.favourite === true)
  check('an unstarred one stays unstarred', lib.find((m) => m.id === 'plain-model')?.favourite === false)

  const shared = path.join(work, 'mmproj-shared.gguf')
  const quantA = path.join(work, 'repo-Q4.gguf')
  const quantB = path.join(work, 'repo-Q8.gguf')
  for (const f of [shared, quantA, quantB]) fs.writeFileSync(f, 'x')
  bridge.setLibrary([record('qa', quantA, shared), record('qb', quantB, shared)])
  await invokeBridge('library:delete-model', ['qa'])
  check('deleting one quant removes its weights', !fs.existsSync(quantA))
  check('and leaves the projector the other quant still uses', fs.existsSync(shared))
  await invokeBridge('library:delete-model', ['qb'])
  check('deleting the last user of a projector removes it too', !fs.existsSync(shared))

  // ---- source-level: a reply cannot be deleted from under itself, and no emit goes to a channel nobody hears
  // (a turn cannot be held mid-reply here without a model, so the guard's position is read from the source)
  const bridgeSource = fs.readFileSync(path.join(ROOT, 'src/main/bridge.ts'), 'utf8')
  const deleteAt = bridgeSource.indexOf("'chat:delete': async (id: string) => {")
  const guardAt = bridgeSource.indexOf("refuseWhileBusy({ kind: 'chat', id })", deleteAt)
  const deletesAt = bridgeSource.indexOf('chats.deleteChat(id)', deleteAt)
  check('chat:delete refuses while a reply is running, before it deletes anything', deleteAt > 0 && guardAt > deleteAt && guardAt < deletesAt)
  check('import progress is not emitted on a channel nothing listens to', !bridgeSource.includes('import-progress'))

  // ---- the API server restarts only when what it started with has changed
  const api = bridge.apiServer
  let apiRunning = false
  let apiExposed = false
  const starts = []
  Object.defineProperty(api, 'running', { get: () => apiRunning, configurable: true })
  Object.defineProperty(api, 'exposeRequested', { get: () => apiExposed, configurable: true })
  api.start = async (opts) => {
    starts.push(opts)
    apiRunning = true
    apiExposed = opts.exposeToNetwork
    return 4321
  }
  api.stop = async () => {
    apiRunning = false
  }

  const generated = await invokeBridge('server:generate-key', [])
  check('generating a key while the server is stopped does not start it', starts.length === 0 && !apiRunning)
  await invokeBridge('server:clear-key', [])
  check('nor does clearing it', starts.length === 0 && !apiRunning)

  await invokeBridge('server:start', [])
  check('starting passes an embedder to the server', starts.length === 1 && typeof starts[0].embed === 'function', String(starts.length))
  const regenerated = await invokeBridge('server:generate-key', [])
  check('generating a key while it runs restarts it with the new key', starts.length === 2 && starts[1].apiKey === regenerated && regenerated !== generated, JSON.stringify({ n: starts.length, same: starts[1]?.apiKey === regenerated }))
  check('and the restart still carries the embedder', typeof starts[1].embed === 'function')
  await invokeBridge('server:clear-key', [])
  check('clearing the key while it runs restarts it with no key', starts.length === 3 && !starts[2].apiKey, JSON.stringify(starts[2]?.apiKey))
  await invokeBridge('server:stop', [])
  check('stopping leaves it stopped', !apiRunning)

  // refreshApiExposure runs when remote access is turned off; nothing is listening beyond this computer then.
  const before = starts.length
  await invokeBridge('remote:disable', [])
  check('remote access turning off with the server stopped starts nothing', starts.length === before)
  await invokeBridge('server:start', [])
  const afterStart = starts.length
  await invokeBridge('remote:disable', [])
  check('with the server already loopback-only, a change that leaves it so does not restart it (a streaming reply is not cut)', starts.length === afterStart, `${starts.length} vs ${afterStart}`)
  apiExposed = true // as if it had been started while remote access reached it
  await invokeBridge('remote:disable', [])
  check('with it listening beyond this computer and remote access gone, it is restarted once', starts.length === afterStart + 1 && apiExposed === false, `${starts.length} vs ${afterStart}, exposed ${apiExposed}`)
  await invokeBridge('server:stop', [])

  // ---- protecting a chat drops its plain scratchpad files and keeps what is held in memory
  const sp = bridge.scratchpad
  const { Readable } = await import('node:stream')
  const padChat = (await invokeBridge('chat:create', [{ kind: 'chat' }])).id
  const padSettings = await invokeBridge('settings:get', [])
  const padFolder = path.join(work, 'scratch-folder')
  fs.mkdirSync(padFolder, { recursive: true })
  await sp.add(padChat, 'notes.txt', Readable.from([Buffer.from('held in memory')]), 'text')
  await invokeBridge('settings:patch', [{ scratchpad: { ...padSettings.scratchpad, location: 'folder', folder: padFolder } }])
  await sp.add(padChat, 'clip.txt', Readable.from([Buffer.from('written to disk')]), 'text')
  const diskPath = sp.list(padChat).find((i) => i.name === 'clip.txt')?.where
  check('the check starts with one file on disk and one in memory', !!diskPath && diskPath !== 'memory' && fs.existsSync(diskPath) && sp.list(padChat).find((i) => i.name === 'notes.txt')?.where === 'memory', JSON.stringify(sp.list(padChat)))
  await invokeBridge('protect:on', ['chat', padChat, 'a long enough password'])
  const left = sp.list(padChat)
  check('protecting the chat removes the plain file from disk', !fs.existsSync(diskPath) && !left.some((i) => i.name === 'clip.txt'), JSON.stringify(left))
  check('and keeps what the model holds in memory', left.length === 1 && left[0].name === 'notes.txt' && left[0].where === 'memory', JSON.stringify(left))
  await invokeBridge('settings:patch', [{ scratchpad: padSettings.scratchpad }])

  // ---- a compaction is claimed from its first line to its last, and a message from its first line
  const claimChat = (await invokeBridge('chat:create', [{ kind: 'chat' }])).id
  const claimKey = `chat:${claimChat}`
  const otherChat = (await invokeBridge('chat:create', [{ kind: 'chat' }])).id
  // Every call is made in the same tick: with no model the compaction ends at its first await, so nothing may be awaited in between.
  const applying = invokeBridge('compact:quick', [claimKey, 3])
  const sentTry = rejects(invokeBridge('chat:send', [claimChat, 'hello']))
  const turnTry = rejects(invokeBridge('agent:run', [sessionId, 'hello']))
  const secondTry = invokeBridge('compact:quick', [claimKey, 3])
  const previewTry = invokeBridge('compact:preview', [claimKey])
  const otherTry = rejects(invokeBridge('chat:send', [otherChat, 'hello']))
  const sentDuring = await sentTry
  check('a message is refused while a compaction is being applied', /compacted/i.test(sentDuring ?? ''), String(sentDuring))
  // A compaction can run for minutes (a summary, in passes): it holds its own conversation, not every one.
  const otherDuring = await otherTry
  check('a message to another conversation is not refused by it', !/compacted/i.test(otherDuring ?? ''), String(otherDuring))
  const turnDuring = await turnTry
  check('an agent turn is refused, the shared agent being what a compaction reads and changes', /compacted/i.test(turnDuring ?? ''), String(turnDuring))
  const secondCompact = await secondTry
  check('and a second compaction', secondCompact.ok === false && /compacted/i.test(secondCompact.message), JSON.stringify(secondCompact))
  const previewDuring = await previewTry
  check('and a preview, so that what it measures is not changed under it', previewDuring.ok === false && /compacted/i.test(previewDuring.message), JSON.stringify(previewDuring))
  const applied = await applying
  check('with no model loaded it says so, and the claim is released', /Load a model/.test(applied.message ?? '') && !/compacted/i.test((await rejects(invokeBridge('agent:run', [sessionId, 'hello']))) ?? ''), JSON.stringify(applied))

  const sending = invokeBridge('chat:send', [claimChat, 'hello'])
  const quickTry = invokeBridge('compact:quick', [claimKey, 3])
  const previewBusyTry = invokeBridge('compact:preview', [claimKey])
  const summaryTry = invokeBridge('chat:compact', [claimChat])
  const compactDuringSend = await quickTry
  check('a compaction is refused while a message is being sent, before it is in flight', compactDuringSend.ok === false && /still being written/.test(compactDuringSend.message), JSON.stringify(compactDuringSend))
  check('so is a preview', /still being written/.test((await previewBusyTry).message ?? ''))
  check('and the summary compaction', /still being written/.test((await summaryTry).message ?? ''))
  await rejects(sending)
  check('the claim ends with the message', /Load a model/.test((await invokeBridge('compact:preview', [claimKey])).message ?? ''))

  // ---- a quick compact can be taken off
  const rmChat = (await invokeBridge('chat:create', [{ kind: 'chat' }])).id
  bridge.chatRepo.setQuick(rmChat, { v: 2, segments: [{ upto: 'm1', level: 2 }] })
  const removed = await invokeBridge('compact:remove-quick', [`chat:${rmChat}`])
  check('a quick compact is removed, and the conversation is sent whole again', removed.ok === true && bridge.chatRepo.getQuick(rmChat) === null, JSON.stringify(removed))
  const removedTwice = await invokeBridge('compact:remove-quick', [`chat:${rmChat}`])
  check('with none standing it says so', removedTwice.ok === false && /no quick compact/.test(removedTwice.message), JSON.stringify(removedTwice))

  // ---- relocation moves only what its own check found
  const victim = path.join(work, 'victim')
  const oldModels = path.join(work, 'old-models')
  fs.mkdirSync(victim, { recursive: true })
  fs.mkdirSync(oldModels, { recursive: true })
  fs.writeFileSync(path.join(victim, 'precious.txt'), 'keep me')
  fs.writeFileSync(path.join(oldModels, 'model.gguf'), 'weights')
  const forged = { from: victim, to: path.join(work, 'elsewhere'), appDir: exeBase, totalBytes: 7, fileCount: 1, sameVolume: true }

  const noPending = await rejects(invokeBridge('relocation:move', [forged], remote))
  check('a forged move with nothing pending is rejected', !!noPending, 'accepted')
  check('and the folder it named is untouched', fs.existsSync(path.join(victim, 'precious.txt')))
  const keepForged = await rejects(invokeBridge('relocation:keep', [victim]))
  check('keeping an arbitrary path is rejected', !!keepForged, 'accepted')

  fs.mkdirSync(process.env.LLMM_APPDATA_DIR, { recursive: true })
  fs.writeFileSync(
    path.join(process.env.LLMM_APPDATA_DIR, 'models-path.json'),
    JSON.stringify({ modelsDir: oldModels, exeDir: path.join(work, 'gone'), updatedAt: 1 })
  )
  const proposal = await invokeBridge('relocation:check', [])
  check('the check proposes moving the old models folder', proposal?.from === oldModels, JSON.stringify(proposal))
  const keepOther = await rejects(invokeBridge('relocation:keep', [victim]))
  check('keeping a path other than the proposal is still rejected', !!keepOther, 'accepted')

  await invokeBridge('relocation:move', [forged])
  check('a forged proposal handed to the move is ignored', fs.existsSync(path.join(victim, 'precious.txt')))
  check('the real proposal was carried out', fs.existsSync(path.join(proposal.to, 'model.gguf')) && !fs.existsSync(oldModels))

  finish(fail ? 1 : 0)
} catch (err) {
  console.log(`  FAIL  unexpected error: ${err instanceof Error ? err.stack : err}`)
  fail++
  finish(1)
}
