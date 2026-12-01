# LLM Manager

A local LLM control panel for Windows. It finds and downloads models, fits them to the VRAM your
GPUs have free right now, runs them, chats with them, serves them over an OpenAI- and
Anthropic-compatible API, and drives them as an agent with real tools.

No telemetry. No cloud providers. Everything runs on your machine.

[![CI](https://github.com/Execur539/llm-manager/actions/workflows/ci.yml/badge.svg)](https://github.com/Execur539/llm-manager/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/Execur539/llm-manager)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/Execur539/llm-manager)](https://github.com/Execur539/llm-manager/releases/latest)
![Platform: Windows](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-blue)

![Auto-fit planning a model across two GPUs with different amounts of free VRAM](docs/screenshots/auto-fit.png)

*Auto-fit splitting a model across an RTX 5080 and an RTX 4070 Ti in proportion to the VRAM each has
free. The screenshots in this README come from the app's end-to-end test harness with a placeholder
model, so the model name and speed estimate are illustrative; the layout is the real UI.*

## Download

Get the latest build from the [Releases page](https://github.com/Execur539/llm-manager/releases/latest).

- **`LLM-Manager-portable.exe`** is a single self-contained file of about 950 MB. It already
  includes llama.cpp, FFmpeg, cloudflared, Python, ripgrep, Chromium and an embedding model. The
  first launch unpacks it once to `%LOCALAPPDATA%\LLMManager\runtime-<version>`; later launches
  start immediately.
- An NSIS installer is also a supported build target (`npm run pack:installer`), but the releases
  currently ship only the portable exe.

Builds are **unsigned**, so Windows SmartScreen warns on first run ("More info", then "Run
anyway"). If you would rather not trust a binary, build it yourself from this repo (see
[Building](#building)).

### System requirements

- Windows 10 or 11, 64-bit.
- A GPU is optional but is where the speed comes from. The app picks the backend itself:
  - **NVIDIA** (detected through `nvidia-smi`): llama.cpp's CUDA build, with exact free/total
    VRAM per card.
  - **AMD, Intel, or any other GPU** with usable video memory: the Vulkan build.
  - **No usable GPU**: the CPU build.
- Mixed rigs are supported (for example an RTX card plus an iGPU); each adapter is measured
  separately.
- Disk space for the models you download. They are stored in a folder beside the app.

Without the bundled binaries (a source checkout that has not run `fetch-vendor`) the app still
starts and reports which features are unavailable.

## What it does

**Models.** Search HuggingFace, get a quant recommended for *your* free VRAM, download with a
resumable queue, and see at a glance which models fit before loading anything. Models live in a
folder beside the app; move the app and it offers to bring them along.

**Auto-fit.** The centrepiece. It maximises context length subject to a KV-cache quality floor,
and is built specifically to beat four things other apps get wrong:

| | Failure | What we do |
|---|---|---|
| P1 | Sizing against *total* VRAM, ignoring what the desktop already holds | Measure **free** VRAM per adapter, re-checked immediately before every load |
| P2 | Splitting evenly across mismatched GPUs so the small card OOMs | Split proportional to **real free capacity**, and show the ratio |
| P3 | Leaving 4–6 GB unused "to be safe" | Fill to a measured margin that self-corrects from observed loads |
| P4 | Fitting at load time, then OOMing 20K tokens into a chat | Reserve the **entire** context's KV cache up front |

When the target genuinely cannot be met, it never silently degrades — it shows the tradeoffs with
predicted speed and context and lets you choose.

**Chat.** Streaming conversations with history and export. Images, audio and video
attachments on capable models. Document collections for retrieval-grounded answers.

**Effort.** Reasoning models expose their own effort levels, read out of the model's chat template
rather than guessed — plus Off on every one of them, and **Ultra**: a stop above the model's native
maximum, built from the runtime rather than the template. It runs several independent attempts,
pushes each to keep thinking past where it would have stopped, and reads them together into one
answer. In the agent it investigates the task several times with read-only tools, then executes
the winning plan once for real.

![The Effort slider set to Ultra, showing three attempts](docs/screenshots/effort-ultra.png)

**Agent.** A supervised tool-calling loop in the spirit of Claude Code: read and write files, run
commands and background jobs, search and browse the web, control the desktop, execute Python and
JavaScript, and connect any MCP server for everything else. Reads run freely; writes and commands
ask first, and the prompt shows the resolved target and the code or text it will run, not the
model's description of it. Every file a write-tier tool is about to change is copied aside first; there is
no rewind button yet, so putting a file back means taking the copy from the checkpoint folder by hand.

![The agent's tool list, coloured by approval tier](docs/screenshots/agent-tools.png)

**Images.** The agent edits pictures with an `image` tool: about 120 operations covering colour and
tone, retouching, cropping and resizing, masks, layers and text, combining images and animation frames,
with a preview and measurements after every step. A set of steps can be saved as a recipe and run on a
folder of images or a video frame by frame. See [docs/IMAGE-TOOLKIT.md](docs/IMAGE-TOOLKIT.md).

**Serve.** An OpenAI-compatible API with just-in-time model loading, plus an Anthropic Messages
endpoint — so Claude-compatible clients can point at a local model. Local requests always take
priority over remote ones. The Messages endpoint carries text only: tool-use blocks and images in a
request are not mapped to the model, and there is no `count_tokens`. With no API key the server
answers only to `localhost` and refuses requests that come from a web page on another site; set a
key to allow browsers from elsewhere.

![The API server page with both endpoints and the request log](docs/screenshots/api-server.png)

**Remote.** Reach your machine from anywhere: a zero-config Cloudflare tunnel, or your own domain
with dynamic DNS and auto-renewing Let's Encrypt certificates issued in-process. Password + session
auth, rate limiting, and destructive actions gated to the desktop.

---

## Development

You need Node 22.13 or newer and npm. This is an Electron app (electron-vite, React, TypeScript).

```bash
npm install
npm run fetch-vendor
npm run dev
```

`fetch-vendor` downloads the third-party binaries the app bundles — llama.cpp (CPU/Vulkan/CUDA),
FFmpeg, cloudflared, Python, ripgrep, Chromium and an embedding model. It is roughly **1.6 GB** and
resumes if interrupted. You can skip it for work that does not need a runtime; the type-check and
tests below do not use the binaries.

```bash
node scripts/fetch-vendor.mjs --list      # see the components and their sizes
node scripts/fetch-vendor.mjs llama       # fetch just one
```

### Building

```bash
npm run typecheck        # both tsconfigs
npm test                 # about 2,400 checks across 28 scripts, no vendor binaries needed
npm run pack:installer   # NSIS installer
npm run pack:portable    # single-file portable exe
```

The portable build uses a custom NSIS launcher (`build/portable.nsi`) rather than
electron-builder's `portable` target, because that target re-extracts the entire payload to TEMP
on **every** launch and deletes it on exit — measured at ~24s per launch here.
`portable.unpackDirName` only stabilises the directory name; it does not make the extraction
skippable.

Our launcher unpacks once to `%LOCALAPPDATA%\LLMManager\runtime-<version>` and writes a
completion marker, so later launches start immediately. The marker is written last, so a
half-finished extraction is never mistaken for a good one, and old `runtime-*` directories are
removed after a successful upgrade.

Two constraints worth knowing:
- **NSIS cannot produce an output above ~2 GB.** The payload has to stay under that compressed.
- The download cache in `vendor/.cache` is excluded from packaging — it holds the archives the
  vendor files were extracted from, and shipping both nearly doubles the exe.

### Where things live

```
<app folder>/
├── LLM Manager.exe
├── LLMManagerModels/          models, created on first run
└── vendor/                    bundled binaries (dev: ./vendor)

%APPDATA%\LLMManager\
├── settings.json              all settings
├── secrets.json               DPAPI-encrypted: password hash, API key, tokens
├── llmmanager.db              chats, sessions, stats, RAG, memory
├── models-path.json           breadcrumb that makes relocation possible
├── checkpoints/               file copies made before each write, for restoring by hand
├── tool-output/               truncated tool results, screenshots, video frames
└── logs/                      rotating logs
```

### Layout

```
src/
├── main/
│   ├── autofit/      the fit engine
│   ├── models/       GGUF parser, library, relocation
│   ├── hardware/     GPU + backend detection
│   ├── runtime/      llama-server supervision, bundled binary resolution
│   ├── agent/        tool loop, permissions, tools/, MCP, memory, checkpoints
│   ├── downloads/    HuggingFace search + resumable queue
│   ├── rag/          extraction, chunking, embeddings, retrieval
│   ├── api/          OpenAI + Anthropic endpoints, priority queue
│   ├── remote/       auth, tunnel, DDNS, ACME, web server
│   ├── chat/         persistence, multimodal message building
│   ├── protect/ scratchpad/ ultra/
│   ├── stats/ log/ update/ storage/
│   └── bridge.ts     one handler map shared by desktop IPC and remote HTTP
├── preload/          the only renderer↔main surface
├── renderer/         React + TypeScript UI (also served to remote browsers)
└── shared/           types crossing the boundary
```

The bridge is deliberately one map. Desktop IPC and the remote web UI call the same handlers, so
"full parity" is true by construction rather than by discipline.

### Security posture

The agent runs machine-wide with your permissions. What stands between a confused model and your
filesystem:

- **Tiered approval** — writes and commands prompt, with the resolved path or command shown.
- **Hard blocks** — disk formatting, system-root deletion, bootloader writes and disabling security
  tooling are refused in every mode. Overridable only via a buried setting requiring typed confirmation.
- **Checkpoints** — every file change is snapshotted first, under `checkpoints/` in the data folder, so
  an unwanted change can be undone by copying the snapshot back. The interface has no rewind button yet.
- **Tool output is data** — the system prompt is explicit that instructions found in files, command
  output or web pages are never to be followed.
- **Reading the web does not reach your own network** — `fetch_url` runs without asking, so it refuses
  this computer's own addresses, local-network and link-local addresses and `.local` names, on every
  redirect hop, and refuses a public-looking name that resolves to one; `http_request` can reach them and
  asks first. (The name is resolved again when the request connects, so a server that answers differently
  the second time can still slip through.) A page address can still carry text
  in its query string to a public site, which is an accepted limit of a tool that runs unprompted.
- **Protected conversations cover the conversation, not every file a tool writes** — a long command's
  full output, screenshots and the agent's throwaway scripts are plain files under `tool-output/` and
  the temp folder, swept weekly. They are not encrypted.
- **Remote tools are off by default** — remote sessions can read and chat but not write or execute
  unless you explicitly enable it.
- **llama-server always stays on loopback.** The process that actually runs the model binds to
  127.0.0.1 on an ephemeral port. The API server and the remote web server listen beyond loopback only
  when remote access over your own domain is running, and the API server additionally requires an API
  key to do so. Everything from outside passes through authentication, with one narrow
  exception: while a certificate is being issued, port 80 also answers Let's Encrypt's challenge
  requests and nothing else.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## More documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — a short tour of the processes, the shared bridge
  and the main data flows.
- [CHANGELOG.md](CHANGELOG.md) — what changed in each release.
- [docs/plan.md](docs/plan.md) — the original design spec, kept for history.
- [docs/BUILD_STATUS.md](docs/BUILD_STATUS.md) — a dated build log from August 2026 recording what
  was verified and what was not at that point. It is not kept current.

## Contributing

Bug reports and pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md) and the
[code of conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE)
