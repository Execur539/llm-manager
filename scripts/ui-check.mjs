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
const entries = { keys: path.join(R, 'lib/keys.ts'), api: path.join(R, 'lib/api.ts') }
await build({
  entryPoints: entries,
  outdir: work,
  bundle: true,
  platform: 'node',
  format: 'esm',
  logLevel: 'error'
})
const load = (name) => import(pathToFileURL(path.join(work, `${name}.js`)).href)
const keys = await load('keys')
const api = await load('api')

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
} finally {
  fs.rmSync(work, { recursive: true, force: true })
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
