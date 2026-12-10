# Workspace pane E2E screenshots

Electron E2E captures from the pane interactions and regressions. The regression captures are produced by `e2e/workspace-pane-regressions.spec.ts`.

## Pane interactions

### Single session

![01-single-session](interactions/01-single-session.png)

### New conversation

![02-new-conversation](interactions/02-new-conversation.png)

### Open preview

![03-open-preview](interactions/03-open-preview.png)

### Switch session

![04-switch-session](interactions/04-switch-session.png)

### Session in preview

![05-session-in-preview](interactions/05-session-in-preview.png)

### Send from right

![06-send-from-right](interactions/06-send-from-right.png)

### Draft moved back

![07-draft-moved-back](interactions/07-draft-moved-back.png)

### Temporary drop strip

![08-temporary-drop-strip](interactions/08-temporary-drop-strip.png)

### Escape cancelled

![09-escape-cancelled](interactions/09-escape-cancelled.png)

### Outside cancelled

![10-outside-cancelled](interactions/10-outside-cancelled.png)

### Preview in conversation

![11-preview-in-conversation](interactions/11-preview-in-conversation.png)

### Conversation collapsed

![Sidebar stays open beside the preview session, with the conversation restore button on the left of the preview tabs](interactions/12-conversation-collapsed.png)

### Conversation restored

![13-conversation-restored](interactions/13-conversation-restored.png)

### Preview collapsed

![14-preview-collapsed](interactions/14-preview-collapsed.png)

### Preview restored

![15-preview-restored](interactions/15-preview-restored.png)

### Sidebar collapsed in the conversation tab row

![Sidebar expand button at the left end of the tab row](interactions/16-sidebar-collapsed-in-tab-row.png)

### Sidebar and conversation both collapsed

![Files preview fills the window width with one button to restore the conversation](interactions/17-sidebar-and-conversation-collapsed.png)

![After collapsing the sidebar, the selected preview session fills the window and its leading button restores the conversation pane](interactions/18-full-width-session.png)

## Regression journeys

### Dirty preview

![01-dirty-preview](regressions/01-dirty-preview.png)

### Close peer

![02-close-peer](regressions/02-close-peer.png)

### Draft controls

![03-draft-controls](regressions/03-draft-controls.png)

### Restart histories

![04-restart-histories](regressions/04-restart-histories.png)

### Search mention

![05-search-mention](regressions/05-search-mention.png)

### Session mention

![06-session-mention](regressions/06-session-mention.png)

### Edit history mention

![07-edit-history-mention](regressions/07-edit-history-mention.png)

### Search with unsent peer

![08-search-with-unsent-peer](regressions/08-search-with-unsent-peer.png)

### Peer message edit after tab switches

![The unsaved edit stays open in the right conversation after switching the left pane between Files and its conversation twice](regressions/09-peer-message-edit.png)

### Markdown preview at the end of the document

![The preview tab and file header stay visible above the last paragraph after scrolling past the end](regressions/10-markdown-scroll-boundary.png)
