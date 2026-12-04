## ✨ Highlights

- **Correct the agent while it is still working.** A follow-up sent with **Send now** now reaches the built-in Agent in the middle of a running turn instead of waiting for the next one, so a correction lands before the turn goes any further. Delivery is confirmed, and anything that could not be delivered stays in the queue for you to copy, remove, or send again. (#4912)
- **A failed turn can be retried without starting a new branch.** **Retry** on the latest failed turn now continues the original conversation and the original message, keeping the earlier output, the failure diagnostics, and the draft text and attachments that had not been sent. Editing a message still creates a revision when you want one. (#4395)
- **A team skill marketplace.** Your team can now publish its own skills: browse them by category in the Skill Marketplace, preview and install them, see which installed ones have an update, and share a local skill back to your team with its provenance intact. (#4866)
- **See what a turn cost in Team points.** When a model is served by a Team server, the points each call used — and the points the whole turn used — are shown in the message footer and in the context window dialog. (#4908)
- **MiniMax M4 is the default for new MiniMax connections.** New MiniMax connections select M4, with a 1,000,000-token context window, image input, five reasoning levels, and video input for the built-in Agent. Existing selections stay valid. (#4900)
- **Lab is now Team.** The team feature is renamed from Lab to Team across navigation, model pickers, settings, and the eight translated interfaces. Existing servers, cases, and skills keep working; the local sign-in has to be entered once more. (#4883)
- **A send that stalls no longer loses your message.** A message that cannot be saved is reported as **Message not sent**, the text and attachments go back into the composer, and a pending message stays visible when you switch projects and come back. (#4724)

## ⚠️ Scope & Safety

- **New independent scheduled tasks start with full access.** Independent scheduled tasks run without an interactive approval prompt, so a task created now starts with **Full access** instead of **Existing permissions only**. A saved permission profile, and a task bound to a conversation, keep the permissions they were given. (#4904)
- **Team skills are extensions from your team.** A team skill is a package your team published, and it is downloaded from that team's storage when you install it. Review a team skill the way you would review any other downloaded extension. Sharing a skill uploads it to your team's server. (#4866)
- **Team-hosted models report usage to the Team server.** A call made through a Team connection sends a per-call usage record to the Team server you signed in to, so the server can bill it and show the points it used. Signing out clears the locally cached totals. (#4908)
- **The Team sign-in is entered again after the rename.** Local Team sign-in details are kept under a new name, so a connection set up under Lab has to be created once more: the server address and the sign-in. Nothing else on the machine changes, and the credentials are still stored encrypted. (#4883)
- **Delegated runs that resolve to the same setup now share one process.** A delegated run that resolves to the same setup as an earlier one reuses that runtime instead of starting its own, which lowers the memory each additional run costs. The shared runtime is created under the same isolation and permission checks, and it is closed again after a few idle minutes. (#4887)

## 🚀 New Features

- A follow-up sent with **Send now** can now be delivered into the running built-in Agent turn. It is bound to the original run, takes priority over tool calls that have not started yet, and is published as a message of its own once the model has acknowledged it. If the acknowledgement is lost, the delivery is recovered when that is possible; otherwise the text stays in the queue with copy and remove actions, and a confirmed non-delivery falls back to the next-turn queue. (#4912)
- The Skill Marketplace gains a **Team** view next to the official one, with a category filter, live update badges for installed team skills, and a detail view for each skill. A team skill can be previewed before it is installed, and its contents are checked against the publisher's digest before it is committed. (#4866)
- A skill can be **shared with the team**: the packaged skill is uploaded to the team server, and the install receipt keeps its provenance, so a later update can be matched to the release it came from. (#4866)
- Team-hosted models now report **Team points** per call and per turn. The totals appear in the completed-turn usage popover and in the context window dialog, and they are looked up from the Team server only while you are reading them. (#4908)
- The MiniMax provider offers **MiniMax M4** with a 1,000,000-token context window, image input, and five reasoning levels; new MiniMax connections select it by default, and the built-in Agent accepts video input with it. (#4900)
- The local web interface now offers **Fork to continue** for an imported, read-only session, so a received research package can be continued from the browser. The copy is created under the same owner as the original, and the imported session stays read-only. (#4896)
- The side-chat close confirmation offers **Don't ask again**, so the confirmation can be dismissed for good instead of appearing on every close. The preference is only kept when you actually confirm the close. (#4886)
- The scheduled-task permission picker now shows a shield icon and a short description for each option, can be operated from the keyboard, and explains which permissions a task bound to a conversation inherits. (#4904)
- A standalone build can now be produced **without network access**: the bundled native components can be compiled from source instead of downloaded, and the packaged database engine can be supplied by the distributor. The build inputs and the macOS Keychain implications are documented for distributors. (#4833)

## 🔧 Improvements

- Delegated runs that resolve to the same setup now share one runtime for Codex and Pi as well, so an additional delegated run costs far less memory than before. A run that needs its own workspace or extra directories keeps its own runtime. (#4887)
- A shared research-film HTML file is about 77% smaller. The narration is compressed losslessly, and the audio that plays back is identical to the one that was recorded. (#4879)
- A research film is now grounded in the scene you selected. The film uses the live exhibit list of that scene, keeps its actual controls — including projecting a printed figure into the 3D view — and opens with the scene's own name and colours. (#4828)
- The literature mind map is easier to read in a narrow panel: the explanation of the selected topic now opens directly below it, the map no longer pushes the explanation out of view, and a keyboard-focused node scrolls into sight. (#4880)
- Whole-window search now expands only the collapsed sections that actually match, keeps your place in the transcript, and lets you collapse a section again while the search is open. (#4878)
- A queued follow-up is now delivered while a side chat is open: the parent conversation dispatches on its own instead of waiting for the side chat to finish. (#4901)
- The composer now offers **Stop** while a follow-up is being sent, so a message that is still being prepared can be withdrawn and its draft returned. (#4875)
- The Discord invitation in Settings and in the GitHub issue chooser now points at the current community server. (#4884)

## 🐛 Bug Fixes

- **Retry** on the latest failed turn now continues the original conversation, message, and turn instead of starting a revision branch, keeping the earlier output, the failure diagnostics, and the unsent draft text and attachments. (#4395)
- A send that stalled no longer leaves the composer busy without an explanation: the message is reported as **Message not sent**, the text and attachments return to the composer, and the pending message stays visible when you switch projects and come back. (#4724)
- An interrupted transfer to the local runtime could fail with a misleading authorization error even after the file had been written, and could leave the session unable to send again. The transfer now has its own lifetime, and the failure is reported for what it is. (#4854)
- Local failures were reported with the provider's own labels, so a problem on your own machine looked like a model or quota error. Local and upstream failures are now told apart. (#4854)
- An existing Codex conversation could open with its full history but refuse every follow-up after the managed Codex runtime was updated. Such sessions are recovered instead, and the transport setting no longer switches itself silently. (#4855)
- A Notebook call made after you edited an earlier message was rejected with the earlier request's error, so the session kept refusing to run it. A fresh request on the current branch is now accepted. (#4865)
- A follow-up sent on a Codex thread could fail while the app refreshed its Notebook credentials, because the thread was still closing. The refresh now waits for the same thread and retries only that case. (#4865)
- The completion message for a finished research film stayed unread after you opened its card. It is now marked as read, and the count in the bell drops accordingly. (#4871)
- Stopping a Plan could leave the session unable to resume, delegated work could not be reopened after a switch to shared processes, and a Notebook memory tool could stop being offered after a credential refresh. Each of these is recovered now. (#4873)
- One session's broken artifact reference could block the export of another, healthy session in the same project. The completeness check is now scoped to the session being exported. (#4877)
- Plan feedback could be attached to the wrong message branch, so feedback written on one branch showed up on another. Feedback is now bound to the branch it was written on. (#4889)
- A cancelled tool activity made the message snapshot unreadable, which cost every artifact version that shared that snapshot its message view. Cancelled activities are now accepted. (#4897)
- A live session could be released by the idle timer between the moment the app prepared a send and the moment the request arrived, so the send failed before the model was reached. The session is now restored automatically in that window. (#4899)
- A macOS update could refuse to install because an external program — for example an image viewer that had the app's file open — was reading the installed copy. Such a reader no longer blocks the update, and the prepared copy is re-checked before it is put in place. (#4906)
- A recovered desktop error reported that the event buffer had overflowed without saying what filled it. The report now includes the counts and sizes that caused it. (#4910)
- A memory refusal dialog could not reach the Notebook resources of another project, so the running resources stayed out of reach. The workspace's compute view opens from the dialog and shows them. (#4911)

## 🙏 Acknowledgements

- Thanks to everyone reporting conversation, Notebook, research-film, and update issues in [Discord](https://discord.gg/zxQAYjReRv), [X](https://x.com/aipoch_ai), and [Discussions](https://github.com/aipoch/open-science/discussions).
- Thanks to [@ShuangChenyue](https://github.com/ShuangChenyue) for the team skill marketplace and sharing, the rename of Lab to Team, and the Team points shown in the call history ([#4866](https://github.com/aipoch/open-science/pull/4866), [#4883](https://github.com/aipoch/open-science/pull/4883), [#4908](https://github.com/aipoch/open-science/pull/4908)).
- Thanks to [@cyj1116](https://github.com/cyj1116) for the whole-window search that opens only what matches, and the side-chat close confirmation that can be dismissed for good ([#4878](https://github.com/aipoch/open-science/pull/4878), [#4886](https://github.com/aipoch/open-science/pull/4886)).
- Thanks to [@liguohhh](https://github.com/liguohhh) for the stalled-send recovery, the runtime payload transfer lifecycle, the Codex session recovery, and the scheduled-task permission default ([#4724](https://github.com/aipoch/open-science/pull/4724), [#4854](https://github.com/aipoch/open-science/pull/4854), [#4855](https://github.com/aipoch/open-science/pull/4855), [#4904](https://github.com/aipoch/open-science/pull/4904)).
- Thanks to [@wen2zhou](https://github.com/wen2zhou) for the composer steering that reaches a running turn, the retry that continues a failed turn, the session-scoped export check, the restore of detached sessions, the macOS update that tolerates an external reader, and the Notebook resources behind a memory refusal ([#4912](https://github.com/aipoch/open-science/pull/4912), [#4395](https://github.com/aipoch/open-science/pull/4395), [#4877](https://github.com/aipoch/open-science/pull/4877), [#4899](https://github.com/aipoch/open-science/pull/4899), [#4906](https://github.com/aipoch/open-science/pull/4906), [#4911](https://github.com/aipoch/open-science/pull/4911)).
- Thanks to [@EC-cyber258](https://github.com/EC-cyber258) for grounding the research film in the scene you selected ([#4828](https://github.com/aipoch/open-science/pull/4828)).
- Thanks to [@nasus2002](https://github.com/nasus2002) for the literature mind map that keeps the selected topic in view ([#4880](https://github.com/aipoch/open-science/pull/4880)).
