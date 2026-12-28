## ✨ Highlights

- **A refreshed first-run setup.** New installations open with a focused welcome animation, then walk you through connecting a provider, optional advanced setup, and a single ready-to-explore confirmation. (#4354)
- **Find sessions faster in long projects.** The session sidebar gains collapse/expand all, last-updated or numeric-title sorting, and title search that matches imported sources and continuations independently. (#4787)
- **A faster, more capable PDF reader.** Search the text you selected with Cmd/Ctrl+F — including phrases that wrap across lines — with dense pages rendering faster, and figures plus model management now available over remote web access. (#4738, #4751, #4740, #4769)
- **Saved model destinations can be shared with Notebooks.** Saving a validated custom provider with a remote HTTP base URL grants both the agent and Notebook code access to that destination, with a plaintext warning and explicit revocation. (#4473)

## ⚠️ Scope & Safety

- **Custom providers with remote HTTP base URLs can now extend to Notebook code.** Saving a validated custom provider whose base URL is remote HTTP grants the agent's model transport and Notebook code access to that protocol, host, and port — and the connection form warns that credentials and model traffic travel in plaintext. Testing a candidate grants access for that probe only; deleting a provider or changing its URL keeps the old destination as an ordinary entry you can remove explicitly under **Agent & Notebook network**. Prefer HTTPS endpoints, and review saved destinations before routing sensitive work through them. See [data recipients](https://github.com/aipoch/open-science/blob/v1.4.0/docs/security.md#data-recipients). (#4473)

## 🚀 New Features

- First-run onboarding is rebuilt around a welcome animation, provider connection with viable authentication paths, optional advanced setup for data location, agent, and Notebook, and a single ready confirmation — with guarded skip behavior and localized copy for all supported locales. (#4354)
- The session sidebar adds **collapse/expand all**, **view options** with last-updated (newest first) or locale-aware numeric title order, and **title search**; imported sources precede their continuations, and the visible groups determine the first nine session shortcuts. (#4787)
- The PDF reader's Find can start from your **current selection**: select a word or single-line phrase and press Cmd/Ctrl+F to search it in the original PDF, the translated PDF, or the translation sidebar, reusing the existing match highlighting and Enter-to-advance behavior. (#4738)
- PDF search now **finds phrases that wrap across lines**, so terms broken by line endings in the source still match. (#4751)
- Remote web sessions get the PDF reader's **figure and table extraction plus model management** — extraction, cancellation, OCR language selection, and cache clearing — through the same desktop controls, with cancellation scoped to the requesting session. (#4769)
- Saving a custom provider with a remote HTTP base URL can **share that destination with Notebook code** in both strict and relaxed network modes, alongside the agent's model transport. (#4473)

## 🔧 Improvements

- Dense PDF pages render faster, improving scrolling and zoom on figure-heavy papers. (#4740)
- Session packages transfer with less I/O, and desktop imports are simpler. (#4773)
- Session journal writes append entity IDs incrementally, reducing write cost in long sessions. (#4630)
- Large static images are resized before sending, keeping attachments within model limits without manual preparation. (#4747)

## 🐛 Bug Fixes

- Discovered Anthropic models report their context windows again. (#4763)
- Notebook reliability: kernels recover while prior cleanup is still pending, and reviewer runs keep their execution context with trace refusals recorded. (#4734, #4746)
- Session plans prefer explicit decisions over legacy approval state, so resumed plans reflect your actual choices. (#4782)
- Codex releases idle threads before ACP writer handoff, avoiding stuck writer transitions. (#4730)
- Remote browser uploads use smaller chunks, making transfers over constrained connections more reliable. (#4776)
- Linux: Secret Service probe failures are diagnosed with actionable detail, and Notebook memory policy preserves literal cgroup membership paths. (#4728, #4788)
- Windows: update toasts no longer hide beneath the title bar. (#4723)
- CLI artifact requests honor configured timeout overrides. (#4722)
- Settings restores the animated update button, and research film narration no longer flashes a worker console. (#4732, #4742)

## 🙏 Acknowledgements

- Thanks to everyone reporting onboarding, PDF reader, and Notebook issues in [Discord](https://discord.gg/zxQAYjReRv), [X](https://x.com/aipoch_ai), and [Discussions](https://github.com/aipoch/open-science/discussions).
- Thanks to [@roxi3906](https://github.com/roxi3906) for the refreshed first-run setup and Notebook model-destination sharing ([#4354](https://github.com/aipoch/open-science/pull/4354), [#4473](https://github.com/aipoch/open-science/pull/4473)).
- Thanks to [@nasus2002](https://github.com/nasus2002) for selection-based PDF search and cross-line phrase matching ([#4738](https://github.com/aipoch/open-science/pull/4738), [#4751](https://github.com/aipoch/open-science/pull/4751)).
- Thanks to [@Windy9796](https://github.com/Windy9796) for faster dense-PDF rendering ([#4740](https://github.com/aipoch/open-science/pull/4740)).
- Thanks to [@fengdwx](https://github.com/fengdwx) for incremental session journal writes ([#4630](https://github.com/aipoch/open-science/pull/4630)).
- Thanks to [@cyj1116](https://github.com/cyj1116) for the Windows update-toast fix and CLI timeout overrides ([#4723](https://github.com/aipoch/open-science/pull/4723), [#4722](https://github.com/aipoch/open-science/pull/4722)).
- Thanks to [@wen2zhou](https://github.com/wen2zhou) for Notebook kernel recovery during pending cleanup ([#4734](https://github.com/aipoch/open-science/pull/4734)).
- Thanks to [@daanveer-tech](https://github.com/daanveer-tech) for README benchmark documentation ([#4753](https://github.com/aipoch/open-science/pull/4753)).
