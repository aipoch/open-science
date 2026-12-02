## ✨ Highlights

- **Research films you can watch in 3D.** A completed conversation branch can now be turned into a narrated 3D scene video, and a new authoring skill prepares the exhibit assets so a session's own outputs can be placed in the scene. (#4790, #4802)
- **Research films from the browser.** The local web app can generate and export session films, and a paired browser plays them back in an isolated viewer that keeps the film's contents separate from your live session. (#4799, #4800, #4680)
- **A workbench for everything a session produced.** A new tab in the session workspace lists that session's artifacts — files, figures, tables and exports — grouped by the turn that produced them, with grid or list layout and a download-all action. (#4801)
- **Quick tasks you can see before you run them.** The research quick tasks now carry templated prompts: hover to preview the full prompt, fill in the placeholders, and edit the wording before it is sent. (#4824)
- **See what your Notebooks are doing — and stop it.** Local Notebook resources are grouped by project and session, offer open-session and stop controls, and a session that was shut down can be resumed with one click. (#4752, #4808)
- **More room to run at once.** The built-in Agent now needs about half the memory for the same work — two open sessions dropped from roughly 212 MiB to 112 MiB on Windows — and each additional delegated run from around 600 MiB to about 72 MiB. (#4838)
- **Literature overviews you can explore.** An overview now comes with a mind map beside the text: the article's own topics grouped into five research categories, each one carrying the supporting quotation and where it came from in the paper, and the whole map exports as a standalone SVG. (#4840)

## ⚠️ Scope & Safety

- **Exporting a research film from the browser fetches a rendering component on first use.** Generating a film in the local web app needs a headless browser component of roughly 100 MB, which is downloaded from the internet the first time you export and then cached on your machine. The download does not carry your session, but it needs a working connection the first time; plan for it before exporting on a restricted network. (#4799)
- **Paired-browser playback runs in an isolated document.** A film opened in a paired browser is handed to a sandboxed document that runs the film without network connections, form submissions, new windows, or control over the app. The viewer's own page comes from the app and admits only local nested documents, such as the scene frames a 3D film player uses. Playback therefore stays offline, and the film bytes are transferred into that document rather than loaded from a third-party host. (#4800)
- **Stopping Notebook resources ends work that is still running.** The stop control terminates the visible resources of the selected session: it first asks the resources to release themselves, retries once if the result is partial, then force-closes the original process trees that remain and verifies they are gone. Items that could not be stopped are reported with the reason instead of being silently dropped. (#4752)
- **In-app updates on macOS prepare a verified copy before installing it.** The update is reconstructed and verified in an installation-scoped cache before it replaces the installed app, so a preparation that fails leaves the installed app untouched. It needs extra free disk space while it runs, and the prepared copy stays cached until a later update replaces it. (#4793)
- **CodeBuddy sessions now run apart from each other.** To make sure a tool approval always reaches the session that asked for it, every CodeBuddy session gets its own runtime instead of sharing one. The cost is resident memory: two open CodeBuddy sessions keep roughly 790 MiB resident on Windows. (#4837)
- **A received package is material, not authority.** Importing a `.science` package through the command line or MCP does not authorize installing software, signing in, forking, running code, exporting data, or uploading files: the imported session is read-only, and continuing the work needs a fork you approve yourself. The import copies no provider, model, API key, or OAuth session into the receiving profile, and an SSH host password is typed into a hidden local prompt, so the agent can set and rotate it without ever seeing it. (#4832)

## 🚀 New Features

- A completed conversation branch can be rendered as a **3D scene video**: the agent plans the scenes, the exhibit is assembled, and the result is narrated and playable, with scene navigation buttons while an operation is replayed. (#4790, #4765)
- A **new authoring skill** prepares 3D exhibit assets, so the figures and models a session already produced can be placed into a scene. (#4802)
- 3D films require a **film-ready scene** first, so the app waits until the scene can actually be rendered instead of producing an empty film. (#4815)
- The **local web app** can now generate and export research films, including a self-contained player that can be shared on its own. (#4799)
- Research film generation and playback are exposed on the **web surfaces**, and a paired browser can generate and play a film without taking over the desktop app's session view. (#4680, #4800)
- The session workspace gains an **Artifacts tab**: everything a session produced, grouped by turn, shown in a grid or a list, with a single action to download the whole set. (#4801)
- The research quick tasks now use **templated prompts** — hover to preview the prompt, fill in the placeholders, and adjust the wording before sending. (#4824)
- **Local Notebook resources** are grouped by project and session in the local computer view, keep their kernel details and session totals, and offer open-session and stop controls, with one confirmed stop action covering the visible resources of a session. (#4752)
- A **Notebook session that was closed** can be resumed with a single click, and a memory refusal is now returned to the original Notebook call so that you and the agent read the same execution history. (#4808, #4752)
- With a Lab organization connected, **points billing** is displayed — the point scale, the organization wallet, the member allowance and the effective balance — together with each model's price multiplier, and models that your current Agent cannot drive stay visible with the reason stated. (#4750)
- **Magpie** model capabilities are now read from the catalog instead of assumed, so the context window, the maximum output size, the reasoning effort and image input support match what the model actually offers. (#4805)
- The image model catalog includes **MiniMax H3 Image Highspeed** in the regional catalogs. (#4820)
- The literature overview gains a **mind map** next to its text: article-specific topics are grouped into five research categories, picking one shows the topic detail with its verbatim quotation and source location, and the map can be zoomed and exported as a standalone SVG carrying the whole overview. Switching between the text and the map reuses the same overview and asks the model nothing extra. (#4840)
- The StepFun and Step Plan model lists now offer the released **Step 5** model — with a 1M context window, a 64K output limit, image input and five reasoning efforts — and select it by default, while the Preview build stays available as a separate choice. (#4848)
- A **research handoff can now be opened with an agent**. A `.science` package can be checked for readiness and imported into a profile through the command line or MCP, where it arrives as a read-only session; a fork then continues the work, and an import that is lost or times out is recovered with its operation ID instead of being repeated. The package's text is read as research material rather than as instructions. (#4832)
- The **command line and MCP now cover more of the local service**: opening a session in the browser, branch history and switching, archive and restore, versioned project file reads and uploads, Notebook history and per-session release, provider setup, SSH compute host management, and a guarded service start, stop, or restart. Every capability can also be called directly, and an npm update comes with a preflight that identifies the installed command line, the running backend, and the loaded MCP groups, so a restart lands on the right profile. (#4832)

## 🔧 Improvements

- Long Notebook histories load on demand and dependency analysis is faster, so a busy session opens without waiting for every run to be drawn. (#4749)
- Repeated prompt prefixes are cached on the Claude routes that support it, which lowers the input cost of continuing a long conversation. (#4810, #4817)
- The built-in Agent uses noticeably less memory for each running session, so more sessions can stay open at once. (#4816)
- macOS in-app updates reconstruct and verify the new app before installing it, so a failed preparation leaves the installed app untouched. (#4793)
- The update flow waits for the Windows cold-launch preparation to finish before reporting that the update is ready. (#4809)
- Sessions in a busy project start faster and recover on their own from transient metadata failures. (#4798)
- The per-turn schedule prompt no longer repeats guidance that the agent already has, which shortens every scheduled run. (#4804)
- Delegated runs that resolve to the same setup now **share one runtime**, so each additional run costs about 72 MiB instead of roughly 600 MiB. Runs that use a different specialist keep their own runtime, and a shared one is closed again after a few idle minutes. (#4838)
- Global search counts and pages in the database instead of loading every match into the app, so a large library returns a total and a single page of results without holding up other work. (#4846)

## 🐛 Bug Fixes

- PDF translation now writes back into the document in reading order, keeping tables, figures and code blocks where they belong, and a failed pass can be retried without calling the model again. (#4836)
- The find overlay is released when its window closes, and on Windows it now sits below the title bar with the search input aligned. (#4835, #4806)
- In-app updates on Windows hand file locking to the installer, so an update no longer fails while the app still holds a file open. (#4741)
- A provenance icon now explains itself on hover when the execution evidence behind it is incomplete. (#4803)
- The source preview and the Windows regression coverage are restored after the PDF reader was reorganized. (#4796)
- Two CodeBuddy sessions opened in the same folder could stall: a tool call in the older one waited for an approval that never arrived, and it held up the next session. Each CodeBuddy session now runs on its own, so an approval always reaches the session that asked for it while the other session keeps working. (#4837)
- Delegated runs set up through a local OpenCode installation could fail before the prompt ever reached the model, because the delegated run looked for a session record it never had. Delegated runs no longer read the parent session's records, so the prompt is delivered and the run answers. (#4843)
- Typing with an input method no longer leaves the composer in a stuck state: Enter sends the message instead of inserting a newline, and text that was pasted and then extended is no longer cut off when it is sent. (#4844)
- While the app waits for an answer, the composer no longer vanishes under an empty overlay or a stray resize handle. The request card appears as soon as it can be rendered, the draft stays visible in the meantime, and the handle disappears when there is nothing to resize. (#4847)
- When the Agent publishes an artifact and the request is rejected, the reason now names the artifact's source mode, the file name, and the optional literature fields, so the Agent can correct the call once instead of sending the same invalid request again. A rejected request still never reaches the write. (#4856)
- Attaching a PDF while you are already reading a document no longer shows two Reading headers: the conversation's linked documents and the draft's own PDF suggestion now share one scrollable row, and one control keeps the pending PDFs as attachments instead of linking them. (#4858)

## 🙏 Acknowledgements

- Thanks to everyone reporting research-film, Notebook, and PDF translation issues in [Discord](https://discord.gg/zxQAYjReRv), [X](https://x.com/aipoch_ai), and [Discussions](https://github.com/aipoch/open-science/discussions).
- Thanks to [@BobbyLin7](https://github.com/BobbyLin7) for the per-session Artifacts workbench and the faster global search ([#4801](https://github.com/aipoch/open-science/pull/4801), [#4846](https://github.com/aipoch/open-science/pull/4846)).
- Thanks to [@roxi3906](https://github.com/roxi3906) for the virtualized Notebook run history and faster dependency analysis ([#4749](https://github.com/aipoch/open-science/pull/4749)).
- Thanks to [@cyj1116](https://github.com/cyj1116) for templated quick-task prompts, the provenance hover tip, the Windows find overlay, and the composer input-method fix ([#4824](https://github.com/aipoch/open-science/pull/4824), [#4803](https://github.com/aipoch/open-science/pull/4803), [#4806](https://github.com/aipoch/open-science/pull/4806), [#4844](https://github.com/aipoch/open-science/pull/4844)).
- Thanks to [@wen2zhou](https://github.com/wen2zhou) for the Notebook resource grouping and stop controls, the leaner per-turn schedule prompt, and the actionable tool-argument recovery ([#4752](https://github.com/aipoch/open-science/pull/4752), [#4804](https://github.com/aipoch/open-science/pull/4804), [#4856](https://github.com/aipoch/open-science/pull/4856)).
- Thanks to [@liguohhh](https://github.com/liguohhh) for the Magpie model capability sync and the OpenCode metadata lookups ([#4805](https://github.com/aipoch/open-science/pull/4805), [#4798](https://github.com/aipoch/open-science/pull/4798)).
- Thanks to [@ShuangChenyue](https://github.com/ShuangChenyue) for the Lab points billing display and agent-aware model routing ([#4750](https://github.com/aipoch/open-science/pull/4750)).
- Thanks to [@guch96](https://github.com/guch96) for the one-click Notebook session resume and the agent-driven science package workflows ([#4808](https://github.com/aipoch/open-science/pull/4808), [#4832](https://github.com/aipoch/open-science/pull/4832)).
- Thanks to [@justemu](https://github.com/justemu) for research-film generation and playback on the web surfaces ([#4680](https://github.com/aipoch/open-science/pull/4680)).
- Thanks to [@kvlshah](https://github.com/kvlshah) for prompt caching on Anthropic Messages targets ([#4810](https://github.com/aipoch/open-science/pull/4810)).
- Thanks to [@octo-patch](https://github.com/octo-patch) for adding MiniMax H3 Image Highspeed to the regional image catalogs ([#4820](https://github.com/aipoch/open-science/pull/4820)).
- Thanks to [@aloneangel45](https://github.com/aloneangel45) for scene navigation in the operation replay player ([#4765](https://github.com/aipoch/open-science/pull/4765)).
- Thanks to [@Windy9796](https://github.com/Windy9796) for the PDF translation writeback that preserves reading order ([#4836](https://github.com/aipoch/open-science/pull/4836)).
- Thanks to [@daanveer-tech](https://github.com/daanveer-tech) for the refreshed first-time setup documentation ([#4797](https://github.com/aipoch/open-science/pull/4797)).
- Thanks to [@nasus2002](https://github.com/nasus2002) for the grounded literature overview mind map ([#4840](https://github.com/aipoch/open-science/pull/4840)).
