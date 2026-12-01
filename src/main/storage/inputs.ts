/**
 * Checks on values that arrive over the bridge from the window, the API server or a remote
 * browser and then become a path, a SQL bound or a stored string.
 *
 * Pure and Electron-free so they can be tested in plain Node.
 */

/** A filename extension that is safe to put on a file the app creates, or `bin` when it is not. */
export function safeExtension(name: unknown): string {
  const raw = String(name ?? '')
  const dot = raw.lastIndexOf('.')
  const ext = dot >= 0 ? raw.slice(dot + 1) : ''
  // Letters and digits only: a colon would name an NTFS alternate data stream, and anything else
  // is either illegal in a Windows filename or not an extension at all.
  return /^[A-Za-z0-9]{1,10}$/.test(ext) ? ext : 'bin'
}

/**
 * A HuggingFace "owner/name" repo id, or null when it is anything else.
 *
 * The id becomes a folder name under the models folder, so dot segments and separators of any
 * kind are refused outright.
 */
export function validHfRepo(repo: unknown): string | null {
  if (typeof repo !== 'string') return null
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return null
  if (repo.split('/').some((part) => /^\.+$/.test(part))) return null
  return repo
}

/** The folder name a repo downloads into: every slash flattened, never nested. */
export function repoFolderName(repo: string): string {
  return repo.replace(/\//g, '__')
}

/** A row count for a LIMIT clause: a whole number from 1 to `max`, `fallback` when unusable. */
export function clampLimit(value: unknown, fallback = 100, max = 1000): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(1, Math.floor(n)))
}

/** A model tag, trimmed, or null when it is not a non-empty string of at most `max` characters. */
export function cleanTag(tag: unknown, max = 64): string | null {
  if (typeof tag !== 'string') return null
  const t = tag.trim()
  return t.length > 0 && t.length <= max ? t : null
}

/**
 * Whether a URL may be handed to the operating system to open.
 *
 * Only web links: file:, javascript: and the custom protocols a registered application handles
 * can all run something, which a link in model output or a rendered page must not be able to ask for.
 */
export function isSafeExternalUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false
  try {
    const u = new URL(url)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Whether `url` is the app's own page, so the window may stay on it.
 *
 * `appUrl` is what the window was loaded with: the packaged index.html (a file: URL) or the dev
 * server's address. A dev server is matched by origin, the packaged page by exact path, so a
 * link, a redirect or a dropped file cannot take the window to another file or site. A fragment
 * or query on the app's own page is fine.
 */
export function isAppUrl(url: unknown, appUrl: string): boolean {
  if (typeof url !== 'string') return false
  try {
    const target = new URL(url)
    const app = new URL(appUrl)
    if (app.protocol === 'file:') {
      return target.protocol === 'file:' && target.pathname === app.pathname
    }
    return target.origin === app.origin
  } catch {
    return false
  }
}
