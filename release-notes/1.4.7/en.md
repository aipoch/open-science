# AIPOCH Open-Science v1.4.7

## ✨ Highlights

- **Claude Opus 5.6 and Sonnet 5.6 are here.** New Anthropic connections default to **Sonnet 5.6**, with **Opus 5.6** also available — both with 1M context and 128K maximum output, keeping Messages, vision, and reasoning support. Existing connections and explicit model selections are untouched. (#5200)
- **Two new narration providers for research films.** Alibaba Cloud **Bailian** (Qwen Audio 3.1 TTS — Flash voices in China (Beijing), Singapore, and Germany (Frankfurt), Plus voices in Beijing and Singapore) and **Volcengine** (Seed TTS 3.0, Beijing endpoint) join MiniMax and custom services under **Settings → Model → Scenario models → Text to speech → Speech services**, each with curated voice presets and custom voice ID support. (#5159)
- **Skills from more than one marketplace.** Subscribe to additional skill sources in Settings, browse each source's catalog with its provenance intact, and install source-aware packages with bounded extraction and encrypted token storage. (#5155)
- **One gateway, many models.** A custom gateway connection can now carry several models — fetch the list on demand, search and filter it, or add entries manually — while sharing one URL, credential, and API format. (#5209)
- **Package introductions that check their own links.** The shared source editor adds line numbers, history, and highlighting to package introductions, and flags local links whose file is missing from the attachment draft — jump to each occurrence and replace it in place. (#5105)
- **Precise PDF zoom.** Click the zoom percentage in the PDF preview toolbar to pick from presets between 50% and 300%. (#5180)

## ⚠️ Scope & Safety

- **External speech services receive the content they narrate.** Bailian and Volcengine presets send the narration text — or a short preview sample — over HTTPS to the selected provider's regional endpoint, and charges may apply; remote services require HTTPS and refuse redirects, and switching regions or providers keeps local English narration as the default. See [known limitations](https://github.com/aipoch/open-science/blob/v1.4.7/docs/known-limitations.md#research-films-present-a-recorded-session) and [data recipients](https://github.com/aipoch/open-science/blob/v1.4.7/docs/security.md#data-recipients). (#5159)
- **Marketplace sources extend which code you trust.** Adding a source subscribes the app to that server's catalog, and installing from it runs the published skill package with the same authority as any other skill; source tokens are stored encrypted, and discovery requests follow the desktop HTTP policy. Review a source the way you review any other extension. See [known limitations](https://github.com/aipoch/open-science/blob/v1.4.7/docs/known-limitations.md#extensions-and-remote-work-retain-their-granted-authority) and [local data and credentials](https://github.com/aipoch/open-science/blob/v1.4.7/docs/security.md#local-data-and-credentials). (#5155)
- **Scheduled task templates start runs without further confirmation.** A template fills in the session or Notebook task for you, but the scheduled run still acts with the owning project's grants and consumes provider quota while the app runs. Review the target and cadence before saving. See [known limitations](https://github.com/aipoch/open-science/blob/v1.4.7/docs/known-limitations.md#a-new-independent-scheduled-task-starts-with-full-access) and [agent actions and permissions](https://github.com/aipoch/open-science/blob/v1.4.7/docs/security.md#agent-actions-and-permissions). (#5179)

## 🚀 New Features

- The bundled Anthropic catalog lists **Sonnet 5.6** first so new connections pick it by default, with **Opus 5.6** alongside it; unpinned connections falling back to the bundled list get the new default as well. (#5200)
- **Bailian** speech presets add Qwen Audio 3.1 TTS Flash voices for China (Beijing), Singapore, and Germany (Frankfurt) and Plus voices for Beijing and Singapore, with region-specific workspace endpoints, four confirmed common voices per supported region, and custom voice IDs. **Volcengine** adds Seed TTS 3.0 on the Beijing Doubao Speech endpoint with four curated voices; its setup prompt distinguishes the Doubao Speech API key from an Ark key. (#5159)
- **Select gateway models** in the custom gateway editor fetches the provider's list on demand — the picker supports multi-word search, status filters, and reversible selections, a failed fetch keeps manual entry available, and refreshing preserves pending choices even when the catalog changes. (#5209)
- Marketplace source management in Settings covers subscription, inspection, and removal, with source-specific catalog snapshots; the picker, search, and batch controls show which source each skill comes from, and installed skills keep their provenance. (#5155)
- Twelve localized scheduled task templates — from weekly literature reviews and clinical question prompts to enrollment summaries, Methods drafting, figure palettes, and journal-check routines — are available in every supported interface language. (#5179)
- The PDF toolbar's **Zoom percentage** control now opens a menu with 50%, 75%, 100%, 125%, 150%, 175%, 200%, 250%, and 300% presets; existing increment, decrement, reset, and wheel zoom all keep working. (#5180)
- **Kimi K3.2 Flash** joins the bundled Moonshot and Kimi For Coding catalogs with each connection's own model ID, a 1M context window, image input, and low, high, or max reasoning effort; Kimi For Coding defaults to high effort, and K3.1 Pro remains the default model for both. (#5203)

## 🔧 Improvements

- Session and task lists reuse indexed summaries instead of loading every transcript, so listing by project or archive — including after a network approval recovery — responds noticeably faster on large workspaces. (#5207)
- Notebook saves reuse verified file observations and load environment and dependency evidence on demand; eligible version publications now commit first and mirror their JSON evidence afterwards, with recovery for deferred mirrors. (#5208)
- Notebook readiness reports per-phase diagnostics (`hostStatus`, `networkFence`, `runtimePreparation`) as completed, timed out, or failed with its duration, so a Windows network-protection check that misses its six-second budget is explained instead of silently omitted. (#5199)
- Windows credential proof failures now return a small allowlist of classifications — distinguishing profile reads, proof generation, and protocol failures, with safe system codes — so the recovery flow can identify the root cause without exposing raw error text or credential material. (#5181)

## 🐛 Bug Fixes

- **Codex sessions recover after an interrupted deletion.** When Codex closes its writer mid-archive, the desktop detaches the stale writer, preserves local history, and saves a recoverable fork with a stable local ID; thread reservations are distinct, a busy thread keeps your draft with a dismissible warning, and a missing or archived thread recovers onto a replacement. (#5184)
- **Turn inputs survive context replay.** A replayed prompt that meets an earlier upload no longer conflicts with the same prompt's current uploads, preserving the original media order across interrupted Claude Code dispatches. (#5212)
- **OpenCode tool inputs are back, and malformed calls stop before approval.** Notebook and WSL tool input definitions are shared with the managed OpenCode plugin, so shell and code arguments bind to approvals again; conflicting or malformed previews are rejected once with field guidance instead of timing out as HTTP 403. (#5191)
- **Live OpenCode questions appear again.** A pending question — for example, choosing a dataset — now renders in the workspace from the live request, and answering it resumes the waiting turn, with edits preserved across late tool details and session switches. (#5189)
- **Windows Shell commands start after a locked cleanup.** When an external reader still holds a file in a finished session's private command directory, cleanup ownership hands off and retires the old interpreter binding, so subsequent Shell requests start a new session instead of waiting on the old fence. (#5177)
- **Interrupted turns settle when the client clock skews.** A terminal provider failure timestamped just before the run start — from a Web client whose clock runs ahead — no longer leaves the run live on disk; the timestamp is clamped to the registered turn and settled consistently. (#5201)
- **`.science` export survives chunked content.** Streamed JSON decoding errors during sensitive-content scanning no longer abort package export; the scanner falls back to the raw escape window and continues. (#5211)
- **Attachment banners appear only when there is something to preview.** A use case now probes its published attachment index before offering the preview banner, so cases without visible files or resource references no longer download a whole package for nothing. (#5154)
- **Session packages finish their cleanup when the window closes.** If cleaning up temporary import files fails, closing the session package window retries the leftover cleanup instead of leaving temporary files on disk; a retry that fails still lets the window close with a warning. (#5213)

## 🙏 Acknowledgements

Thank you to everyone who contributed to v1.4.7 — reporting issues, opening pull requests, and helping triage releases.

- @liguohhh for multiple models per custom gateway (#5209) and Codex session recovery after interrupted deletion (#5184).
- @Windy9796 for the Bailian and Volcengine speech providers (#5159).
- @cyj1116 for marketplace sources and source-aware installs (#5155) and localized scheduled task templates (#5179).
- @roxi3906 for the package introduction link checker (#5105) and the attachment-banner probe (#5154).
- @guch96 for OpenCode tool input restoration (#5191) and live OpenCode questions (#5189).
- @wen2zhou for the Windows Shell cleanup handoff (#5177) and Windows proof failure classifications (#5181).
- @nasus2002 for the PDF zoom percentage menu (#5180) and session-package cleanup retries on close (#5213).
- @daanveer-tech for README clarifications and the CompMat-Bench results (#5183).
