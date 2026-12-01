import { useEffect, useRef, useState } from 'react'
import { errorMessage, fmtBytes, invoke, on } from '../lib/api'
import { latestOnly } from '../lib/optimistic'
import { isActivateKey, isPlainEnter } from '../lib/keys'
import ConfirmDialog from '../components/ConfirmDialog'
import EmptyState from '../components/EmptyState'
import Icon from '../components/Icon'
import { Toolbar } from '../lib/shell'
import { LockedPanel, ProtectButton } from '../components/Protect'

interface Collection {
  id: string
  name: string
  documents: number
  protected?: boolean
  locked?: boolean
  password?: boolean
}

interface DocumentRecord {
  id: string
  filename: string
  bytes: number
  chunks: number
}

export default function Documents(): JSX.Element {
  const [collections, setCollections] = useState<Collection[]>([])
  const [confirmDeleteCollection, setConfirmDeleteCollection] = useState(false)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [documents, setDocuments] = useState<DocumentRecord[]>([])
  const [newName, setNewName] = useState('')
  const [progress, setProgress] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<{ filename: string; text: string; score: number }[]>([])

  const refresh = async (): Promise<void> => {
    try {
      setCollections(await invoke<Collection[]>('rag:collections'))
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  useEffect(() => {
    void refresh()
    const off = on<{ file?: string; phase: string; error?: string; done?: number; total?: number }>('rag:progress', (p) => {
      if (p.phase === 'done') {
        setProgress(null)
        void refresh()
        if (activeId) void loadDocs(activeId)
      } else if (p.phase === 'failed') {
        setError(`${p.file}: ${p.error}`)
      } else {
        setProgress(
          p.total ? `Embedding ${p.file}… ${p.done ?? 0} of ${p.total} passages` : `Embedding ${p.file}…`
        )
      }
    })
    return off
  }, [activeId])

  /*
   * Which collection is open, readable from a function that started before the user moved on.
   *
   * Adding files can run for minutes and deleting a document is a round trip; both read the list
   * again afterwards with the id they started on, and that must not drag the selection back or put
   * another collection's documents under the one now showing.
   */
  const openRef = useRef<string | null>(null)
  openRef.current = activeId
  const docRequests = useRef(latestOnly())

  // Reads a collection's documents; applies them only if it is still the open one and the latest read.
  const loadDocs = async (collectionId: string): Promise<void> => {
    // A read for a collection that is no longer shown must not take a token: that would make the
    // answer of the read for the one that is shown count as out of date, and drop it.
    if (openRef.current !== collectionId) return
    const token = docRequests.current.next()
    try {
      const docs = await invoke<DocumentRecord[]>('rag:documents', { collectionId })
      if (!docRequests.current.isCurrent(token) || openRef.current !== collectionId) return
      setHits([])
      setDocuments(docs)
    } catch (err) {
      if (!docRequests.current.isCurrent(token) || openRef.current !== collectionId) return
      setDocuments([])
      setError(errorMessage(err))
    }
  }

  // The user picked a collection: show it empty at once rather than under the previous one's list.
  const openCollection = (collectionId: string): void => {
    openRef.current = collectionId
    setActiveId(collectionId)
    setDocuments([])
    setHits([])
    void loadDocs(collectionId)
  }

  // Protected, unlocked or locked: the list says so, and the open collection is read again.
  useEffect(
    () =>
      on<{ kind: string; id: string }>('protect:changed', (d) => {
        if (d.kind !== 'collection') return
        void refresh()
        if (d.id === activeId) void loadDocs(d.id)
      }),
    [activeId]
  )

  const active = collections.find((c) => c.id === activeId)

  const create = async (): Promise<void> => {
    if (!newName.trim()) return
    setError(null)
    try {
      await invoke('rag:create-collection', newName.trim())
      setNewName('')
    } catch (err) {
      // The name stays in the box so it can be corrected rather than typed again.
      setError(errorMessage(err))
    }
    await refresh()
  }

  const removeDocument = async (id: string): Promise<void> => {
    if (!activeId) return
    setError(null)
    try {
      await invoke('rag:delete-document', id)
    } catch (err) {
      setError(errorMessage(err))
    }
    await loadDocs(activeId)
  }

  const deleteCollection = async (): Promise<void> => {
    if (!activeId) return
    setError(null)
    try {
      await invoke('rag:delete-collection', activeId)
      docRequests.current.cancel()
      openRef.current = null
      setActiveId(null)
      setDocuments([])
    } catch (err) {
      setError(errorMessage(err))
    }
    await refresh()
  }

  const addFiles = async (): Promise<void> => {
    if (!activeId) return
    setError(null)
    setProgress('Choosing files…')
    try {
      await invoke('rag:ingest', { collectionId: activeId })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      // These report their own failures, so nothing here can throw past the progress reset.

      setProgress(null)
      await loadDocs(activeId)
      await refresh()
    }
  }

  const search = async (): Promise<void> => {
    if (!query.trim() || !activeId) return
    setError(null)
    const collectionId = activeId
    try {
      const found = await invoke<typeof hits>('rag:retrieve', query, { collectionId })
      // Still the collection the question was asked of?
      if (openRef.current === collectionId) setHits(found)
    } catch (err) {
      if (openRef.current === collectionId) setError(errorMessage(err))
    }
  }

  return (
    <>
      <Toolbar title="Documents" />
      <p className="subtitle">
        Build reusable collections and attach them to any chat, or drop files straight into a conversation for
        one-offs. Everything is embedded locally with the bundled model.
      </p>

      {error && (
        <div className="card bad-card" role="alert">
          <span className="badge bad">error</span> {error}
        </div>
      )}
      {progress && <div className="card note">{progress}</div>}

      <div className="split documents-split">
        <aside className="side-list">
          <div className="row" style={{ marginBottom: 10 }}>
            <input
              type="text"
              aria-label="New collection name"
              placeholder="New collection…"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => isPlainEnter(e) && void create()}
              style={{ flex: 1 }}
            />
            <button
              onClick={() => void create()}
              title="Create collection"
              aria-label="Create collection"
              className="icon-button"
              data-testid="create-collection"
              disabled={!newName.trim()}
            >
              <Icon name="plus" size={15} />
            </button>
          </div>
          {collections.map((c) => (
            <div
              key={c.id}
              className={`side-item ${activeId === c.id ? 'active' : ''}`}
              role="button"
              tabIndex={0}
              aria-current={activeId === c.id ? 'true' : undefined}
              onKeyDown={(e) => {
                if (!isActivateKey(e)) return
                e.preventDefault()
                openCollection(c.id)
              }}
              onClick={() => openCollection(c.id)}
              data-testid="collection-item"
              data-id={c.id}
            >
              <div className="side-item-row">
                {c.protected && (
                  <span className={`side-lock${c.locked ? ' locked' : ''}`} title={c.locked ? 'Locked' : 'Protected'}>
                    <Icon name="lock" size={12} />
                  </span>
                )}
                <span className="truncate">{c.name}</span>
              </div>
              <div className="faint" style={{ fontSize: 10 }}>{c.locked ? 'Locked' : `${c.documents} documents`}</div>
            </div>
          ))}
          {!collections.length && <div className="empty" style={{ fontSize: 12 }}>No collections yet.</div>}
        </aside>

        <div style={{ flex: 1, minWidth: 0 }}>
          {!activeId && (
            <EmptyState
              icon="documents"
              title="No collection selected"
              body="Pick a collection on the left, or create one to start indexing files."
            />
          )}

          {activeId && active?.locked && <LockedPanel kind="collection" id={activeId} password={active.password !== false} />}

          {activeId && !active?.locked && (
            <>
              <div className="row" style={{ marginBottom: 12 }}>
                <button className="primary" onClick={() => void addFiles()}>Add documents…</button>
                <ProtectButton kind="collection" id={activeId} state={active} disabled={!!progress} />
                <button className="danger" onClick={() => setConfirmDeleteCollection(true)} data-testid="delete-collection">
                  Delete collection
                </button>
              </div>

              <div className="list">
                {documents.map((d) => (
                  <div className="card row-card" key={d.id}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div className="truncate">{d.filename}</div>
                      <div className="faint" style={{ fontSize: 11 }}>
                        {fmtBytes(d.bytes)} · {d.chunks} chunks
                      </div>
                    </div>
                    <button
                      className="danger"
                      onClick={() => void removeDocument(d.id)}
                    >
                      Remove
                    </button>
                  </div>
                ))}
                {!documents.length && <div className="empty">No documents in this collection yet.</div>}
              </div>

              {documents.length > 0 && (
                <>
                  <h3 style={{ fontSize: 13, marginTop: 22 }}>Test retrieval</h3>
                  <div className="row" style={{ marginBottom: 10 }}>
                    <input
                      type="text"
                      aria-label="Test retrieval query"
                      placeholder="Ask something to see which chunks come back…"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      onKeyDown={(e) => isPlainEnter(e) && void search()}
                      style={{ flex: 1 }}
                    />
                    <button onClick={() => void search()}>Search</button>
                  </div>
                  {hits.map((h, i) => (
                    <div className="card" key={i}>
                      <div className="row" style={{ justifyContent: 'space-between' }}>
                        <span className="mono" style={{ fontSize: 11 }}>{h.filename}</span>
                        <span className="badge">{h.score.toFixed(3)}</span>
                      </div>
                      <div className="dim" style={{ fontSize: 12, marginTop: 6 }}>{h.text.slice(0, 400)}…</div>
                    </div>
                  ))}
                </>
              )}
            </>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={confirmDeleteCollection}
        danger
        title="Delete this collection?"
        confirmLabel="Delete collection"
        body={
          <p>
            The collection, its documents and every embedding computed for them will be removed. The original
            files on disk are left alone — only what was indexed here is deleted.
          </p>
        }
        onCancel={() => setConfirmDeleteCollection(false)}
        onConfirm={() => {
          setConfirmDeleteCollection(false)
          void deleteCollection()
        }}
      />
    </>
  )
}
