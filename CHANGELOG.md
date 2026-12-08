# Changelog

All notable changes to LLM Manager, condensed from the [GitHub release notes](https://github.com/Execur539/llm-manager/releases).
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.9.4] - 2026-12-07
### Changed
- Qwen4 models need much less video memory for a large micro-batch at long context: the engine reads the prompt's attention a slice at a time. At 400K context, micro-batch 1024 needs 3.8 GB of working memory per card instead of 5.3 GB, and 2048 needs 5.8 GB instead of 10.3 GB. A larger micro-batch reads long prompts faster, because the experts kept in system RAM are copied to the graphics card once per micro-batch.

## [1.9.3] - 2026-12-07
### Fixed
- The plan now keeps memory free for a draft (MTP) head built into the model's own file, such as Qwen4-35B-A3B's. The first load could run out of video memory while creating it.

## [1.9.2] - 2026-12-07
### Changed
- My models lists your favourites in their own section above the rest.

## [1.9.1] - 2026-12-07
### Added
- Qwen4-35B-A3B runs on NVIDIA cards (the CUDA engine): its tokenizer and the merged weights newer GGUF conversions use. The CPU and Vulkan engines cannot load it yet.

### Fixed
- A Qwen4-family model could stop with an engine abort when a picture was sent after a few text turns.

## [1.9.0] - 2026-12-01
### Added
- The agent can edit images. An `image` tool opens a picture once at full precision (including 16-bit files, HEIC and AVIF) and applies steps to it with a preview and measurements after each call: about 120 operations covering colour and tone, retouching and effects, cropping and resizing, masks, layers and text, combining several images, animation frames, and measurements that say what would fix a colour cast, plus a solver that matches one picture's colour to another's and short scripts of its own. Steps can be undone, and a session survives a restart. `image_export` writes the result as lossless PNG, TIFF, WebP and more (a JPEG original is left alone unless you say otherwise) and shows a before and after; a replaced original is kept in the checkpoint folder like any file the agent writes. A set of steps can be saved as a recipe and run on another image, on every image in a folder, or on a video frame by frame with its sound kept. Settings has an Image editing section to rename and delete recipes and saved sessions.

### Changed
- Approvals you saved with "allow exactly this" in earlier versions are cleared once, and the agent asks again. They were matched on the description of a call rather than the whole call.
- Agent turns started from the remote web UI can only use read-level tools unless "Allow remote sessions to use write and execute tools" is on. Before, that gate never applied. Turning that setting on now asks you to type a phrase.
- Unlocking protected conversations, changing protection settings, generating or clearing the API key, and saving the Hugging Face or FreeDNS token can only be done in the desktop window, not from a remote browser.
- Only one copy of the app runs at a time; opening a second one brings the first to the front. During an update the new version waits for the old one to close, ends it if it is stuck, and shows a message if it still cannot start.
- The API server listens beyond this computer only while remote access over your own domain is actually running and an API key is set; turning remote access on or off restarts a running API server only when what it listens on changes, so a reply in progress is not cut off for nothing. A saved "remote access on" no longer counts after a restart. With no key, requests from other websites and from rebinding hostnames are refused (a page on localhost calling 127.0.0.1 still works).
- `http_request`, `fetch_url`, `web_search` and document embedding now reliably give up on a server that stops answering at their time limit (a garbage collection could previously drop the timer, leaving the call waiting until Stop).
- The agent's `fetch_url` no longer opens this computer's own addresses, local-network addresses or `.local` names (`http_request` still can, and asks first). `git_commit` with "all" stages tracked files only, so untracked files such as `.env` are left out, and the result lists which untracked files were not included. `forget` asks first, and `remember` refuses in a read-only turn.
- Remote web sessions: logout is POST-only and signs every browser out; the session cookie is Secure behind the tunnel; pages are sent with a content security policy and no-store.
- The server port can be at most 65534, because the remote web UI uses the next port.
- Hugging Face downloads of a repo that holds two files of the same name in different folders keep the chosen variant's folder instead of overwriting each other.
- Protected conversations cover the conversation, not every file an agent tool writes: long command output, screenshots and scratch scripts are plain files, swept after a week. The Protect dialog and README now say so.

### Fixed
- Quick compact shows what the next request really costs. Every size in its dialog, the context meter after applying, and the agent's "window is full" check are now the loaded model's own token count of the request that would be sent, the same number the meter shows after a turn, not characters divided by four (which ran 14 to 32 percent low and differently low for each strength). Thinking is no longer counted when it is not resent, pictures it no longer sends are not counted, the recall tools it adds and the note the model is told again are. If the model cannot count, the sizes are marked as estimates.
- Quick compact no longer breaks a conversation or the model's next call. An earlier call's long text (a file it wrote, an edit) is taken out of the call, with a note on its result, instead of being replaced by a description that a small model copied into the next file it wrote (4 of 4 times in a test). A stretch that begins part way through a turn no longer makes you appear to speak in the middle of it, which chat templates that require user and assistant to alternate refused. A message that is only pictures, a question you edited after rewinding, a stopped turn and a thinking-only step all keep the roles in order.
- Quick compact keeps what it says it keeps. Your answers to the agent's questions stay whole (with their line breaks); the files a turn changed are named (up to 60, then where the rest are), so is every failure (the first dozen with the line that says why, the rest by name), and the remarks it made on the way are kept up to about 1,500 characters (then how many more); a failed result keeps the line that says why; an earlier failed try that was repeated still says it failed; files and pages are left as they were at strength 1 (only a command's progress redraws, blank runs and repeated lines are tidied); a message of yours is only cut at the hardest strength, past 6,000 characters, and says how to read the rest (the way back to anything left out, recall_search and recall_read, is there only for a model that can call tools). The dialog says all of this, and shows what each strength frees.
- Quick compact suggests a sensible strength when the instructions and tools alone are over its target (it used to suggest the hardest for a few tokens more), starts you over or removes it when you chose too gently or too hard, and never applies a cut or strength other than the one you saw: if the conversation changed meanwhile it shows the new sizes. The dialog stays open with its reason when a compact is refused, shows that it is working, and keyboard focus goes back to Compact.
- Compacting and sending no longer overlap: a message to a chat that is being compacted (or the reverse), and an agent turn while any compaction runs, is refused with a message instead of running with an emptied history or tools it was not offered (a summary compaction can take minutes, so an agent turn now waits for it too; chats other than the one being compacted are not held), and previewing one session no longer changes the tools another session's running turn is offered. Search by meaning finds the new wording of a message you edited, not the old.
- Editing, quitting, downloads and updates: an edit that starts with a line break no longer doubles the carriage return in a CRLF file; quitting waits for a protected conversation to finish sealing, and the next launch removes any plain-text copy a cut-short quit left; opening a collection while another one's list is still loading no longer drops its documents; Pause and Cancel stop a download's final rename for good; a turn started on another surface still shows its tool calls; Settings no longer re-renders on every streamed token; a failed update install ends the progress on every surface; a remote client cannot unload or delete the model under a reply the desktop is writing; elevated scripts get a mapped drive as its share and the same folder for .NET calls.
- Replies and quitting: the model is not swapped under a reply the desktop is writing when an API or remote client asks for another; quitting closes MCP servers still starting and stops running tool commands, and a second quit request is ignored.
- Settings, Remote, Library, Documents and Discover: a number field returns to its old value when its save fails; update progress survives leaving the page; the Remote mode and domain are not reset by a status refresh; the advanced placement form is kept through re-plans; only the latest request may apply its answer; the "Save state" button follows the conversation it was asked for.
- Chat and Agent: opening another conversation clears the transcript, drafts are kept per conversation, and late results can no longer land in the wrong one.
- Windows: edit tools match CRLF files, desktop and system tools return UTF-8 output, elevated scripts start in the working folder, a finished download's final rename is retried while Windows holds the file, queued downloads are treated as interrupted on launch, and export file names are cut by code point so an emoji is not split.
- Chats and agent sessions: a failed create, open, rename, delete or stop is reported instead of being silently dropped; a message you could not send keeps or gets back its draft; a message is never moved into another chat that happened to reuse its id.
- Documents: compressed PDFs, UTF-16 text and PDF text order are read correctly; embedding shows progress and can be stopped, and survives a missing embedding server; deleting a chat deletes its documents.
- Compaction and Quick compact no longer cut an emoji in half or leave a silent hole where a chunk could not be summarised; video sampling covers the whole clip and says when ffmpeg is missing or produced no frames.
- Agent tools: a timeout or Stop ends the whole process tree; edit tools keep `$` in new text and refuse files that are not UTF-8; a grep pattern can no longer be read as an option; searching from your home folder works, and the secrets file and its backup stay out of the results; elevated scripts travel on the command line instead of through a file other programs could replace; background jobs hide saved passwords from later reads; sub-agent edits are checkpointed under the conversation they belong to; PowerShell quoting covers every quote character it recognises.
- MCP: `npx` and other `.cmd` launchers start on Windows, a server that fails to start fails the connect at once with its reason, and a failed connect closes the process it started.
- Browser and video tools: Stop ends `browser_wait` and a video decode; failed browser sessions close their socket and tab.
- Remote access: a failed read of the secrets file no longer turns into an empty file (writes are atomic with a `.bak`); the password check no longer blocks the app; a burst of guesses cannot outrun the lockout; renewed certificates are served without a restart; the tunnel is not mistaken for working when only an error address was printed; failed enable steps are undone.
- Updates: pre-release versions sort the way semver says, a malformed release feed gives a message instead of an error, download progress is throttled, and one install runs at a time.
- Downloads: Pause and Cancel are honoured while waiting to retry, a Range-ignoring server no longer fills memory, a 401 on a listing is said plainly, and file names containing `#` or `?` download. Failed downloads can be dismissed.
- Models: malformed GGUF headers are rejected; stray split shards and the wrong projector are no longer paired up; a failed save of the model index no longer stops the scan; moving the models folder refuses to overwrite files or move links, and cleans up its own partial copies; hybrid models count their attention layers the way the engine does.
- Auto-fit: saved dry-run corrections apply only to the llama.cpp build and backend they were measured on, `--flash-attn off` is passed when the plan assumed it, an integrated GPU is recognised the same way everywhere, and one dry run is shared by simultaneous requests.
- Runtime: unloading during a load cancels it, a replaced server cannot clear its successor, a stuck summariser or server that ignores a stop is ended, and requests to the model server no longer wait forever.
- Settings and window: an unreadable `settings.json` is kept aside instead of being overwritten; settings that cannot be saved say so and roll back; the window cannot be navigated away by a dropped file or a link, and a crashed page reloads.
- Interface: dialogs take focus, trap Tab and give it back; sidebar rows work from the keyboard; Enter does not send while an input method is composing; Settings controls have accessible names; link destinations show on hover; the API key can be copied and asks before it is replaced; Discover confirms an added download.
- Documents and search: text such as Chinese, Cyrillic or minified code no longer fails a whole document with "HTTP 500" (the embedding server now has room for a full chunk, chunks are cut by estimated token cost, and the error carries the server's reason). Archives and other compressed files (.zip, .gz, .7z, .docx, .epub...) are refused as "not text" instead of being pasted into a prompt as garbage.
- Conversations: a reply stopped inside a code block no longer swallows the rest of a Markdown export; `recall_search`/`recall_read` no longer cut an emoji in two (which made every later request fail); a failed extra "think longer" request in Ultra keeps the finished answer; the conversation list no longer loads each agent session's stored prompt; a sampled video's loose frames are removed instead of lingering unencrypted for a week.
- The app no longer waits forever on a locked database, and the log survives a failed write. The statistics view reads a new index instead of scanning the whole request log.
- Network, downloads and model files: a move of the models folder whose old folder cannot be fully removed now keeps the copied models and shows a message saying so, instead of deleting the copies; the Library's "in partial downloads" figure counts the `.partial` folders downloads actually use; sibling model versions (for example two Mistral Small releases) each get their own vision projector; the retry note no longer stays on a download row after it resumes; Pause works on a download that is being verified; `/v1/embeddings` can use the embedding model and reports `model` and `usage`, answers 400 for an input the model cannot fit and 502 when the model fails, and keeps 503 for a model that is missing; removing or replacing the API key restarts a running server so the old key stops working at once; `Authorization: bearer` is accepted in any case; `/health` shows what is loaded only to this computer and to callers with the key; a client that left the queue no longer triggers a model swap; remote sessions cannot change the remote-access or API-server settings; the login lockout covers an IPv6 /64; a Cloudflare tunnel that never gets an address is stopped; a finished reply is not paused for a conversation save; an unreadable ACME account key is no longer replaced.
- A settings save that fails (a full disk, a locked file) no longer leaves the unsaved value live in the running app, and leaves no temporary file behind.
- A conversation title that is a Windows device name with an extension ("con.v2", "NUL.txt") now exports under a safe name; the fix is a leading underscore.
- Errors passed to the log as extra detail now write their message, code and stack instead of `{}`; the log file no longer keeps the previous day's file open after midnight.
- Favourites and last-used times survive a finished download and the startup scan, which used to replace the library with unmarked records.
- Deleting one quant of a model no longer deletes the vision projector another quant in the same folder still uses.
- Rewinding files from a remote session needs "Allow remote sessions to use write and execute tools", like running a write tool does. A conversation with a reply in progress cannot be deleted.
- The Dashboard's all-time tile says "chat tokens", because only replies in Chat are counted there.
- Agent safety and tools: the approval prompt shows the code, SQL, request body or typed text a call will run (up to 4000 characters), and a hard-blocked command is asked every time, never remembered; `git_status` and `git_diff` cannot start the programs a repository's configuration names (a file-system monitor, an external diff, a text converter or a clean/smudge filter driver; Git LFS keeps working), and `git_commit` with paths commits only those paths; `fetch_url` resolves a name before connecting and checks the address it will really use; `http_request` sends an object body as JSON; shell commands no longer keep an open stdin pipe, and timeouts and limits are range-checked; `sqlite_query` reads row by row and stops at its limit, `sqlite_execute` runs every statement in a script, and `read_many_files` skips huge files; MCP calls honour Stop and the timeout on the server too, connect once at a time, answer server requests, page through long tool lists and reconnect after a session expires; a sub-agent that fails reports what it had done, and what you approved for it is remembered; checkpoints also cover databases and failed calls; plan mode stays on while a sample runs; replacing a scratchpad file keeps the old one until the new one is stored; switching protection on for a conversation drops its scratchpad files saved on disk, not the notes the model holds in memory; a database change copies the database for the checkpoint only up to 32 MB. The README now says what checkpoints cover and what `fetch_url`'s host check covers.
- Interface: Markdown shows loose and numbered lists, `~~~` and nested code fences and links whose address has parentheses correctly; the question dialog has a Stop button and keeps focus inside; queued prompts are cleared when a turn ends; failures in Documents, Settings, Server, downloads and Remote are shown instead of dropped. The README lists Node 22.13 or newer.
- Interface: progress bars are real progressbars, the message list announces finished replies politely, task-list items render as read-only checkboxes, the conversation list and the confirm dialog are properly labelled, and unlabelled inputs, textareas and selects have accessible names.
- A missing bundled component (llama-server, embedding server, automation browser, tunnel) is reported in one wording with the fix for a source checkout and for the installed app, shown as text on the Dashboard and Settings cards. Hugging Face search says when you are offline or it timed out.
- Docs: the loopback claim covers llama-server only, and the API server's reachability is stated.
- Tests: the manual probes moved to `scripts/manual`; new checks cover API restarts on key and exposure changes, the database snapshot cap, stop-or-timeout and git filter handling; timing-based waits became event waits.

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
