# Shared renderer components

Choose a component by what the user needs to do. Follow the linked design sections for visual and interaction details.

## PopoverPanel

Anywhere in the renderer that needs a quick edit, short explanation, or confirmation beside a control, compose `Popover`, `PopoverTrigger`, and [`PopoverPanel`](../src/renderer/src/components/ui/popover.tsx). Name the panel with `aria-label` or `aria-labelledby`, put content in `children`, and pass optional actions through `footer`. Use `arrow={false}` for an arrowless panel with the same body and footer. Adjust body spacing with `bodyClassName` and action alignment with `footerClassName`. Choose `layout="custom"` when the content root owns scrolling, grid layout, or contact with a split button. This keeps children directly inside the surface and preserves the anchor offset without an arrow. The caller owns translated copy, focus order, permissions, and effects. Use `AlertDialog` when a destructive action requires a modal decision. [Panel design](design.md#popoverpanel)

Persistent panels such as the image-edit composer can share `popoverPanelSurfaceClassName` and render `PopoverPanelFooter` as the final child of the panel, below its scrollable body.

## SourceEditor

Use [SourceEditor](../src/renderer/src/components/source-editor/SourceEditor.tsx) for multiline source documents that need line numbers, history, range navigation or syntax highlighting. Lazy-load the consuming editor. Pass a stable `documentId` per editing session, echo accepted edits in `value`, and return `false` from `onChange` to reject an edit. A new document or external text replacement resets history. Ranges use zero-based UTF-16 offsets in LF-normalized text. Line numbers start at `firstLine` (default 1). Line numbers and wrapping are the defaults. Use `fixedColumns` only for column-sensitive records or horizontal code review. Keep the view mounted across temporary preview switches to preserve selection, scroll and keyboard undo/redo. Use `selectRange` for navigation.

Use `SourceSurface` for lazy editing and `SourceReader` for permanent read-only documents. Enable `navigation` with the displayed scope and `diagnostics` only for complete editable drafts. Use `revealLine` or `revealRange` for passive navigation. Supply an accessible name through `contentAttributes`. Keep persistence, validation, completion UI and file access in the caller. Continue using `Textarea` for ordinary form fields.

Use [SourceDiffViewer](../src/renderer/src/components/source-editor/SourceDiffViewer.tsx) for read-only comparisons. Pass one row per physical source line, the original terminator separately, and translated notices at row boundaries. Keep Git hunk starts explicit. The viewer highlights the old and new sides independently and excludes gutter labels and notices from copied text. Git and tool excerpts use fixed columns. Tool edits have no file coordinates.

## SplitButton

For a primary action with a separate dropdown arrow, use [`SplitButton`](../src/renderer/src/components/ui/split-button.tsx). Keep options, permissions, and effects in the caller. [Composition and keyboard behavior](design.md#splitbutton)

## Context menus

Register right-click actions through the shared [action menu](../src/renderer/src/components/action-menu/index.ts). Use `ActionMenuTarget` within the existing `ActionMenuProvider` and supply the actions for that target. For iframe previews, verify a real Playwright right-click at non-100% Electron zoom. [Integration and test requirements](design.md#shared-context-menus)

## Tooltips on menu or dialog triggers

When a [`TooltipTrigger`](../src/renderer/src/components/ui/tooltip.tsx) shares a menu or dialog trigger, guard `onFocus` with `:focus-visible`. This keeps keyboard hints available and prevents the tooltip from reopening after a pointer dismissal. [Focus guard example](design.md#tooltip-on-menu-and-dialog-triggers)

## Alert

Use [Alert](../src/renderer/src/components/ui/alert/index.ts) for contextual messages (`inline`), recoverable regions (`card`) or startup blockers (`page`). For persistent status with expandable details, use `banner` with `title`, `detailsLabel` and custom `children`. Set `level` for severity. [Surface selection](error-surfaces.md#selection-rules) · [Alert API](design.md#alert-api)
