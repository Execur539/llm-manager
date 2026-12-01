import { useEffect, useRef, useState } from 'react'
import type { AgentMessage } from '@shared/types'
import { continuedMessage } from '@shared/continuation'
import { errorMessage, invoke, on, toolImageUrl } from '../lib/api'
import { commitSetting } from '../lib/optimistic'
import { isPlainEnter } from '../lib/keys'
import {
  select,
  setRunning,
  takePending,
  useStream,
  clearFor,
  clearNotice,
  clearQuestions,
  setReasoning,
  adoptReasoning,
  seedContext,
  toast,
  streamSnapshot,
  getDraft,
  setDraft,
  adoptDraft,
  restoreDraft,
  DRAFT_AGENT
} from '../lib/store'
import type { LoadedModel } from '../App'
import ConversationList, { type ChatSummary } from '../components/ConversationList'
import Icon from '../components/Icon'
import Markdown from '../components/Markdown'
import MessageRow from '../components/MessageRow'
import MessageActions from '../components/MessageActions'
import MessageEditor from '../components/MessageEditor'
import MessageMedia, { stripAttachmentLine } from '../components/MessageMedia'
import ThinkingBlock from '../components/ThinkingBlock'
import UltraSamples from '../components/UltraSamples'
import RailToggle from '../components/RailToggle'
import { Toolbar } from '../lib/shell'
import ReasoningControl, { sendableChoice } from '../components/ReasoningControl'
import { AttachmentBar, DropZone, useAttachments } from '../components/Attachments'
import { Spinner } from '../components/Spinner'
import PromptProgress from '../components/PromptProgress'
import MediaStage from '../components/MediaStage'
import ContextMeter from '../components/ContextMeter'
import CompactingNotice from '../components/CompactingNotice'
import { SaveStateButton, saveMarks, useSaveCoverage, withSavePoint, type SaveMark } from '../components/SaveState'
import { LockedPanel, ProtectButton } from '../components/Protect'
import CompactMenu from '../components/CompactMenu'
import PendingToolCall from '../components/PendingToolCall'
import ToolCard from '../components/ToolCard'
import JumpToLatest from '../components/JumpToLatest'
import { useStickToBottom } from '../lib/useStickToBottom'
import EmptyState from '../components/EmptyState'
import ParametersPanel, { ParamsToggle, useParamsPanel } from '../components/ParametersPanel'

/** A finished reply, with the point a save stopped in it marked, when it stopped part way. */
function SavedReply({
  mark,
  content,
  reasoning
}: {
  mark: SaveMark | undefined
  content: string
  reasoning?: string
}): JSX.Element {
  const shown = withSavePoint(mark, content, reasoning)
  return (
    <>
      {shown.reasoning && <ThinkingBlock text={shown.reasoning} />}
      {/* A turn can be reasoning only — the model thought, then called a tool
          without a word of prose. Rendering an empty body leaves a stray gap. */}
      {shown.content && <Markdown source={shown.content} />}
    </>
  )
}

/**
 * An answer being continued, drawn with what has arrived so far folded in.
 *
 * Folded exactly as the main process folds it (see continuedMessage), so nothing moves when the
 * finished copy replaces this one. A message stopped mid-thought resumes inside its thinking block,
 * which stays live until the answer starts.
 */
function ContinuingMessage({
  message,
  partial,
  reasoning,
  progress,
  writingCall = false
}: {
  message: AgentMessage
  partial: string
  reasoning: string
  progress: Parameters<typeof PromptProgress>[0] | null
  /** The continuation went on to a tool call, which ends the thinking. */
  writingCall?: boolean
}): JSX.Element {
  const grown = continuedMessage(message, partial, reasoning)
  const insideThinking = !message.content && !!message.reasoning
  return (
    <>
      {grown.reasoning && (
        <ThinkingBlock
          text={grown.reasoning}
          streaming={insideThinking || !!reasoning}
          answerStarted={!!grown.content || writingCall}
        />
      )}
      <div className="continuing" data-testid="continuing-message">
        <Markdown source={grown.content} caret />
      </div>
      {progress && !partial && !reasoning && <PromptProgress {...progress} />}
    </>
  )
}

export default function AgentView({ loaded }: { loaded: LoadedModel | null }): JSX.Element {
  const [sessions, setSessions] = useState<ChatSummary[]>([])
  const [messages, setMessages] = useState<AgentMessage[]>([])
  const [tools, setTools] = useState<{ name: string; tier: string; description: string }[]>([])
  const [cwd, setCwd] = useState('')
  const [planMode, setPlanMode] = useState(false)
  const [showTools, setShowTools] = useState(false)
  /** The message currently open for rewriting, at most one at a time. */
  const [editing, setEditing] = useState<string | null>(null)
  const attachments = useAttachments()
  const [paramsOpen, setParamsOpen] = useParamsPanel()

  const stream = useStream()
  // Selection lives in the store so a remount restores the open session, not a blank pane.
  const activeId = stream.selection.agent
  // Which session is open, readable by an action that began on another one and finishes later.
  const openRef = useRef(activeId)
  openRef.current = activeId
  // Unsent text belongs to the session it was typed in, and survives leaving this page.
  const draftKey = activeId ?? DRAFT_AGENT
  const [input, setInputState] = useState(() => getDraft(draftKey))
  const setInput = (text: string): void => {
    setInputState(text)
    setDraft(draftKey, text)
  }

  /*
   * Another session is open: show nothing of the previous one, and its own draft.
   *
   * The history is read in an effect and replaces the transcript only when the read lands, so
   * without this the old session's messages (and the Continue button under them) stayed beside
   * the new title for the whole round trip, and for good if the read failed. Done while rendering
   * so there is never a frame of the old one; a re-read of the same session must not flash.
   */
  const [shownFor, setShownFor] = useState(activeId)
  if (shownFor !== activeId) {
    setShownFor(activeId)
    setMessages([])
    setCwd('')
    setEditing(null)
    setInputState(getDraft(draftKey))
  }
  const partial = activeId ? (stream.partial[activeId] ?? '') : ''
  const reasoning = activeId ? (stream.reasoningPartial[activeId] ?? '') : ''
  const running = activeId ? !!stream.running[activeId] : false
  const progress = activeId ? (stream.promptProgress[activeId] ?? null) : null
  const media = activeId ? (stream.mediaStage[activeId] ?? null) : null
  const ctx = activeId ? (stream.context[activeId] ?? null) : null
  const compacting = activeId ? (stream.compacting[activeId] ?? null) : null
  /*
   * Sending is blocked while the history is being rewritten.
   *
   * A message accepted mid-compaction is appended to a history that is about to be replaced by a
   * summary of itself, so it is either summarised away before the model ever reads it or lands
   * after turns it was meant to follow. Treated exactly like a turn in flight, because from the
   * composer's point of view that is what it is: the session is busy and not accepting input.
   */
  const activeSession = sessions.find((c) => c.id === activeId)
  // Protected with a password and not unlocked: nothing of it can be shown or sent to.
  const sealed = !!activeSession?.locked
  const busy = running || !!compacting || sealed
  const [reloadTick, setReloadTick] = useState(0)

  // Keyed on the session, so switching to another one opens at its latest message.
  const { scrollRef, contentRef, detached, jumpToLatest } = useStickToBottom(activeId)
  const error = activeId ? stream.errors[activeId] : null
  const notice = activeId ? stream.notices[activeId] : null
  const liveToolCalls = activeId ? (stream.toolCalls[activeId] ?? []) : []
  /** What a tool result showed the model: as it arrived, or from what was kept of it. */
  const toolImagesOf = (m: AgentMessage): string[] | undefined =>
    stream.toolFrames[m.id] ?? (m.toolImages ? Array.from({ length: m.toolImages }, (_, i) => toolImageUrl(m.id, i)) : undefined)
  const pendingCalls = activeId ? (stream.pendingCalls[activeId] ?? []) : []
  // Which of the session the saved model state holds, drawn as an edge on each message.
  const saveKey = activeId ? `agent:${activeId}` : null
  const coverage = useSaveCoverage(saveKey, messages)
  const savingNow = saveKey ? stream.savingStates[saveKey] : undefined
  const marks = saveMarks(messages, coverage, savingNow, partial || reasoning ? { content: partial, reasoning } : null)
  const allSaved =
    !!coverage?.through && !coverage.otherModel && coverage.through === messages.at(-1)?.id && !partial && !reasoning && !running
  const live = withSavePoint(marks.streaming, partial, reasoning)
  // The agent view restores no session on mount, so this is null far more often than in chat —
  // which is what made the control look broken here first.
  const effortId = activeId ?? DRAFT_AGENT
  const ultra = activeId ? (stream.ultra[activeId] ?? []) : []
  const synthesising = activeId ? !!stream.ultraSynthesising[activeId] : false
  const ultraPlan = activeId ? stream.ultraPlan[activeId] : undefined
  // The answer a Continue is adding to, whose streamed text is drawn inside it rather than below it.
  const extendingId = activeId ? (stream.extending[activeId] ?? null) : null

  /*
   * Ultra's attempt count, mirrored from settings.
   *
   * It is a setting rather than per-conversation state because it is a statement about this
   * machine's patience, not about one question. Written back on change so the choice survives a
   * restart, and read once on mount.
   */
  const [ultraSamples, setUltraSamplesState] = useState(3)

  useEffect(() => {
    void invoke<{ ultra?: { samples?: number } }>('settings:get')
      .then((s) => setUltraSamplesState(s.ultra?.samples ?? 3))
      .catch(() => undefined)
  }, [])

  const setUltraSamples = (next: number): void => {
    setUltraSamplesState(next)
    void invoke('settings:patch', { ultra: { samples: next } }).catch((err) =>
      toast(`Could not save the number of samples: ${errorMessage(err)}`, 'error')
    )
  }

  /*
   * The part every session starts with is read as soon as there is a model to read it.
   *
   * The instructions and the tool list are thousands of tokens, and a freshly loaded model has
   * read none of them. Waiting for a click in the message box left a few seconds' head start on
   * a read that takes several times that; opening this view, or loading a model while it is
   * open, is the earlier sign. Any message sent meanwhile simply takes over from where it got to.
   */
  const loadedPath = loaded?.model
  useEffect(() => {
    if (!loadedPath) return
    const effort = sendableChoice(loaded?.caps?.reasoning, stream.reasoning[effortId] ?? null)
    void invoke('agent:warm', activeId ?? undefined, effort).catch(() => undefined)
    // Once per model, not per conversation: clicking into a conversation covers the rest.
  }, [loadedPath])

  const refreshSessions = async (): Promise<void> => {
    try {
      setSessions(await invoke<ChatSummary[]>('chat:list', 'agent'))
    } catch (err) {
      // Called after nearly every action and from events: a failure here must not become an
      // unhandled rejection in each of them. The list on screen is still the last good one.
      toast(`Could not refresh the session list: ${errorMessage(err)}`, 'error')
    }
  }

  // The agent names its session with set_title, mid-turn, and renames it as the task moves on.
  useEffect(() => on('chat:titled', () => void refreshSessions()), [])

  // Protected, unlocked or locked: the list says so, and the open session is read again.
  useEffect(
    () =>
      on<{ kind: string; id: string }>('protect:changed', (d) => {
        if (d.kind !== 'chat') return
        void refreshSessions()
        setReloadTick((n) => n + 1)
      }),
    []
  )

  useEffect(() => {
    void refreshSessions()
    void invoke<typeof tools>('agent:tools')
      .then(setTools)
      .catch(() => undefined)
    void invoke<{ agent: { planMode: boolean } }>('settings:get')
      .then((s) => setPlanMode(s.agent.planMode))
      .catch(() => undefined)
  }, [])

  // Reload history when the selected session changes, including on remount.
  useEffect(() => {
    if (!activeId) {
      setMessages([])
      setCwd('')
      return
    }
    let cancelled = false
    void (async () => {
      let session: { messages: AgentMessage[]; cwd: string; contextUsed?: number } | null
      try {
        session = await invoke<{ messages: AgentMessage[]; cwd: string; contextUsed?: number } | null>(
          'chat:load',
          activeId
        )
      } catch (err) {
        if (!cancelled) toast(`Could not open this session: ${errorMessage(err)}`, 'error')
        return
      }
      if (cancelled) return
      setMessages(session?.messages ?? [])
      setCwd(session?.cwd ?? '')
      // An id from the previous conversation would otherwise match nothing and edit nothing.
      setEditing(null)
      // So the meter reads correctly on reopening rather than staying blank until the next turn.
      seedContext(activeId, session?.contextUsed, loaded?.plan.contextLength ?? 0)
      // Anything that arrived while this was loading joins it, matched by id, rather than being dropped.
      const queued = takePending(activeId)
      if (queued.length) {
        setMessages((prev) => {
          const byId = new Map(prev.map((m) => [m.id, m]))
          for (const m of queued) byId.set(m.id, m)
          return [...byId.values()]
        })
      }
    })()
    return () => {
      cancelled = true
    }
    // Re-seeded when a model loads, since the window's size comes from the model, not the session.
  }, [activeId, loaded?.plan.contextLength, reloadTick, stream.resyncTick])

  /*
   * Absorb anything that streamed in while this view was unmounted.
   *
   * A message whose id is already on screen replaces it in place rather than being discarded.
   * The same id legitimately arrives twice: the user's turn is announced before Ultra starts
   * planning and stored again when the loop finally runs, and only the second copy carries the
   * chosen plan. Skipping known ids meant the transcript kept the earlier, plan-less copy — so
   * the plan vanished the moment the live box was cleared and only reappeared on reload.
   */
  useEffect(() => {
    if (!activeId) return
    const pending = takePending(activeId)
    if (pending.length) {
      setMessages((prev) => {
        const byId = new Map(prev.map((m) => [m.id, m]))
        for (const m of pending) byId.set(m.id, m)
        return [...byId.values()]
      })
      void refreshSessions()
    }
  }, [activeId, stream.pending])

  const openSession = (id: string): void => {
    select('agent', id)
  }

  const newSession = async (): Promise<void> => {
    try {
      const s = await invoke<ChatSummary>('chat:create', {
        kind: 'agent',
        title: 'New session'
      })
      await refreshSessions()
      setMessages([])
      adoptReasoning(DRAFT_AGENT, s.id)
      adoptDraft(DRAFT_AGENT, s.id)
      select('agent', s.id)
    } catch (err) {
      toast(`Could not start a new session: ${errorMessage(err)}`, 'error')
    }
  }

  const deleteSession = async (id: string): Promise<void> => {
    try {
      await invoke('chat:delete', id)
      clearFor(id)
      await refreshSessions()
    } catch (err) {
      toast(`Could not delete the session: ${errorMessage(err)}`, 'error')
    }
  }

  const renameSession = async (id: string, title: string): Promise<void> => {
    try {
      await invoke('chat:rename', id, title)
      await refreshSessions()
    } catch (err) {
      toast(`Could not rename the session: ${errorMessage(err)}`, 'error')
    }
  }

  const send = async (): Promise<void> => {
    if ((!input.trim() && !attachments.items.length) || busy || !loaded) return

    let sessionId = activeId
    if (!sessionId) {
      try {
        const s = await invoke<ChatSummary>('chat:create', {
          kind: 'agent',
          title: 'New session'
        })
        sessionId = s.id
      } catch (err) {
        // Nothing was sent, so the draft stays in the box.
        toast(`Could not start a session: ${errorMessage(err)}`, 'error')
        return
      }
      setMessages([])
      adoptReasoning(DRAFT_AGENT, sessionId)
      select('agent', sessionId)
    }

    // As in chat: `stream` predates the adopt, so the draft key is where the choice still is.
    // Narrowed to what this model can express — see sendableChoice.
    const effort = sendableChoice(loaded?.caps?.reasoning, stream.reasoning[effortId] ?? null)

    const text = input
    setInput('')
    setRunning(sessionId, true)

    try {
      const files = attachments.items.map((a) => a.path)
      attachments.clear()
      await invoke('agent:run', sessionId, text, effort, files)
    } catch (err) {
      toast(errorMessage(err), 'error')
      /*
       * Give the words back only if the session never stored them.
       *
       * A turn can fail before the message is written (no such session, the model went away) or
       * after it (the loop crashed), and putting the text back in the second case would send it
       * twice. The stored transcript is what says which one happened.
       */
      let stored: { messages: AgentMessage[] } | null | undefined
      try {
        stored = await invoke<{ messages: AgentMessage[] } | null>('chat:load', sessionId)
      } catch {
        // Could not look: unknown whether it was stored, so nothing is put back to be sent twice.
        stored = undefined
      }
      // A session that is no longer there (deleted from another window) stored nothing either.
      if (stored !== undefined) {
        const lastUser = stored ? [...stored.messages].reverse().find((m) => m.role === 'user') : undefined
        if (!lastUser?.content.startsWith(text)) {
          // Into the box only if that session is still the one open; otherwise into its draft.
          const kept = restoreDraft(sessionId, text)
          if (streamSnapshot().selection.agent === sessionId) setInputState(kept)
        }
      }
    } finally {
      setRunning(sessionId, false)
      await refreshSessions()
    }
  }

  /**
   * Rewrite a turn that has already been said.
   *
   * An assistant turn is corrected in place: the stored message is replaced and the agent's
   * rolling history is dropped, so the next turn is built from the edited transcript rather than
   * from the words the model actually produced. Nothing is re-run — an edit changes what
   * happened, it does not ask for it to happen again.
   *
   * Editing your own turn means something different: the reply that followed was an answer to
   * words that no longer exist, so it goes with it, and the model answers the new wording fresh.
   * That is a full turn, not an instant round trip, so it goes through the same running state as
   * sending a message — the composer disables, the stop button appears, and the whole updated
   * tail of the conversation (not just the one edited bubble) replaces what is on screen.
   */
  const saveEdit = async (id: string, content: string, role: string, reasoning?: string): Promise<void> => {
    if (!activeId) return
    /*
     * Not while the model is busy, and not with no model to answer.
     *
     * The edit button that opens this editor is already hidden while busy, but the editor itself
     * has no such guard once open — start a turn elsewhere while it is sitting there, or open it
     * when nothing is loaded, and Save is still clickable. Checked here rather than trusting the
     * caller: this is the one place that actually knows whether it is about to run a turn.
     */
    if (busy) {
      toast('The model is busy — wait for it to finish first.', 'info')
      return
    }
    if (role === 'user' && !loaded) {
      toast('Load a model before rewinding a message.', 'info')
      return
    }
    setEditing(null)
    const startedOn = activeId
    if (role === 'user') {
      /*
       * Rewound on screen before the network round trip, not after.
       *
       * The new reply streams in live through the same pending-message plumbing any other turn
       * uses — but nothing removes a message from that plumbing, so the stale reply and tool
       * calls this edit is about to erase would sit on screen next to the new one arriving until
       * the whole turn finished. Cutting the tail locally the moment the edit is confirmed is
       * what makes it look like what it is: the conversation being rewound, then answered again.
       */
      setMessages((prev) => {
        const idx = prev.findIndex((m) => m.id === id)
        if (idx === -1) return prev
        return [...prev.slice(0, idx), { ...prev[idx], content }]
      })

      const effort = sendableChoice(loaded?.caps?.reasoning, stream.reasoning[effortId] ?? null)
      setRunning(activeId, true)
      try {
        const session = await invoke<{ messages: AgentMessage[] }>(
          'agent:rewind-and-regenerate',
          activeId,
          id,
          content,
          effort
        )
        // The authoritative final shape, reconciling anything the streamed events did not carry —
        // unless the user has gone to another session while the turn ran.
        if (openRef.current === startedOn) setMessages(session.messages)
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), 'error')
        /*
         * The cut above already happened on screen before the server ever saw the request, so a
         * rejection — no model loaded, another turn using the agent, the session having vanished
         * — leaves the transcript showing fewer messages than storage actually has. Reloading is
         * what `deleteMessage` does for the same reason: the server is the only source of truth
         * once the optimistic guess and reality can have parted ways.
         */
        const restored = await invoke<{ messages: AgentMessage[] } | null>('chat:load', startedOn).catch(() => null)
        if (restored && openRef.current === startedOn) setMessages(restored.messages)
      } finally {
        setRunning(activeId, false)
        await refreshSessions()
      }
      return
    }
    try {
      const edited = await invoke<AgentMessage>('agent:edit-message', activeId, id, content, reasoning)
      setMessages((prev) => prev.map((m) => (m.id === id ? edited : m)))
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  /**
   * Remove a message, and everything the transcript shows after it.
   *
   * The row is gone from the screen the moment the confirm click lands — there is nothing to
   * stream back and wait for here, unlike an edit that regenerates. If the message being open
   * for editing is one of the ones removed, that editor has nothing left to edit.
   */
  const deleteMessage = async (id: string): Promise<void> => {
    if (!activeId) return
    const startedOn = activeId
    const idx = messages.findIndex((m) => m.id === id)
    if (idx === -1) return
    setMessages((prev) => prev.slice(0, idx))
    if (editing && messages.slice(idx).some((m) => m.id === editing)) setEditing(null)
    try {
      await invoke('agent:delete-message', activeId, id)
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error')
      // The optimistic cut was wrong if the server refused it — put the transcript back.
      const session = await invoke<{ messages: AgentMessage[] } | null>('chat:load', startedOn).catch(() => null)
      if (session && openRef.current === startedOn) setMessages(session.messages)
    } finally {
      await refreshSessions()
    }
  }

  /**
   * Pick the last answer back up where it stopped.
   *
   * Offered only when the model's own turn is the last thing in the transcript — with a message
   * of yours after it there is nothing to continue, and the composer is what you want.
   */
  const continueAnswer = async (): Promise<void> => {
    if (!activeId || busy || !loaded) return
    const startedOn = activeId
    const effort = sendableChoice(loaded?.caps?.reasoning, stream.reasoning[effortId] ?? null)
    setRunning(activeId, true)
    try {
      const session = await invoke<{ messages: AgentMessage[] }>('agent:continue', activeId, effort)
      // The turn can outlast the user's stay on this session; its transcript is not for another's pane.
      if (openRef.current === startedOn) setMessages(session.messages)
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setRunning(activeId, false)
      await refreshSessions()
    }
  }

  const togglePlanMode = async (): Promise<void> => {
    // Shown at once, put back with the reason if it is not saved.
    await commitSetting({
      previous: planMode,
      next: !planMode,
      show: setPlanMode,
      save: async (value) => {
        const s = await invoke<{ agent: Record<string, unknown> }>('settings:get')
        return invoke<{ agent: { planMode: boolean } }>('settings:patch', { agent: { ...s.agent, planMode: value } })
      },
      read: (saved) => saved.agent.planMode,
      fail: (err) => toast(`Could not change plan mode: ${errorMessage(err)}`, 'error')
    })
  }

  const pickCwd = async (): Promise<void> => {
    try {
      const dir = await invoke<string | null>('agent:set-cwd', activeId ?? undefined)
      if (dir) setCwd(dir)
    } catch (err) {
      toast(`Could not change the folder: ${errorMessage(err)}`, 'error')
    }
  }

  // Tool calls already saved as messages, plus any still streaming this turn.
  const persistedCallIds = new Set(messages.flatMap((m) => (m.toolCalls ?? []).map((c) => c.id)))
  // Only while the turn runs: a finished call is a stored tool message by then, and a call whose
  // message was deleted would otherwise come back below the transcript as a live card.
  const unsavedCalls = running ? liveToolCalls.filter((entry) => !persistedCallIds.has(entry.call.id)) : []

  /*
   * There is an answer to continue when the transcript ends on something the model produced.
   *
   * A tool result counts: the model was cut off between deciding what to do and saying anything
   * about it, which is exactly the case where carrying on is worth offering. A message of your
   * own after it does not — that is a question waiting to be sent, not an answer waiting to be
   * finished.
   */
  const canContinue =
    !!activeId && !!loaded && !busy && !editing && messages.length > 0 && messages.at(-1)?.role !== 'user'

  return (
    <div className="split">
      <ConversationList
        items={sessions}
        activeId={activeId}
        newLabel="New session"
        emptyLabel="No sessions yet."
        runningIds={stream.running}
        onNew={() => void newSession()}
        onOpen={(id) => openSession(id)}
        onDelete={(id) => void deleteSession(id)}
        onRename={(id, title) => void renameSession(id, title)}
      />

      <DropZone onFiles={(f) => void attachments.addFiles(f)} disabled={busy}>
      <div className="chat">
        <Toolbar title={sessions.find((c) => c.id === activeId)?.title ?? 'Agent'} leading={<RailToggle />}>
          <button className="link" onClick={() => setShowTools((v) => !v)} data-testid="toggle-tools">
            {tools.length} tools
          </button>
          <button
            className={planMode ? 'primary' : ''}
            onClick={() => void togglePlanMode()}
            title="Restrict the agent to read-only tools until you approve a plan"
            data-testid="plan-mode"
          >
            Plan mode {planMode ? 'on' : 'off'}
          </button>
          <button onClick={() => void pickCwd()} title={cwd || 'Choose the folder the agent works in'}>
            <Icon name="folder" size={15} />
            {cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() : 'Set folder'}
          </button>
          {/*
            * Names the session, and says what happened.
            *
            * It used to send no argument and report nothing. With nothing to identify the
            * conversation the main process compacted whatever was last in memory — often
            * nothing at all — and either way the button looked identical: no message, no change
            * on screen, and no way to tell success from a silent no-op.
            */}
          <CompactMenu stateKey={saveKey} disabled={!activeId || busy}>
          <button
            disabled={!activeId || busy}
            onClick={async () => {
              if (!activeId) return
              try {
                const r = await invoke<{ ok: boolean; message: string; beforeTokens?: number; afterTokens?: number }>(
                  'agent:compact',
                  activeId
                )
                const saved =
                  r.ok && r.beforeTokens != null && r.afterTokens != null
                    ? ` Freed about ${Math.max(0, r.beforeTokens - r.afterTokens).toLocaleString()} tokens.`
                    : ''
                toast(`${r.message}${saved}`, r.ok ? 'success' : 'info')
              } catch (err) {
                toast(`Compaction failed: ${err instanceof Error ? err.message : String(err)}`, 'error')
              }
            }}
            title="Summarise older turns to free context"
            data-testid="compact-session"
          >
            Compact
          </button>
          </CompactMenu>
          <SaveStateButton stateKey={saveKey} canSave={!!loaded && !sealed && !compacting} allSaved={allSaved} hasMessages={messages.length > 0} />
          <ProtectButton kind="chat" id={activeId} state={activeSession} agent disabled={running || !!compacting} />
          {running && (
            <button className="danger" onClick={() => {
                // The main process settles any outstanding question when the turn is drained;
                // clearing here takes the dialog off screen at the same moment.
                clearQuestions()
                void invoke('agent:stop').catch((err: unknown) => toast(`Could not stop: ${errorMessage(err)}`, 'error'))
              }} data-testid="agent-stop">
              Stop
            </button>
          )}
          <ParamsToggle open={paramsOpen} onToggle={() => setParamsOpen(!paramsOpen)} />
        </Toolbar>

        {showTools && (
          <div className="card">
            <div className="card-title">Available tools</div>
            <div className="tool-grid">
              {tools.map((t) => (
                <span
                  key={t.name}
                  className={`badge ${t.tier === 'read' ? 'good' : t.tier === 'write' ? 'warn' : 'bad'}`}
                  title={`${t.tier}: ${t.description}`}
                >
                  {t.name}
                </span>
              ))}
            </div>
            <div className="faint tiny-note">
              Green runs freely. Amber and red ask for approval before anything happens.
            </div>
            {/*
              * A session keeps the tools and instructions it started with, so the model never has
              * to read them twice. This is how an old session picks up a tool added since.
              */}
            {activeId && (
              <div className="faint tiny-note">
                A conversation keeps the tools and instructions it started with, so the model never reads them
                twice.{' '}
                <button
                  className="link"
                  disabled={busy}
                  onClick={async () => {
                    const r = await invoke<{ ok: boolean; message: string }>('agent:refresh-prompt', activeId)
                    toast(r.message, r.ok ? 'success' : 'info')
                  }}
                  title="The next message in this conversation reads the whole conversation again once."
                  data-testid="refresh-prompt"
                >
                  Use the current ones here
                </button>
              </div>
            )}
          </div>
        )}

        {!loaded && (
          <div className="card note">
            No model is loaded. Load one from <strong>My models</strong> first.
          </div>
        )}
        {planMode && <div className="card note">Plan mode is on — the agent can only read until you turn it off.</div>}
        {notice && (
          <div className="card note dismissible">
            <span>{notice}</span>
            <button className="tiny" onClick={() => activeId && clearNotice(activeId)}>
              Dismiss
            </button>
          </div>
        )}
        {error && (
          <div role="alert" className="card error-card">
            <span className="badge bad">error</span> {error}
            {/* The reply that failed is kept, so carrying on from it is one click from the report. */}
            {canContinue && (
              <button className="tiny" onClick={() => void continueAnswer()} data-testid="agent-error-continue">
                Continue
              </button>
            )}
          </div>
        )}

        <div className="messages" data-testid="agent-messages" ref={scrollRef}>
          {/* A live region so a finished reply is read out; aria-busy holds announcements while it streams, or every token would be. */}
          <div
            // Remounted per conversation: a newly inserted live region announces nothing of what it starts with.
            key={activeId ?? 'new'}
            className="messages-content"
            ref={contentRef}
            role="log"
            aria-label="Conversation"
            aria-live="polite"
            aria-relevant="additions"
            aria-busy={running}
          >
          {sealed && activeId && <LockedPanel kind="chat" id={activeId} agent password={activeSession?.password !== false} />}
          {!messages.length && !partial && !unsavedCalls.length && !sealed && (
            <EmptyState
              icon="agent"
              title="Put the model to work"
              body="It can read and write files, run commands, browse the web, control the desktop and execute code."
              hint="Reads run freely. Writes and commands ask first."
            />
          )}

          {messages.map((m) =>
            m.role === 'tool' && m.toolCalls?.[0] ? (
              <ToolCard key={m.id} call={m.toolCalls[0]} result={m.toolResult} images={toolImagesOf(m)} save={marks.byId.get(m.id)} />
            ) : (
              <MessageRow
                role={m.role}
                key={m.id}
                save={marks.byId.get(m.id)}
                actions={
                  editing === m.id ? undefined : (
                    <MessageActions
                      onCopy={() => void navigator.clipboard.writeText(m.content)}
                      /*
                       * Not while the model is working, and not on a turn that is only a tool
                       * call. Editing rewrites the history the running turn is reading from, and
                       * a turn with no words in it has nothing to rewrite.
                       */
                      onEdit={busy || !(m.content || m.reasoning) ? undefined : () => setEditing(m.id)}
                      /*
                       * Deleting mid-turn would race the running turn's own writes back to
                       * storage once it finishes, so it waits for the same quiet moment editing
                       * does.
                       */
                      onDelete={busy ? undefined : () => void deleteMessage(m.id)}
                    />
                  )
                }
              >
                {editing === m.id ? (
                <MessageEditor
                  content={m.content}
                  /* Present, and separately editable, only where the model actually thought. */
                  reasoning={m.role === 'assistant' ? (m.reasoning ?? '') : undefined}
                  onSave={(content, reasoning) => void saveEdit(m.id, content, m.role, reasoning)}
                  onCancel={() => setEditing(null)}
                  /*
                   * The editor can outlive the moment it was safe to open: a turn can start
                   * elsewhere in this session while it sits open, or the model can be unloaded
                   * from under a rewind. Re-evaluated on every render rather than fixed at open
                   * time, so Save disables itself the instant either happens.
                   */
                  disabled={busy || (m.role === 'user' && !loaded)}
                  disabledReason={
                    busy
                      ? 'The model is busy — wait for it to finish first.'
                      : m.role === 'user' && !loaded
                        ? 'Load a model before rewinding a message.'
                        : undefined
                  }
                />
              ) : m.role === 'assistant' && m.id === extendingId ? (
                <ContinuingMessage
                  message={m}
                  partial={partial}
                  reasoning={reasoning}
                  progress={progress}
                  writingCall={pendingCalls.length > 0}
                />
              ) : m.role === 'assistant' ? (
                <SavedReply mark={marks.byId.get(m.id)} content={m.content} reasoning={m.reasoning} />
              ) : (
                <>
                  {/* The names are dropped from the text once the files themselves are shown. */}
                  <div className="body">{stripAttachmentLine(m.content, !!m.attachments?.length)}</div>
                  {m.attachments?.length ? <MessageMedia items={m.attachments} /> : null}
                  {/* Kept with the turn it directed, so reading the transcript back explains
                      why the agent did what it did. */}
                  {m.plan && (
                    <div className="ultra-block turn-plan">
                      <div className="ultra-head">
                        <Icon name="sparkle" size={12} />
                        <span>Ultra — plan for this turn</span>
                      </div>
                      <div className="ultra-plan">
                        <div className="ultra-pre">{m.plan}</div>
                      </div>
                    </div>
                  )}
                </>
              )}
              </MessageRow>
            )
          )}

          {/*
            * Where the answer stopped, and an offer to carry on from it.
            *
            * Under the last message rather than beside the composer, because that is what it
            * acts on — and it goes before the live rows below, which only exist while a turn is
            * running and the offer is therefore hidden.
            */}
          {canContinue && (
            <div className="msg-aside continue-row">
              <button
                className="continue-button"
                onClick={() => void continueAnswer()}
                title="Carry on from where this answer stopped (Enter in an empty message box)"
                data-testid="agent-continue"
              >
                <Icon name="resume" size={13} />
                Continue this answer
              </button>
            </div>
          )}

          {unsavedCalls.map((entry) => (
            <ToolCard key={entry.call.id} call={entry.call} result={entry.result} />
          ))}

          {!extendingId && (partial || reasoning || ultra.length > 0) && (
            <MessageRow role="assistant" testId="streaming-message" save={marks.streaming}>
              {/* Plans, while they are being weighed — above whatever the run then does. */}
              <UltraSamples samples={ultra} synthesising={synthesising} plan={ultraPlan} />
              {/* A tool call the model went straight to ends its thinking as surely as words do. */}
              {reasoning && <ThinkingBlock text={live.reasoning ?? reasoning} streaming answerStarted={!!partial || pendingCalls.length > 0} />}
              {partial && (
                <div className="body streaming">
                  <Markdown source={live.content} caret={!pendingCalls.length} />
                </div>
              )}
            </MessageRow>
          )}

          {/*
            * Calls still being written, where their finished cards will be: after the thinking and
            * the words that led to them, which the model wrote first. They used to sit above that
            * text while it streamed, then the text jumped above them when the step finished.
            */}
          {pendingCalls.map((c) => (
            <PendingToolCall key={c.index} name={c.name} args={c.args} />
          ))}
          {/*
            * Progress wins over the other conditions rather than joining them.
            *
            * An agent turn is many requests, not one: every step after a tool result re-reads a
            * prompt that has grown by whatever that tool returned. By then `partial` and the
            * tool list are both non-empty, so gating on those — as the dots do — would hide the
            * bar for exactly the steps where the wait is longest.
            */}
          {/* Not while continuing: the answer being extended shows its own progress and caret. */}
          {running && !extendingId && (progress || (!partial && !reasoning && !unsavedCalls.length && !pendingCalls.length && !ultra.length)) && (
            <MessageRow role="assistant">
              {/*
                * Preparing an attachment comes before the model is given anything at all, so it
                * outranks the prompt readout: while ffmpeg is sampling a video there is no prompt
                * yet to be making progress through.
                */}
              {media ? (
                <MediaStage {...media} />
              ) : progress ? (
                <PromptProgress {...progress} />
              ) : (
                <div className="thinking">
                  <span className="dot" />
                  <span className="dot" />
                  <span className="dot" />
                </div>
              )}
            </MessageRow>
          )}
          </div>
        </div>

        <div className="composer">
          <JumpToLatest show={detached} onClick={jumpToLatest} />
          {compacting && (
            <CompactingNotice
              since={compacting.since}
              automatic={compacting.automatic}
              percent={compacting.percent}
              chunk={compacting.chunk}
              chunks={compacting.chunks}
              stage={compacting.stage}
              helper={compacting.helper}
            />
          )}
          <AttachmentBar items={attachments.items} onRemove={attachments.remove} disabled={busy} />
          <div className="composer-shell">
            <textarea
              aria-label="Message to the agent"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onPaste={attachments.paste}
              // Clicking in to type is the earliest sign a message is coming: the model starts
              // reading the conversation now, if it is not already holding it, rather than at Send.
              onFocus={() => {
                if (!loaded || running) return
                const effort = sendableChoice(loaded?.caps?.reasoning, stream.reasoning[effortId] ?? null)
                void invoke('agent:warm', activeId ?? undefined, effort).catch(() => undefined)
              }}
              onKeyDown={(e) => {
                if (isPlainEnter(e)) {
                  e.preventDefault()
                  // Enter on an empty box carries the last answer on, which saves typing "continue".
                  if (!input.trim() && canContinue) void continueAnswer()
                  else void send()
                }
              }}
              placeholder={
                !loaded
                  ? 'Load a model first'
                  : canContinue
                    ? 'Ask the agent to do something, or press Enter to continue the last answer…'
                    : 'Ask the agent to do something…'
              }
              disabled={!loaded || busy}
              rows={1}
              data-testid="agent-input"
            />
            {/* Same treatment as chat: the button stops the turn it started. */}
            {/* Everything about how the message goes, on one line under what it says. */}
            <div className="composer-bar">
              <button
                className="attach-button"
                onClick={() => void attachments.pick()}
                disabled={busy || attachments.busy}
                title="Attach images, video, audio, or text files — or paste them into the message box"
                aria-label="Attach files"
                data-testid="attach-button"
              >
                {attachments.busy ? <Spinner size={14} /> : <Icon name="plus" size={15} />}
              </button>
              <ReasoningControl
                support={loaded?.caps?.reasoning}
                value={stream.reasoning[effortId] ?? null}
                onChange={(next) => setReasoning(effortId, next)}
                disabled={running}
                samples={ultraSamples}
                onSamplesChange={setUltraSamples}
              />
              <span className="composer-spacer" />
              {/* Live while the model writes: the server's own measure of how fast. */}
              {running && activeId && stream.speed[activeId] ? (
                <span className="live-speed" data-testid="live-speed" title="How fast the reply is being written, as the server measures it">
                  {stream.speed[activeId].toFixed(stream.speed[activeId] < 10 ? 1 : 0)} tok/s
                </span>
              ) : null}
              {ctx && <ContextMeter used={ctx.used} max={ctx.max} />}
              <button
                className={`send-button${running ? ' stopping' : ''}`}
                onClick={() => {
                  if (!running) return void send()
                  clearQuestions()
                  void invoke('agent:stop').catch((err: unknown) => toast(`Could not stop: ${errorMessage(err)}`, 'error'))
                }}
                disabled={!loaded || (!running && (!!compacting || (!input.trim() && !attachments.items.length)))}
                title={running ? 'Stop the agent' : 'Send  (Enter)'}
                aria-label={running ? 'Stop' : 'Send'}
                data-testid="agent-send"
              >
                <Icon name={running ? 'stop' : 'send'} size={15} />
              </button>
            </div>
          </div>
          <div className="composer-hint">Enter to send · Shift+Enter for a newline</div>
        </div>
      </div>
      </DropZone>
      {paramsOpen && (
        <ParametersPanel kind="agent" modelId={loaded?.modelId ?? null} onClose={() => setParamsOpen(false)} />
      )}
    </div>
  )
}
