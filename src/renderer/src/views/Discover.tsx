import { useEffect, useRef, useState } from 'react'
import { errorMessage, fmtBytes, invoke, on, fmtRelative } from '../lib/api'
import { isPlainEnter } from '../lib/keys'
import { latestOnly } from '../lib/optimistic'
import { DOWNLOAD_ACTIONS, groupDownloads, variantInQueue, type DownloadGroup, type DownloadItem } from '../lib/downloads'
import Icon from '../components/Icon'
import { Skeleton, Spinner } from '../components/Spinner'
import EmptyState from '../components/EmptyState'
import Meter from '../components/Meter'
import { Toolbar } from '../lib/shell'
import { toast } from '../lib/store'

interface HfModelSummary {
  id: string
  downloads: number
  likes: number
  updatedAt: string
  gated: boolean
}

interface HfFile {
  filename: string
  bytes: number
  quant: string | null
  isMmproj: boolean
  shard: { index: number; total: number } | null
}

interface HfVariant {
  id: string
  label: string
  quant: string | null
  bytes: number
  parts: HfFile[]
  complete: boolean
  missing: number[]
  kind: 'model' | 'mmproj' | 'mtp'
}

/** What a variant's header says about it, read before download. */
interface VariantInfo {
  mtpLayers?: number
  expertCount?: number
  expertUsedCount?: number
}

interface Recommendation {
  variantId: string
  label: string
  reason: string
  predictedContext: number
  fitsFullyOnGpu: boolean
}

/**
 * Compact counts for HuggingFace figures.
 *
 * "6,674,515 downloads" is precise and unreadable; at a glance the only question is the order of
 * magnitude. The exact number stays available as a tooltip.
 */
function fmtCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '—'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`
  return String(n)
}

export default function Discover({ onDownloaded }: { onDownloaded: () => Promise<void> }): JSX.Element {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<HfModelSummary[]>([])
  const [searching, setSearching] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [files, setFiles] = useState<HfFile[]>([])
  /** The file list of the open repo is still being fetched. */
  const [loadingFiles, setLoadingFiles] = useState(false)
  const [variants, setVariants] = useState<HfVariant[]>([])
  const [info, setInfo] = useState<Record<string, VariantInfo | null>>({})
  /** The repo whose headers are being read; a peek for any other one is dropped. */
  const current = useRef<string | null>(null)
  const [recommendation, setRecommendation] = useState<Recommendation | null>(null)
  const [showAll, setShowAll] = useState(false)
  const [downloads, setDownloads] = useState<DownloadItem[]>([])
  const [error, setError] = useState<string | null>(null)

  /** Downloads already seen finished, so a completion is reacted to once rather than forever. */
  const settled = useRef<Set<string>>(new Set())

  useEffect(() => {
    void invoke<DownloadItem[]>('downloads:list').then((list) => {
      setDownloads(list)
      // Anything already done when the view mounts is history, not news.
      for (const d of list) if (d.status === 'done') settled.current.add(d.id)
    }).catch((err: unknown) => setError(errorMessage(err)))

    /*
     * Rescan on a download *becoming* done, not on one *being* done.
     *
     * The queue emits `update` about twice a second while any transfer is running, and finished
     * rows stay in the table indefinitely — so `list.some(d => d.status === 'done')` is true
     * forever once a single model has ever been downloaded. Every tick therefore kicked off a
     * full library scan: a directory walk and a stat of every GGUF, twice a second, for the whole
     * of a twenty-gigabyte download.
     */
    const off = on<DownloadItem[]>('downloads:update', (list) => {
      setDownloads(list)
      const newlyDone = list.filter((d) => d.status === 'done' && !settled.current.has(d.id))
      for (const d of list) {
        if (d.status === 'done') settled.current.add(d.id)
        else settled.current.delete(d.id)
      }
      if (newlyDone.length) void onDownloaded()
    })
    return off
  }, [onDownloaded])

  // Enter starts a search while one is in flight, so only the newest one may show its answer.
  const searches = useRef(latestOnly())

  const search = async (): Promise<void> => {
    if (!query.trim()) return
    const token = searches.current.next()
    setSearching(true)
    setError(null)
    closeRepo()
    try {
      const found = await invoke<HfModelSummary[]>('hf:search', query)
      if (searches.current.isCurrent(token)) setResults(found)
    } catch (err) {
      if (searches.current.isCurrent(token)) setError(errorMessage(err))
    } finally {
      if (searches.current.isCurrent(token)) setSearching(false)
    }
  }

  const openRepo = async (repo: string): Promise<void> => {
    setSelected(repo)
    setFiles([])
    setVariants([])
    setInfo({})
    setRecommendation(null)
    setError(null)
    setShowAll(false)
    current.current = repo
    setLoadingFiles(true)
    try {
      const result = await invoke<{ files: HfFile[]; variants: HfVariant[]; recommendation: Recommendation | null }>(
        'hf:files',
        repo
      )
      // The user went back, or opened another repo, while this was in flight.
      if (current.current !== repo) return
      setFiles(result.files)
      setVariants(result.variants)
      setRecommendation(result.recommendation)
      void peekAll(repo, result.variants.filter((v) => v.kind === 'model' && v.complete))
    } catch (err) {
      if (current.current === repo) setError(errorMessage(err))
    } finally {
      if (current.current === repo) setLoadingFiles(false)
    }
  }

  const closeRepo = (): void => {
    // Whatever is still being fetched for it is no longer wanted.
    current.current = null
    setLoadingFiles(false)
    setSelected(null)
  }

  /*
   * Read each variant's header, three at a time, for the MTP and MoE badges.
   *
   * A range request each, so they are not fired all at once at a repo with a dozen quants, and a
   * repo left mid-way stops being asked about.
   */
  const peekAll = async (repo: string, list: HfVariant[]): Promise<void> => {
    const queue = [...list]
    const worker = async (): Promise<void> => {
      for (let v = queue.shift(); v; v = queue.shift()) {
        if (current.current !== repo) return
        const id = v.id
        const got = await invoke<VariantInfo | null>('hf:variant-info', repo, id).catch(() => null)
        if (current.current !== repo) return
        setInfo((prev) => ({ ...prev, [id]: got }))
      }
    }
    await Promise.all([worker(), worker(), worker()])
  }

  const download = async (variantId: string): Promise<void> => {
    if (!selected) return
    setError(null)
    try {
      await invoke('hf:download', selected, variantId)
      toast('Added to downloads', 'success')
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  /** Already queued, downloading or paused: pressing Download again would fetch it twice. */
  const queued = (variantId: string): boolean => {
    const v = variants.find((x) => x.id === variantId)
    return !!selected && !!v && variantInQueue(downloads, selected, v.parts.map((p) => p.filename))
  }

  // 'verifying' belongs here too: the bytes have arrived but the download is not finished, and
  // dropping the row off the list mid-hash looks like it silently vanished.
  const active = groupDownloads(downloads)
  const modelVariants = variants.filter((v) => v.kind === 'model')
  const companions = variants.filter((v) => v.kind !== 'model')
  const act = (g: DownloadGroup, channel: string, from: readonly string[]): void => {
    for (const d of g.items) {
      if (from.includes(d.status)) {
        void invoke(channel, d.id).catch((err: unknown) => toast(`Could not update the download: ${errorMessage(err)}`, 'error'))
      }
    }
  }

  const statusText = (g: DownloadGroup): string => g.status.charAt(0).toUpperCase() + g.status.slice(1)
  const [selOwner, ...selRest] = (selected ?? '').split('/')

  return (
    <>
      <Toolbar title="Find a model" />

      {/* One field, large: what this page is for. */}
      <div className="discover-search">
        <label className="search-field large">
          <Icon name="search" size={17} />
          <input
            type="text"
            placeholder="e.g. qwen3.8 27b, llama, gemma…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => isPlainEnter(e) && void search()}
            aria-label="Search Hugging Face for a model"
          />
        </label>
        <button className="primary" onClick={() => void search()} disabled={searching} data-testid="search-models">
          {searching ? <Spinner size={13} /> : null}
          {searching ? 'Searching…' : 'Search'}
        </button>
      </div>
      <p className="discover-note">
        Searches Hugging Face for GGUF repositories. Nothing is hardcoded, so a model released today shows up today.
      </p>

      {error && (
        <div role="alert" className="card error-card">
          <span className="badge bad">error</span> {error}
        </div>
      )}

      {active.length > 0 && (
        <section className="page-section">
          <h2 className="section-title">Downloads</h2>
          <div className="card list-group">
            {active.map((g) => {
              const pct = g.bytesTotal > 0 ? (g.bytesDone / g.bytesTotal) * 100 : 0
              return (
                <div className="download-row" key={g.key}>
                  <div className="download-head">
                    <span className="download-name truncate" title={g.label}>
                      {g.label}
                    </span>
                    <span className="download-figures">
                      {fmtBytes(g.bytesDone)} of {fmtBytes(g.bytesTotal)}
                      {g.speed > 0 && ` · ${fmtBytes(g.speed)}/s`}
                    </span>
                  </div>
                  <Meter percent={pct} label={`Download of ${g.label}`} />
                  <div className="download-foot">
                    <span className="download-status">
                      {statusText(g)}
                      {g.parts > 1 && ` · ${g.partsDone} of ${g.parts} parts`}
                    </span>
                    <span className="spacer" />
                    {['downloading', 'queued', 'verifying'].includes(g.status) && (
                      <button className="ghost tiny" onClick={() => act(g, 'downloads:pause', DOWNLOAD_ACTIONS.pause)}>
                        Pause
                      </button>
                    )}
                    {g.items.some((d) => d.status === 'paused' || d.status === 'failed') && (
                      <button className="ghost tiny" onClick={() => act(g, 'downloads:resume', DOWNLOAD_ACTIONS.resume)}>
                        Resume
                      </button>
                    )}
                    <button
                      className="danger subtle tiny"
                      onClick={() => act(g, 'downloads:cancel', DOWNLOAD_ACTIONS.cancel)}
                    >
                      Cancel
                    </button>
                  </div>
                  {g.error && <div className="badge bad model-error">{g.error}</div>}
                </div>
              )
            })}
          </div>
          <p className="section-note">Downloads resume where they stopped, even after the app is closed.</p>
        </section>
      )}

      {!selected && (
        <section className="page-section">
          {results.length > 0 && (
            <div className="card list-group">
              {results.map((r) => {
                const [owner, ...rest] = r.id.split('/')
                const name = rest.join('/') || r.id
                return (
                  <button
                    type="button"
                    className="row-card repo-card"
                    key={r.id}
                    onClick={() => void openRepo(r.id)}
                    title={`Open ${r.id}`}
                  >
                    <div className="repo-main">
                      <div className="truncate repo-name">
                        {rest.length > 0 && <span className="repo-owner">{owner}/</span>}
                        {name}
                      </div>
                      <div className="repo-meta">
                        <span title={`${r.downloads.toLocaleString()} downloads`}>
                          <Icon name="download" size={12} /> {fmtCount(r.downloads)}
                        </span>
                        <span title={`${r.likes.toLocaleString()} likes`}>
                          <Icon name="star" size={12} /> {fmtCount(r.likes)}
                        </span>
                        {r.updatedAt && (
                          <span title={new Date(r.updatedAt).toLocaleString()}>
                            Updated {fmtRelative(new Date(r.updatedAt).getTime())}
                          </span>
                        )}
                      </div>
                    </div>
                    {r.gated && <span className="badge warn">Gated</span>}
                    {/* The whole row opens; without a mark that is not obvious. */}
                    <Icon name="chevron" size={15} className="repo-go" />
                  </button>
                )
              })}
            </div>
          )}
          {searching && !results.length && <Skeleton rows={4} height={58} />}
          {!results.length && !searching && (
            <EmptyState
              icon="search"
              title="Find a model to run"
              body="Search by name or family. Each result opens onto its files, with the one that best fits your graphics cards recommended."
            />
          )}
        </section>
      )}

      {selected && (
        <section className="page-section">
          <div className="repo-head">
            <button className="ghost repo-back" onClick={closeRepo} aria-label="Back to results">
              <Icon name="chevron" size={15} />
              Results
            </button>
            <h2 className="repo-title truncate" title={selected}>
              {selRest.length > 0 && <span className="repo-owner">{selOwner}/</span>}
              {selRest.join('/') || selected}
            </h2>
          </div>

          {recommendation && (
            <div className="card recommend-card">
              <div className="card-title">
                Recommended for your hardware
                <span className={`badge ${recommendation.fitsFullyOnGpu ? 'good' : 'warn'}`}>
                  {recommendation.fitsFullyOnGpu ? 'Fits in VRAM' : 'Uses system RAM'}
                </span>
              </div>
              <div className="recommend-label">{recommendation.label}</div>
              <p className="recommend-reason">{recommendation.reason}</p>
              <button
                className="primary"
                onClick={() => void download(recommendation.variantId)}
                disabled={queued(recommendation.variantId)}
              >
                {queued(recommendation.variantId) ? 'Downloading' : 'Download this one'}
              </button>
            </div>
          )}

          <div className="variants-head">
            <h3 className="section-title">
              All variants <span className="section-count">{modelVariants.length}</span>
            </h3>
            {companions.length > 0 && (
              <label className="check-label">
                <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
                Show projectors and MTP modules
              </label>
            )}
          </div>

          <div className="card list-group">
            {modelVariants.map((v) => {
              const vi = info[v.id]
              return (
                <div className="row-card variant-row" key={v.id} data-testid="variant-row">
                  <div className="variant-main">
                    <div className="variant-title">
                      <span className="variant-name truncate" title={v.id}>
                        {v.label}
                      </span>
                      {(vi?.mtpLayers ?? 0) > 0 && (
                        <span
                          className="badge good"
                          title="Multi-token prediction is built into this file: the model drafts its next few tokens and checks them in the same pass, for faster generation with identical output. Nothing extra to download."
                        >
                          MTP
                        </span>
                      )}
                      {(vi?.expertCount ?? 0) > 0 && (
                        <span
                          className="badge"
                          title="Mixture of experts: only a few experts are read per token, so the rest can live in system RAM when VRAM runs out."
                        >
                          MoE {vi?.expertUsedCount ? `${vi.expertUsedCount}/` : ''}
                          {vi?.expertCount}
                        </span>
                      )}
                      {v.parts.length > 1 && <span className="badge">{v.parts.length} parts</span>}
                      {!v.complete && <span className="badge bad">Incomplete on Hugging Face</span>}
                    </div>
                    <div className="variant-meta">
                      {fmtBytes(v.bytes)}
                      {v.quant && v.quant !== v.label && ` · ${v.quant}`}
                      {!v.complete && ` · part${v.missing.length === 1 ? '' : 's'} ${v.missing.join(', ')} missing`}
                    </div>
                  </div>
                  <button
                    onClick={() => void download(v.id)}
                    disabled={!v.complete || queued(v.id)}
                    title={v.parts.length > 1 ? `Downloads all ${v.parts.length} parts` : undefined}
                  >
                    {queued(v.id) ? 'Downloading' : 'Download'}
                  </button>
                </div>
              )
            })}
            {showAll &&
              companions.map((v) => (
                <div className="row-card variant-row" key={v.id}>
                  <div className="variant-main">
                    <div className="variant-name truncate" title={v.id}>
                      {v.id}
                    </div>
                    <div className="variant-meta">
                      {fmtBytes(v.bytes)} ·{' '}
                      {v.kind === 'mmproj'
                        ? 'vision projector, fetched automatically with a model'
                        : 'separate MTP module: not a standalone model, used automatically with the model it belongs to (CUDA)'}
                    </div>
                  </div>
                  {v.kind === 'mmproj' && (
                    <button onClick={() => void download(v.id)} disabled={queued(v.id)}>
                      {queued(v.id) ? 'Downloading' : 'Download'}
                    </button>
                  )}
                </div>
              ))}
            {loadingFiles && <div className="empty small">Loading files…</div>}
            {!loadingFiles && !files.length && !error && (
              <div className="empty small">No GGUF files in this repository.</div>
            )}
          </div>

          <p className="section-note">
            A model split into parts downloads as one: every part, in one go. Multimodal models need their mmproj
            companion, which is fetched automatically alongside the model.
          </p>
        </section>
      )}
    </>
  )
}
