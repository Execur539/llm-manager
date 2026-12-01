/**
 * Two pieces of plumbing both HTTP servers (the OpenAI-compatible API and the remote web UI)
 * need, kept here so they cannot drift apart and so they load without Electron.
 */

import type http from 'node:http'

/**
 * Read a request body, refusing one that is too large.
 *
 * Chunks are collected as Buffers, counted in bytes against the limit, and decoded once at the
 * end. Decoding each chunk on its own (`data += chunk`) split any multi-byte character that
 * straddled a chunk boundary into two replacement characters, and counted string characters
 * rather than bytes, so the limit meant something different for CJK text than for ASCII.
 *
 * Rejecting is not enough on its own: the promise settles but the `data` listener keeps firing,
 * so an oversized upload carried on growing in memory long after the caller had given up on it.
 * The socket is destroyed and the listener detached, which is what makes the limit an actual limit.
 */
export function readBodyLimited(
  req: http.IncomingMessage,
  limitBytes: number,
  tooLarge: () => Error
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bytes = 0
    const onData = (c: Buffer | string): void => {
      const chunk = typeof c === 'string' ? Buffer.from(c, 'utf8') : c
      bytes += chunk.length
      if (bytes > limitBytes) {
        req.off('data', onData)
        chunks.length = 0
        req.destroy()
        reject(tooLarge())
        return
      }
      chunks.push(chunk)
    }
    req.on('data', onData)
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * Stop listening and wait for the server to let go, but never indefinitely.
 *
 * `server.close()` only resolves once every connection has ended. A keep-alive socket, an SSE
 * stream or a streaming completion whose client is still attached keeps it open for as long as
 * the client cares to, so quitting the app or switching remote access off hung on the first
 * browser tab left open. Idle connections are dropped at once; anything still busy gets
 * `graceMs` to finish and is then cut.
 */
export function closeServer(server: http.Server, graceMs = 2000): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false
    const timers: NodeJS.Timeout[] = []
    const finish = (): void => {
      if (settled) return
      settled = true
      for (const t of timers) clearTimeout(t)
      resolve()
    }

    server.close(finish)
    server.closeIdleConnections()
    timers.push(
      setTimeout(() => server.closeAllConnections(), graceMs),
      // Closing the connections makes close() call back almost immediately; this only bounds a
      // server that somehow never does.
      setTimeout(finish, graceMs + 1000)
    )
  })
}
