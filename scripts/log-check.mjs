/**
 * Checks the log file handling in plain Node: a stream that errors must not end logging for the
 * session, the size is counted in memory rather than by stat-ing the file for every line, and the
 * diagnostics tail reaches back through rotated files.
 *
 *   node scripts/log-check.mjs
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Wait for a condition, bounded. */
async function until(fn, ms = 10000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return true
    await sleep(20)
  }
  return fn()
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'llmm-log-'))
process.env.LLMM_APPDATA_DIR = path.join(work, 'appdata')
const out = path.join(work, 'log.mjs')

await build({
  entryPoints: [path.join(ROOT, 'src/main/log/index.ts')],
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: ['node:sqlite'],
  logLevel: 'error',
  alias: { '@shared': path.join(ROOT, 'src/shared'), electron: path.join(ROOT, 'scripts/electron-stub.mjs') }
})

const { logger, currentLogStreamForTests, readLogTail } = await import(pathToFileURL(out).href)
const logsDir = path.join(process.env.LLMM_APPDATA_DIR, 'logs')
const todays = () => fs.readdirSync(logsDir).filter((f) => /^llmmanager-.*\.log$/.test(f))
const readToday = () => fs.readFileSync(path.join(logsDir, todays()[0]), 'utf8')

// stderr noise from warn/error lines and the error handler is expected; keep it out of the output.
const realStderr = process.stderr.write.bind(process.stderr)
let stderrText = ''
process.stderr.write = (chunk) => {
  stderrText += String(chunk)
  return true
}

try {
  logger.info('test', 'first line')
  await until(() => fs.existsSync(logsDir) && todays().length > 0 && readToday().includes('first line'))
  check('a line reaches the log file', readToday().includes('first line'))

  // A write stream that errors is destroyed; logging must carry on with a fresh one.
  const broken = currentLogStreamForTests()
  check('a stream is open', !!broken)
  broken.destroy(new Error('forced failure'))
  await until(() => stderrText.includes('forced failure'))
  check('the failure is reported on stderr', stderrText.includes('forced failure'))

  logger.info('test', 'after the failure')
  await until(() => readToday().includes('after the failure'))
  check('a line written after the failure is in the file', readToday().includes('after the failure'))
  check('logging moved to a new stream', currentLogStreamForTests() !== broken && !currentLogStreamForTests().destroyed)

  // Tail across files: an older, rotated file supplies what the fresh one does not hold.
  const rotated = path.join(logsDir, `${todays()[0]}.${Date.now()}`)
  fs.writeFileSync(rotated, 'OLDER-ROTATED-LINE\n')
  const old = new Date(Date.now() - 3600_000)
  fs.utimesSync(rotated, old, old)
  const tail = await readLogTail(40000)
  check('the tail holds the newest file', tail.includes('after the failure'))
  check('the tail reaches into the rotated file', tail.includes('OLDER-ROTATED-LINE'))
  check('the older file comes first', tail.indexOf('OLDER-ROTATED-LINE') < tail.indexOf('after the failure'))
  check('the tail is bounded', (await readLogTail(30)).length <= 30)

  // A caught error passed as the extra argument must say why, not write "{}".
  const caught = Object.assign(new Error('boom: disk said no'), { code: 'ENOSPC' })
  logger.warn('test', 'error as extra', caught)
  logger.warn('test', 'error nested', { step: 'save', e: new Error('nested-reason') })
  logger.warn('test', 'error with cause', new Error('outer-reason', { cause: new Error('inner-cause') }))
  const circular = {}
  circular.self = circular
  logger.warn('test', 'circular extra', circular)
  await until(() => readToday().includes('circular extra'))
  const logged = readToday()
  const lineOf = (needle) => logged.split('\n').find((l) => l.includes(needle)) ?? ''
  check('an Error passed as the extra argument logs its message', lineOf('error as extra').includes('boom: disk said no'), lineOf('error as extra'))
  check('and its name and code', lineOf('error as extra').includes('"name":"Error"') && lineOf('error as extra').includes('ENOSPC'))
  check('and the top of its stack', lineOf('error as extra').includes('"stack":"Error: boom'))
  check('an Error inside an object is logged too', lineOf('error nested').includes('nested-reason'), lineOf('error nested'))
  check('an Error cause is logged', lineOf('error with cause').includes('inner-cause'), lineOf('error with cause'))
  check('a circular value still logs, as text', lineOf('circular extra').includes('[object Object]'), lineOf('circular extra'))

  // The date rolling over opens a new file; the previous day's handle must be finished, not leaked.
  const RealDate = Date
  let shiftDays = 0
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + shiftDays * 86_400_000)
      else super(...args)
    }
    static now() {
      return RealDate.now() + shiftDays * 86_400_000
    }
  }
  try {
    const yesterdays = currentLogStreamForTests()
    shiftDays = 2
    logger.info('test', 'after midnight')
    await until(() => todays().length === 2)
    check('a line on the next day goes to a new file', todays().length === 2, todays().join(','))
    check('the previous stream was ended', yesterdays.writableEnded === true)
    check('and the new one is a different stream', currentLogStreamForTests() !== yesterdays && !currentLogStreamForTests().writableEnded)
  } finally {
    globalThis.Date = RealDate
  }
} finally {
  process.stderr.write = realStderr
  currentLogStreamForTests()?.destroy()
  await sleep(50)
  try {
    fs.rmSync(work, { recursive: true, force: true })
  } catch {
    /* a handle still closing; the OS temp folder gets it */
  }
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
