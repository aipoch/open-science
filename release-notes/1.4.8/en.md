# AIPOCH Open-Science v1.4.8

## ✨ Highlights

- **AI answers read aloud.** Press **Read aloud** on any completed assistant answer to listen through your configured speech service — local Kokoro or an external provider — with a dedicated AI answer voice that is independent of the research-film voice, stop and retry controls, and playback state on the button. (#5192)
- **Answer speech that starts instantly.** Bailian and Volcengine answer audio streams PCM chunks and starts playing as soon as the first chunk arrives, and a small in-memory cache (up to three answers, 16 MiB, ten minutes) replays recent answers without a new synthesis request. (#5250, #5233)
- **Preview package attachments before export.** The export draft opens saved and newly uploaded attachments — including files in nested folders and resources inside ZIP archives — in a read-only preview dialog, without closing the draft or leaking filesystem paths. (#5202)
- **Introductions that carry their assets.** An exported package introduction can keep its own asset folder in the v1 attachment index, legacy packages with duplicated introductions are normalized on re-export, and introduction images load on demand as they enter view — the old 32-image and 64 MiB budgets are gone. (#5157, #5175)
- **Search matches highlighted in literature previews.** Matching terms stand out in the title, abstract, and notes of literature results, so you can see at a glance why a paper matched — without any extra PDF parsing or network requests. (#5257)
- **Focused PDF reading.** With the PDF body focused, `Cmd` + `+` / `Cmd` + `-` on macOS or `Ctrl` + `+` / `Ctrl` + `-` on Windows and Linux now zoom only the active PDF preview, leaving the document list and toolbar at their scale. LaTeX also survives agent Markdown previews, including `\( … \)` and `\[ … \]` bracket delimiters. (#5220, #5214, #5244)

## ⚠️ Scope & Safety

- **Reading an answer aloud sends that answer to your speech service.** The configured service — local or external — receives the answer text over the same policy as research-film narration: HTTPS only (loopback HTTP permitted), redirects refused, provider charges may apply. Synthesized audio lives only in desktop memory for a few minutes and is never written to disk. See [known limitations](https://github.com/aipoch/open-science/blob/v1.4.8/docs/known-limitations.md#research-films-present-a-recorded-session) and [data recipients](https://github.com/aipoch/open-science/blob/v1.4.8/docs/security.md#data-recipients). (#5192, #5250)
- **Export attachment previews are read-only and sandboxed.** Previewing an attachment checks its digest and opens it in the shared preview dialog with no add-to-chat or filesystem access; discarding or aborting a staged transfer revokes access and cleans up extracted members. (#5202)
- **Codex startup diagnostics stay bounded.** When a Codex launch fails, the desktop records proxy presence, loopback-bypass flags, authenticated initialize outcomes, and bounded network codes — raw transport messages, URLs, headers, and request content are never logged. (#5258)

## 🚀 New Features

- **Read aloud for completed AI answers** in the workspace message actions: Markdown and code are cleaned up, segmented, synthesized through the resolved AI answer voice, and played in order, with live state on the button. (#5192)
- Speech settings now expose three independent voices — **Default voice**, **AI answer voice**, and **Research film voice** — so answer narration can use its own configured voice without touching film narration. (#5192)
- **Streaming answer audio for Bailian and Volcengine**: PCM chunks (24 kHz, 16-bit mono) are validated and played incrementally, trimming the wait before an answer starts speaking; the complete-audio API used by research-film narration is unchanged. (#5250)
- An **in-memory answer speech cache** avoids repeat synthesis for recent answers and adds lightweight latency and failure metrics; nothing is persisted to disk. (#5233)
- **Attachment preview in the export draft** uses the workspace renderer registry to decide what can be previewed, inspects visible ZIP rows one at a time in memory, revalidates an archive before extraction, and restores pending uploads after a renderer reload. (#5202)
- **Introduction folders in the v1 attachment index**: a directory introduction is stored once under `attachment/introduction/` with its relative assets, legacy exports with both copies are verified and normalized, and the editor lists introduction assets separately from business attachments. (#5157)
- **On-demand introduction images**: Markdown images load through viewport-aware leases and HTML images arrive through verified sandboxed messages, with duplicate reads shared through the renderer image pool. (#5175)
- **Search-match highlighting** in the literature list, inbox list, inline editors, and results table covers visible title, abstract, and note text matched explicitly by the current search. (#5257)
- **Focused PDF keyboard zoom** routes the platform zoom shortcut to the active PDF preview through the existing window and renderer contracts, preserving the interface-scale shortcuts everywhere else. (#5220)
- `.science` package references in the workspace now wear a dedicated science icon, making package files recognizable in file surfaces. (#5176)

## 🔧 Improvements

- LaTeX in agent Markdown previews renders as authored instead of being stripped, and bracket delimiters `\( … \)` / `\[ … \]` are supported alongside dollar delimiters. (#5214, #5244)
- Codex launches merge both spellings of the platform loopback bypass list after provider overrides, so local MCP services stay reachable when a Windows proxy is active; explicit direct launches still drop stale proxies. (#5258)
- Floating split-button surfaces and active states are unified, compact alert controls align with their first line, and centered icon buttons no longer jump when activated. (#5247, #5246, #5263)

## 🐛 Bug Fixes

- **Optional tool arguments survive Responses strict mode.** Function tools whose schema declares optional top-level properties are sent with `strict: false`, so a plan-style tool that accepts either content or a decision no longer fails schema normalization mid-session. (#5224)
- **Multi-turn Responses sessions stop failing with HTTP 400.** Assistant text is now replayed as proper `output_text` blocks instead of `input_text`, so role-validating endpoints accept follow-up requests that include a prior answer. (#5225)
- **Continuing an interrupted turn survives slow writes.** Prompt preparation and the final recovery flush get up to 90 seconds each on long sessions — the previous 15-second deadline fired before the provider received anything — while earlier saves and rollback keep their original timing. (#5231)
- **Windows journal replacements retry transient locks.** A rename blocked by a reader without delete sharing (`EPERM`, `EACCES`, `EBUSY`) retries with bounded backoff under the original writer lock; the append itself never repeats. (#5223)
- **Stale Windows kernel records no longer block package installs.** A leftover process record for a shared environment — including one that survives a reboot when the boot identifier repeats — is rechecked and cleared only after exit is verified; active, unreadable, or uncertain evidence keeps writes blocked with a specific reason instead of silent retries. (#5256)
- **BibTeX article numbers keep their exact value.** Leading zeros (`01234`) and alphabetic prefixes (`e077310`, `S01234`) are preserved on import, mapped to the reference pages field, and survive Vancouver citations plus BibTeX and RIS exports. (#5274)

## 🙏 Acknowledgements

Thank you to everyone who contributed to v1.4.8 — reporting issues, opening pull requests, and helping triage releases.

- @Windy9796 for AI answer read aloud (#5192), the answer speech cache and metrics (#5233), and streaming Bailian and Volcengine answer audio (#5250).
- @roxi3906 for exported attachment previews (#5202), introduction folders in the v1 attachment index (#5157), on-demand introduction images (#5175), and the science icon for package references (#5176).
- @nasus2002 for literature search-match highlighting (#5257), focused PDF keyboard zoom (#5220), and BibTeX article-number preservation (#5274).
- @robinbg for preserving optional tool arguments in Responses requests (#5224), replaying assistant text as output blocks (#5225), longer interrupted-turn write windows (#5231), and Windows journal replacement retries (#5223).
- @guch96 for recovering stale Windows kernel records before package writes (#5256).
- @cyj1116 for LaTeX in agent Markdown previews (#5214) and bracket delimiter support (#5244).
- Thanks to everyone reporting speech, package, literature, PDF, and session issues in [Discord](https://discord.gg/zxQAYjReRv), [X](https://x.com/aipoch_ai), and [Discussions](https://github.com/aipoch/open-science/discussions).
