# Contributing

Thanks for looking. This is a one-person project, so small, focused changes get reviewed fastest.

## Setup

You need Windows, Node 22.13 or newer and npm. The app is Electron + React + TypeScript (electron-vite).

```bash
git clone https://github.com/Execur539/llm-manager.git
cd llm-manager
npm install
npm run fetch-vendor     # optional, about 1.6 GB: llama.cpp, FFmpeg, Python, Chromium, ...
npm run dev
```

`fetch-vendor` is only needed to run features that use the bundled binaries (loading a model, video
input, the browser tool, and so on). `node scripts/fetch-vendor.mjs --list` shows the components and
`node scripts/fetch-vendor.mjs llama` fetches a single one. The type-check and the tests do not
need any of them.

## Checks to run before a PR

```bash
npm run typecheck        # main/preload and renderer tsconfigs
npm test                 # over 1,500 assertions over the pure logic, runs under plain Node
```

CI runs the same two commands on every push and pull request.

These are run by hand and are not part of `npm test` or CI, because each needs something a plain
runner does not have:

| Command | Why it is opt-in |
| --- | --- |
| `npm run test:e2e` | Drives the real app through a harness with mock data; it launches windows. |
| `npm run test:launcher` | Builds and runs the portable launcher against a scratch registry key; needs NSIS (`makensis`). |
| `scripts/manual/load-test.ts` (bundling and run commands are in its header) | Loads a real model end to end inside Electron: scan, fit, spawn, generate, tool call, unload. |
| `node scripts/manual/state-save-probe.mjs [model.gguf]` | Saves and reloads conversation state against a real `llama-server` and a small model; skips itself if either is missing. |
| `node scripts/manual/gguf-probe.mjs`, `hw-probe.mjs`, `reasoning-probe.mjs`, `real-fit.mjs`, `quant-compare.mjs`, `dump-chat-template.mjs` | Inspection tools that read a real `.gguf` file or this machine's GPUs and print what they find. They assert nothing, so they are not named checks. |

## Where to look

The README has a layout section. In short: `src/main` is the Electron main process (auto-fit
engine in `autofit/`, agent in `agent/`, API in `api/`), `src/renderer` is the UI, `src/preload` is
the only renderer-to-main surface, and `src/shared` holds types that cross that boundary. Desktop
IPC and the remote web UI share one handler map in `src/main/bridge.ts`, so a new capability goes
there once and is available to both.

The tests are plain Node scripts in `scripts/` (see the `test` script in `package.json`). Logic that
can be tested without Electron should be, and gets bundled for the tests by `scripts/build-tests.mjs`.

## Pull requests

- One topic per PR. Say what changed and why, and how you checked it.
- Add or update a test when you change logic that has one nearby. If something can only be
  checked by running the real app, say what you did by hand.
- Keep `npm run typecheck` and `npm test` green.
- Fix the cause, not the symptom: please do not add a clamp or override that hides a bug.
- No new telemetry or calls to hosted services. The app is local-only by design.
- Do not commit binaries, model files or anything from `vendor/`.
- By contributing you agree that your work is released under the [MIT license](LICENSE).

Bugs and ideas can go in an issue first if you want to check the direction before writing code.
Security problems should not be filed publicly; see [SECURITY.md](SECURITY.md).
