# Changelog

All notable changes to LLM Manager, condensed from the [GitHub release notes](https://github.com/Execur539/llm-manager/releases).
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/).

## [1.8.8] - 2026-11-14
### Fixed
- Quick compact could not be clicked: the card slid back up as the pointer moved down to it.

## [1.8.7] - 2026-11-14
### Added
- Quick compact: a rules-based, model-free way to shorten the older part of a conversation. You pick the strength; nothing is deleted, only how older messages are sent to the model changes. Works inside one long agent turn.
- `recall_search` and `recall_read` tools, so the model can look back into anything a compaction left out (also after an ordinary Compact).

## [1.8.6] - 2026-11-14
### Changed
- Nothing is compacted automatically any more; conversations are summarised only when you press Compact, and a full context window stops the turn and says so.
- A compaction keeps the most recent quarter of the window, at most 32,000 tokens.
### Fixed
- A failed agent compaction leaves the session untouched; Compact loads the saved state first; the "freed" figure is accurate; Compact is refused while a reply is being written.

## [1.8.5] - 2026-11-14
### Fixed
- Saved conversation states load when they should: a load always finishes before a message is sent, Continue and regenerate use the save, and saves end where both a new message and Continue begin (needed by hybrid models with recurrent layers).

## [1.8.4] - 2026-11-14
### Added
- Save state works for conversations that contain images or audio; the server saves the pictures it has read and loading the save brings them back.

## [1.8.3] - 2026-11-14
### Changed
- The toolbar's "Keep ready" toggle is replaced by a manual **Save state**. It works mid-reply, shows per-message save coverage, shows progress, and reuses the longest matching save across conversations.

## [1.8.2] - 2026-11-13
### Added
- The saved-state indicator beside the message box is also a button to save the current state by hand.

## [1.8.1] - 2026-11-13
### Added
- Protect a conversation: chats, agent sessions and document collections can be stored encrypted, with or without a password (recovery key shown once, Lock now).
- Saved/Ready indicator, live tokens-per-second readout, new app icon.
### Fixed
- Tool calls appear in the order they happened, under the thinking that led to them.

## [1.8.0] - 2026-11-13
### Changed
- Redesigned interface throughout (graphite theme, Mica title bar, new My models list, grouped Settings).
- The auto planner was rebuilt: every plan is confirmed with llama.cpp's own dry run, honours the desktop VRAM reserve, and learns from each real load. Speed is shown in tokens per second, estimated first and measured later.

## [1.7.2] - 2026-11-12
### Added
- Multi-token prediction for Qwen3.8-Flash-Next from Unsloth's separate MTP head file, found and paired automatically in the library.

## [1.7.1] - 2026-11-11
### Added
- The model names Chats and Agent sessions itself (new `set_title` agent tool); names you give are never changed.
- The Agent's system prompt and tool list are kept on disk for a faster first message.

## [1.7.0] - 2026-11-11
### Added
- GPU expert cache for mixture-of-experts models larger than VRAM: recently used experts are kept and computed on the GPUs, sized automatically (Settings: -1 automatic, 0 off, or a number per layer). Measured about 18 to 35-41 tokens/s on one 76 GB model.
### Changed
- CPU threads pinned one per core by default; the CPU computes each layer's gate and up projections in one pass.

## [1.6.11] - 2026-11-11
### Fixed
- Conversations are read once: the start of an Agent conversation no longer changes (date, folder, notes, plan mode are told at the top of the next message when they change); plan mode keeps the full tool list.
### Added
- A re-read meter in the log and Agent view, "Read ahead" setting, cheaper compaction.

## [1.6.10] - 2026-11-10
### Added
- Window control tools `ui_inspect`, `ui_click`, `ui_set_text`; `move_mouse`, `scroll_mouse`, `drag_mouse`; display-accurate screenshots.
- `browser_attach`, `browser_tabs`, `browser_switch_tab` to use your own signed-in browser.

## [1.6.9] - 2026-11-10
### Fixed
- Agent no longer stops on "Let me check...": earlier tool use goes back to the model as tool use; dropped replies are retried once; announced steps are followed up; Continue no longer breaks the transcript.
### Added
- `watch_video` tool.

## [1.6.8] - 2026-10-10
### Fixed
- Models with MXFP4 (and TQ1_0, TQ2_0, NVFP4, Q1_0, Q2_0) tensors are sized exactly, fixing CUDA out-of-memory on first message; the planner learns from a load that overshot and notices a vision projector added later.

## [1.6.7] - 2026-10-03
### Added
- Models in folders of your own (Settings, Paths, Add folder): listed and loaded in place, nothing copied.
### Fixed
- Two planner fixes; Import recognises a file already in the library.

## [1.6.6] - 2026-09-15
### Fixed
- Updating now replaces the exe you launch, not the unpacked copy; the swap waits for the app to exit.

## [1.6.5] - 2026-09-15
### Added
- Parameters panel in Chat and Agent: sampling, length and seed, repetition, advanced sampling and system prompt, applied from the next message with no reload.
### Fixed
- Conversations stop forgetting their images.

## [1.6.4] - 2026-09-14
### Added
- Paste images and files straight into the message box.

## [1.6.3] - 2026-09-14
### Added
- Stopping the agent keeps what was written, and Continue resumes inside the thinking block.

## [1.6.2] - 2026-09-14
### Added
- Batch size and micro-batch size settings.
### Fixed
- A retry after running out of VRAM reset the batch sizes to 512.

## [1.6.1] - 2026-09-14
### Fixed
- Continue streams onto the end of the original answer instead of a second bubble.

## [1.6.0] - 2026-09-14
### Added
- Chats can compact themselves; a small model can do the summarising.
### Fixed
- Two-GPU splits were applied to the wrong cards; llama-server now starts with `CUDA_DEVICE_ORDER=PCI_BUS_ID`.

## [1.5.0] - 2026-09-12
### Added
- Very large mixture-of-experts models (such as Qwen3.8-Flash-Next) load and run faster (12.65 to 17.85 tok/s measured on one machine).
### Fixed
- The compute buffer was under-counted in the planner; downloads no longer lose track of themselves.

## [1.4.0] - 2026-09-10
### Added
- Mixture-of-experts models larger than VRAM load without setup (experts spill to system RAM); split models download with one click; the model remembers its earlier reasoning.
### Changed
- Bundled llama.cpp updated to build 10900.
### Fixed
- Placement now matches what llama.cpp does (the first layer was running on the CPU).

## [1.3.1] - 2026-09-10
### Fixed
- Editing a message with no model loaded no longer destroys the old reply; edit, delete and regenerate refuse to run while a turn is in progress anywhere.

## [1.3.0] - 2026-09-10
### Added
- Message actions in the Agent tab: copy, edit (separate boxes for thinking and reply) and Continue this answer.

## [1.2.2] - 2026-09-10
### Fixed
- Every reply began by re-reading the previous one because the model's reasoning was never sent back; it is now.

## [1.2.1] - 2026-09-05
### Added
- Speculative decoding with the model's built-in multi-token head (Qwen 3.5 / 3.8), on by default; 27.1 to 54.7 tok/s on one test, identical answers.
### Fixed
- A 1.2.0 context setting that could stop a model loading.

## [1.2.0] - 2026-09-05
### Changed
- Models load with the context length they were trained for rather than a fixed ceiling; cache key and value precision are no longer forced to match.

## [1.1.1] - 2026-09-05
### Changed
- Videos are prepared several times faster (single decode pass), at higher resolution, with every video setting adjustable.

## [1.1.0] - 2026-09-05
### Added
- Images, audio and video appear in the transcript with players; a control plays "what the model saw".

## [1.0.12] - 2026-09-05
### Fixed
- Video frames were sent twice (muxed at 2 fps, decoded at 4); videos cost a third to a seventh of what they did.

## [1.0.11] - 2026-09-03
### Changed
- Videos cost roughly a fifth of the tokens: near-duplicate frames are dropped.

## [1.0.10] - 2026-09-03
### Fixed
- Attaching an image or video could kill the loaded model because the vision encoder was left without enough video memory.

## [1.0.9] - 2026-09-03
### Fixed
- Update download shows progress; the app notices when the server has stopped; a server that stops logs why.

## [1.0.8] - 2026-09-03
### Changed
- Much longer videos: the frame count is worked out from the loaded model's context window, at a frame rate you choose.

## [1.0.7] - 2026-09-03
### Fixed
- Compaction reclaims context and survives the next message and a restart; tool calls are visible while the model writes them.

## [1.0.6] - 2026-09-02
### Fixed
- A dialog offered to move a models library that was already in the right place (portable build launched from a taskbar pin).

## [1.0.5] - 2026-09-02
### Fixed
- The model's reasoning reaches API clients on all four surfaces (OpenAI and Anthropic, streaming and not).

## [1.0.4] - 2026-09-01
### Added
- Each conversation shows how much of the context window it uses, from llama.cpp's own count.

## [1.0.3] - 2026-08-31
### Fixed
- Updater helper checks that the replacement worked, no longer busy-waits, and reports failures.

## [1.0.2] - 2026-08-31
### Fixed
- The conversation list no longer rearranges under the cursor; loading a model no longer buries the page.

## [1.0.1] - 2026-08-31
### Changed
- The portable download is named `LLM-Manager-portable.exe` with no version, so manual updates replace the file shortcuts point at.
### Fixed
- Mangled text in the first-run banner.

## [1.0.0] - 2026-08-31
### Added
- First release: model discovery and download, auto-fit to your hardware, chat, agent with tools, OpenAI/Anthropic-compatible API server, remote access, documents. llama.cpp is bundled; no telemetry and no cloud providers.
