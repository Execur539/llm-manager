import { useEffect, useState } from 'react'
import { errorMessage, invoke, on, fmtDuration } from '../lib/api'
import { commitSetting } from '../lib/optimistic'
import ConfirmDialog from '../components/ConfirmDialog'
import NumberField from '../components/NumberField'
import { Toolbar } from '../lib/shell'

interface ServerStatus {
  running: boolean
  port: number | null
  /** Requests waiting on the one inference slot, including the one in flight. */
  queue?: number
  /** Whether a key exists. Never the key itself — this status is readable remotely. */
  hasApiKey?: boolean
  /** True when network exposure was asked for and refused because no key is set. */
  networkBlocked?: boolean
}

interface RequestEntry {
  id: number
  ts: number
  endpoint: string
  modelId: string | null
  tokensOut: number
  ms: number
  client: string
  status: number
}

/** What the server answers, in the order a client usually meets them. */
const ENDPOINTS: { method: 'GET' | 'POST'; path: string; note?: string }[] = [
  { method: 'GET', path: '/v1/models' },
  { method: 'POST', path: '/v1/chat/completions', note: 'OpenAI, streaming and tools' },
  { method: 'POST', path: '/v1/embeddings' },
  { method: 'POST', path: '/v1/messages', note: 'Anthropic Messages, streaming' },
  { method: 'GET', path: '/health' }
]

/** Copy text, rejecting where there is no clipboard (the remote page over plain http has none). */
function copyText(text: string): Promise<void> {
  return navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject(new Error('no clipboard'))
}

export default function ServerView(): JSX.Element {
  const [status, setStatus] = useState<ServerStatus>({ running: false, port: null })
  const [requests, setRequests] = useState<RequestEntry[]>([])
  /*
   * The key as generated in this session, so it can be read once and copied.
   *
   * Whether a key *exists* comes from the status instead. Nothing used to ask, so the panel said
   * "none set" after every restart and the natural response — press Generate — replaced a key
   * that every configured client was still using.
   */
  const [apiKey, setApiKey] = useState<string | null>(null)
  const [port, setPort] = useState(1234)
  const [jitLoad, setJitLoad] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [keyCopied, setKeyCopied] = useState(false)
  const [confirmReplace, setConfirmReplace] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)

  useEffect(() => {
    void invoke<ServerStatus>('server:status').then(setStatus).catch(() => undefined)
    void invoke<{ server: { port: number; jitLoad: boolean } }>('settings:get')
      .then((s) => {
        setPort(s.server.port)
        setJitLoad(s.server.jitLoad)
      })
      .catch((err: unknown) => setError(errorMessage(err)))

    const tick = (): void => {
      void invoke<RequestEntry[]>('server:requests', 50).then(setRequests).catch(() => undefined)
      // Queue depth and key state move without any event to announce them.
      void invoke<ServerStatus>('server:status').then(setStatus).catch(() => undefined)
    }
    tick()
    const timer = setInterval(tick, 3000)
    const off = on<ServerStatus>('server:status', setStatus)
    return () => {
      clearInterval(timer)
      off()
    }
  }, [])

  const toggle = async (): Promise<void> => {
    setError(null)
    try {
      if (status.running) setStatus(await invoke<ServerStatus>('server:stop'))
      else setStatus(await invoke<ServerStatus>('server:start'))
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  /** One server setting: shown at once, put back with the reason if it is not saved. */
  const saveServerSetting = <K extends 'port' | 'jitLoad'>(
    key: K,
    previous: { port: number; jitLoad: boolean }[K],
    next: { port: number; jitLoad: boolean }[K],
    show: (value: { port: number; jitLoad: boolean }[K]) => void
  ): Promise<boolean> => {
    setError(null)
    return commitSetting({
      previous,
      next,
      show,
      save: async (value) => {
        const s = await invoke<{ server: Record<string, unknown> }>('settings:get')
        return invoke<{ server: { port: number; jitLoad: boolean } }>('settings:patch', {
          server: { ...s.server, [key]: value }
        })
      },
      read: (saved) => saved.server[key],
      fail: (err) => setError(errorMessage(err))
    })
  }

  const generateKey = async (): Promise<void> => {
    try {
      setApiKey(await invoke<string>('server:generate-key'))
      setStatus(await invoke<ServerStatus>('server:status'))
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  const clearKey = async (): Promise<void> => {
    try {
      await invoke('server:clear-key')
      setApiKey(null)
      setStatus(await invoke<ServerStatus>('server:status'))
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  const baseUrl = `http://127.0.0.1:${status.port ?? port}/v1`

  return (
    <>
      <Toolbar title="API server" />
      <p className="subtitle">
        Serves an OpenAI-compatible API, plus an Anthropic Messages endpoint — so Claude-compatible clients can
        use a local model too.
      </p>

      {error && (
        <div role="alert" className="card error-card">
          <span className="badge bad">error</span> {error}
        </div>
      )}

      {/* Whether it is serving, and where, first; then the few things that shape it. */}
      <div className="card server-card">
        <div className="server-head">
          <div className="server-state">
            <span className="sr-only">Status</span>
            <span className={`server-dot${status.running ? ' on' : ''}`} aria-hidden="true" />
            <span className="server-state-text">{status.running ? 'Running' : 'Stopped'}</span>
          </div>
          <button className={status.running ? 'danger' : 'primary'} onClick={() => void toggle()}>
            {status.running ? 'Stop server' : 'Start server'}
          </button>
        </div>
        <div className="server-url">
          <code>{baseUrl}</code>
          <button
            className="ghost tiny"
            onClick={() => {
              void copyText(baseUrl).then(
                () => {
                  setCopied(true)
                  setTimeout(() => setCopied(false), 1500)
                },
                () => setError('Could not copy the address; select it and copy by hand.')
              )
            }}
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>

        <div className="settings-rows">
          <div className="setting-row">
            <div className="setting-text">
              <div className="setting-label">Port</div>
              <div className="setting-hint">Changed while the server is stopped</div>
            </div>
            <div className="setting-control">
              <NumberField
                label="Port"
                value={port}
                min={1}
                max={65534}
                disabled={status.running}
                onCommit={(n) => void saveServerSetting('port', port, n, setPort)}
              />
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-text">
              <div className="setting-label">Auto-load models</div>
              <div className="setting-hint">Load whichever model a request names</div>
            </div>
            <div className="setting-control">
              <input
                type="checkbox"
                checked={jitLoad}
                aria-label="Auto-load models"
                onChange={(e) => void saveServerSetting('jitLoad', jitLoad, e.target.checked, setJitLoad)}
              />
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-text">
              <div className="setting-label">API key</div>
              <div className="setting-hint">
                {apiKey
                  ? 'Copy it now: it is shown once'
                  : status.hasApiKey
                    ? 'Set. Generating a new one replaces it'
                    : 'None set'}
              </div>
            </div>
            <div className="setting-control">
              {apiKey && <code className="server-key">{apiKey}</code>}
              {apiKey && (
                <button
                  className="ghost tiny"
                  onClick={() => {
                    void copyText(apiKey).then(
                      () => {
                        setKeyCopied(true)
                        setTimeout(() => setKeyCopied(false), 1500)
                      },
                      () => setError('Could not copy the key; select it and copy by hand.')
                    )
                  }}
                  data-testid="server-key-copy"
                >
                  {keyCopied ? 'Copied' : 'Copy'}
                </button>
              )}
              <button
                onClick={() => (status.hasApiKey ? setConfirmReplace(true) : void generateKey())}
              >
                {status.hasApiKey ? 'Replace' : 'Generate'}
              </button>
              {(apiKey || status.hasApiKey) && (
                <button className="ghost" onClick={() => setConfirmClear(true)} data-testid="server-key-clear">
                  Clear
                </button>
              )}
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-text">
              <div className="setting-label">Queue</div>
            </div>
            <div className="setting-control">
              <span className="faint">{status.queue ? `${status.queue} waiting` : 'Idle'}</span>
            </div>
          </div>
        </div>

        {status.networkBlocked && (
          <div className="card note server-note">
            Remote access is on, but the API has no key, so it is listening on 127.0.0.1 only rather than publishing an
            unauthenticated endpoint to your network. Generate a key above and restart the server to reach it from
            another machine.
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmReplace}
        title="Replace the API key?"
        body="The current key stops working at once. Every app or script that uses it will be refused until you give it the new key."
        confirmLabel="Replace key"
        danger
        onConfirm={() => {
          setConfirmReplace(false)
          void generateKey()
        }}
        onCancel={() => setConfirmReplace(false)}
      />

      <ConfirmDialog
        open={confirmClear}
        title="Remove the API key?"
        body="With no key, any program on this computer can use the API without presenting one. If network access is on, the server listens on this computer only until a new key is generated."
        confirmLabel="Remove key"
        danger
        onConfirm={() => {
          setConfirmClear(false)
          void clearKey()
        }}
        onCancel={() => setConfirmClear(false)}
      />

      <div className="card">
        <div className="card-title">Endpoints</div>
        <div className="endpoint-list">
          {ENDPOINTS.map((e) => (
            <div className="endpoint" key={e.path}>
              <span className="endpoint-method">{e.method}</span>
              <code className="endpoint-path">{e.path}</code>
              {e.note && <span className="endpoint-note">{e.note}</span>}
            </div>
          ))}
        </div>
      </div>

      <div className="card">
        <div className="card-title">
          Request log
          <span className="card-title-note">Local requests take priority over remote ones</span>
        </div>
        {requests.length === 0 && <div className="empty">No requests yet.</div>}
        {requests.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Endpoint</th>
                  <th>Model</th>
                  <th>Tokens</th>
                  <th>Duration</th>
                  <th>Status</th>
                  <th>Client</th>
                </tr>
              </thead>
              <tbody>
                {requests.map((r) => (
                  <tr key={r.id}>
                    <td className="faint">{new Date(r.ts).toLocaleTimeString()}</td>
                    <td className="mono">{r.endpoint}</td>
                    <td className="truncate" style={{ maxWidth: 180 }}>{r.modelId ?? '—'}</td>
                    <td>{r.tokensOut || '—'}</td>
                    <td>{fmtDuration(r.ms)}</td>
                    <td>
                      {r.status >= 400 ? <span className="badge bad">{r.status}</span> : <span className="faint">{r.status ?? '—'}</span>}
                    </td>
                    <td>
                      <span className={`badge ${r.client === 'local' ? '' : 'warn'}`}>{r.client}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  )
}
