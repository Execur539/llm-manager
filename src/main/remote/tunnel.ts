/**
 * Cloudflare tunnel supervision.
 *
 * Zero-config remote access: `cloudflared tunnel --url http://127.0.0.1:<port>` returns a
 * public HTTPS hostname with TLS terminated by Cloudflare, needs no account, and works behind
 * CGNAT. The URL is parsed out of cloudflared's own stderr, which is where it prints it.
 */

import { spawn, ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { runtimeBinary } from '../runtime/binaries'
import { missingComponentMessage } from '../../shared/vendor'

export interface TunnelState {
  running: boolean
  url: string | null
  error: string | null
}

const URL_RE = /https:\/\/([a-z0-9-]+)\.trycloudflare\.com/gi

/**
 * What cloudflared's output says about the tunnel so far: the public URL, an error, or nothing yet.
 *
 * `api.trycloudflare.com` is Cloudflare's own endpoint that cloudflared calls to ask for a tunnel,
 * and it appears in the log when that call FAILS ("failed to request quick Tunnel: Post
 * "https://api.trycloudflare.com/tunnel": ..."). It matches the same pattern as a real tunnel
 * address, so it is skipped, and the failure line itself is reported as the error.
 */
export function parseTunnelUrl(text: string): { url: string } | { error: string } | null {
  for (const m of text.matchAll(URL_RE)) {
    if (m[1].toLowerCase() !== 'api') return { url: m[0] }
  }
  const failed = /failed to request quick Tunnel[^\r\n]*/i.exec(text)
  if (failed) return { error: failed[0].trim().slice(0, 300) }
  return null
}

class TunnelManager extends EventEmitter {
  private child: ChildProcess | null = null
  private state: TunnelState = { running: false, url: null, error: null }

  get current(): TunnelState {
    return this.state
  }

  private update(patch: Partial<TunnelState>): void {
    this.state = { ...this.state, ...patch }
    this.emit('state', this.state)
  }

  /** Start a quick tunnel to the given local port and resolve once the URL appears. */
  async start(localPort: number): Promise<TunnelState> {
    await this.stop()

    const exe = runtimeBinary('cloudflared')
    const child = spawn(
      exe,
      ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${localPort}`],
      { windowsHide: true }
    )
    this.child = child
    this.update({ running: true, url: null, error: null })

    return new Promise<TunnelState>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        // A tunnel that never produced an address is not left running (cloudflared goes on retrying
        // quietly) and is not reported as running. Released first, so its exit, which this caused,
        // does not overwrite the reason below with an exit code.
        if (this.child === child) this.child = null
        child.kill()
        this.update({ running: false, url: null, error: 'Tunnel did not produce a URL within 60 seconds' })
        reject(new Error(this.state.error as string))
      }, 60000)

      // The banner can arrive split across chunks, so what has come so far is searched, not each piece alone.
      let seen = ''
      const onData = (buf: Buffer): void => {
        const text = buf.toString()
        this.emit('log', text)
        if (settled) return
        seen = (seen + text).slice(-8192)
        const found = parseTunnelUrl(seen)
        if (!found) return
        settled = true
        clearTimeout(timer)
        if ('url' in found) {
          this.update({ url: found.url, running: true, error: null })
          resolve(this.state)
        } else {
          this.update({ running: false, error: found.error })
          reject(new Error(found.error))
          // cloudflared goes on retrying quietly; a tunnel that was never made is not left running.
          child.kill()
        }
      }

      child.stdout?.on('data', onData)
      child.stderr?.on('data', onData)

      child.on('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const message = err.message.includes('ENOENT')
          ? missingComponentMessage('The tunnel program (cloudflared)', 'cloudflared')
          : err.message
        this.update({ running: false, error: message })
        reject(new Error(message))
      })

      child.on('exit', (code) => {
        // Only the tunnel this start made: a newer start() may own a different child by now, and
        // this one's exit must not clear that one's state.
        const message = code ? `cloudflared exited (${code})` : null
        if (this.child === child) {
          this.child = null
          this.update({ running: false, url: null, error: message })
        }
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(new Error(message ?? 'cloudflared exited before producing a URL'))
        }
      })
    })
  }

  async stop(): Promise<void> {
    const child = this.child
    this.child = null
    this.update({ running: false, url: null })
    if (!child) return
    await new Promise<void>((resolve) => {
      // Cleared on a clean exit, so stopping the tunnel does not leave a three-second timer
      // holding the event loop open behind it.
      const giveUp = setTimeout(resolve, 3000)
      child.once('exit', () => {
        clearTimeout(giveUp)
        resolve()
      })
      child.kill()
    })
  }
}

export const tunnel = new TunnelManager()
