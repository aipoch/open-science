# Shared renderer components

Choose a component by what the user needs to do. Follow the linked design sections for visual and interaction details.

## PopoverPanel

Anywhere in the renderer that needs a quick edit, short explanation, or confirmation beside a control, compose `Popover`, `PopoverTrigger`, and [`PopoverPanel`](../src/renderer/src/components/ui/popover.tsx). Name the panel with `aria-label` or `aria-labelledby`, put content in `children`, and pass optional actions through `footer`. Use `arrow={false}` for an arrowless panel with the same body and footer. Adjust body spacing with `bodyClassName` and action alignment with `footerClassName`. Choose `layout="custom"` when the content root owns scrolling, grid layout, or contact with a split button. This keeps children directly inside the surface and preserves the anchor offset without an arrow. The caller owns translated copy, focus order, permissions, and effects. Use `AlertDialog` when a destructive action requires a modal decision. [Panel design](design.md#popoverpanel)

Persistent panels such as the image-edit composer can share `popoverPanelSurfaceClassName` and render `PopoverPanelFooter` as the final child of the panel, below its scrollable body.

## SplitButton

For a primary action with a separate dropdown arrow, use [`SplitButton`](../src/renderer/src/components/ui/split-button.tsx). Keep options, permissions, and effects in the caller. [Composition and keyboard behavior](design.md#splitbutton)

## Context menus

Register right-click actions through the shared [action menu](../src/renderer/src/components/action-menu/index.ts). Use `ActionMenuTarget` within the existing `ActionMenuProvider` and supply the actions for that target. For iframe previews, verify a real Playwright right-click at non-100% Electron zoom. [Integration and test requirements](design.md#shared-context-menus)

## Tooltips on menu or dialog triggers

When a [`TooltipTrigger`](../src/renderer/src/components/ui/tooltip.tsx) shares a menu or dialog trigger, guard `onFocus` with `:focus-visible`. This keeps keyboard hints available and prevents the tooltip from reopening after a pointer dismissal. [Focus guard example](design.md#tooltip-on-menu-and-dialog-triggers)

## Alert

Use [Alert](../src/renderer/src/components/ui/alert.tsx) for contextual messages, recoverable regions,
startup blockers and persistent status. Choose `variant` for layout and `level` for severity.
The owner handles translation, recovery and dismissal. [Alert API](design.md#alert-api)

Use `inline`, `card` (default) or `page` for standard messages with descriptions, actions or
diagnostics. Use `StandardAlertProps` when wrapping just these variants.

### Banner

Use `<Alert variant="banner">` above a preview or editor when the status stays visible and
users can inspect or edit details without moving the content below. Supply translated `title`,
optional `summary`, a `detailsLabel` naming the popup and the detail content as `children`.
Use `action` for an independent header control and `feedback` for persistent recovery.
Choose `bodyLayout="custom"` for an unpadded layout that manages its own scrolling.
Keep draft state in the caller across closes. Use `open` with `onOpenChange` to coordinate
with a workflow, or `defaultOpen` for an initial preference. Use `BannerAlertProps` for
banner wrappers and `AlertProps` for the union of all variants.
[Appearance and interaction](design.md#alert-banner) · [Recovery](error-surfaces.md#selection-rules)
