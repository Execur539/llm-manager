# Architecture

A short tour of how LLM Manager is put together. It is a map, not a spec: file and function names
are given so you can open the code and check.

## Processes

```
 renderer (React)  <--IPC-->  main (Node/Electron)  --HTTP, 127.0.0.1-->  llama-server (child)
 remote browser    <--HTTP/SSE-->  main
 API clients       <--HTTP-->     main
```

- **Main** (`src/main/`): the Electron main process and the whole backend. `index.ts` creates the
  window, tray and updater and registers handlers; `bridge.ts` holds almost all application logic
  as one handler table.
- **Preload** (`src/preload/index.ts`): exposes a single generic `window.api` with
  `invoke(channel, ...args)` plus a fixed allow-list of event channels the renderer may subscribe
  to. It deliberately does not enumerate a second API surface that could drift from the bridge.
- **Renderer** (`src/renderer/src/`): the React UI, one view per page in `views/` (Chat, Agent,
  Library, Discover, Server, Remote, Documents, Settings, Dashboard). `lib/api.ts` picks
  `window.api` when it exists and falls back to HTTP, so the same bundle runs in the desktop window
  and in a remote browser.
- **llama-server**: the bundled llama.cpp server, spawned and owned by `src/main/runtime/llama.ts`
  (`LlamaRuntime`, exported as `llama`). It always binds to `127.0.0.1` on an ephemeral port; it is
  never exposed directly.
- **Shared** (`src/shared/`): types and small pure modules used by both sides.

## One bridge, two transports

`handlers` in `src/main/bridge.ts` is a `Record<string, fn>` keyed by channel name (`'model:load'`,
`'chat:send'`, `'agent:run'`, ...). `invokeBridge(channel, args)` looks a channel up and calls it.

- **Desktop**: `index.ts` loops over `Object.keys(handlers)` and registers each with
  `ipcMain.handle`, so the preload's `invoke` reaches the same functions.
- **Remote**: `remote/web.ts` serves the same React bundle behind password and session auth
  (`remote/auth.ts`) and exposes `POST /bridge` with `{ channel, args }`, calling the same
  `invokeBridge`. A `DESKTOP_ONLY` set and a check on security-related settings refuse destructive
  or security-sensitive channels server-side, so a modified client cannot get past the gate.
- **Events** go the other way through one emitter (`emitToSurfaces` in `index.ts`): each event is
  sent to the desktop window over IPC and broadcast to every remote browser over SSE (`GET /events`).
  Neither surface can miss an event the other gets.

The OpenAI- and Anthropic-compatible API server (`src/main/api/server.ts`, for example
`/v1/chat/completions`) is a separate HTTP surface that talks to the same `llama` runtime.

## Data flow of a chat turn

1. The renderer calls `chat:send` (chat id, text, attachments, optional document collection and
   reasoning choice).
2. The handler first calls `llama.preemptIdle()` so background work (title writing, read-ahead)
   stops, then requires a loaded model and refuses if the context window is already full.
3. History is loaded from storage (`chat/repo.ts`, SQLite via `node:sqlite` in `storage/db.ts`) and
   the prompt is rebuilt from it every turn (`chatPromptHistory` / `chatMessagesFor`), including any
   compaction and, if the setting is on, earlier reasoning. Attachments are turned into content
   parts (`chat/media.ts`, `multimodal.ts`, `video-plan.ts`); document retrieval comes from `rag/`.
4. The request streams through `llama.streamEvents` to llama-server; text, reasoning, prompt-progress
   and speed events are emitted on `chat:*` channels while the reply is stored.
5. Afterwards a title may be requested in the background (`chat/title.ts`) and the conversation's
   saved model state may be kept by `runtime/state-cache.ts` when the user asked for it.

## Data flow of an agent turn

`agent:run` loads the session, then drives the `Agent` in `src/main/agent/loop.ts`:

1. The model is given the tool catalogue through llama.cpp's native `tools` parameter.
2. Each tool call it emits goes through `PermissionEngine.authorise` (`agent/permissions.ts`) by
   tool tier and arguments; some calls raise a permission request to the UI and wait for the answer.
3. Allowed calls run (filesystem, exec, browser, window control, scratchpad, MCP, ... under
   `agent/tools/`), their truncated results are appended, and the loop continues.
4. It ends when the model answers without a tool call or a ceiling is hit (a tool-call limit per
   turn, or the abort signal when the user stops). History, compaction and recall are handled in
   `agent/history.ts`, `compaction.ts` and `chat/recall.ts`.

The permission gate, not the ceilings, decides whether anything happens.

## Where auto-fit sits

`src/main/autofit/` plans how a model loads: `planner.ts` (`planModel`) builds candidate plans from
the model's GGUF metadata (`models/gguf.ts`) and the hardware snapshot (`hardware/gpu.ts`), using
`engine.ts` for the sizing arithmetic and `measure.ts` / `speed.ts` for confirmation and speed
figures. It reserves the KV cache for the whole context up front, so a load that succeeds should
not run out of memory as the conversation grows.

It is called from two places in `bridge.ts`: the `autofit:plan` channel (what the load dialog
shows) and `loadModelById` (`model:load`), which refreshes free VRAM immediately before planning
when no plan is supplied. The chosen plan is turned into llama-server arguments
(`placement-args.ts`) and handed to `llama` to spawn; after the load the actual allocation is
compared with the prediction and the difference is emitted as `autofit:verified`.

## Other main-process modules

| Directory | Role |
| --- | --- |
| `models/`, `downloads/` | library scan, GGUF parsing, Hugging Face search and the download queue |
| `protect/` | encryption of protected conversations: messages, titles, attachments, saved model state. Files an agent tool writes for its own use (overflow tool output, screenshots, scratch scripts) are outside it |
| `remote/` | remote web server, auth, tunnel and self-hosting helpers |
| `update/` | release feed check and the in-place updater |
| `scratchpad/` | the per-conversation file store served to the model and UI |
| `storage/` | SQLite, settings and path handling |
| `log/`, `stats/` | the app log and usage statistics |

Tests are plain Node scripts in `scripts/` (run with `npm test`); the end-to-end harness is
`scripts/e2e/`.
