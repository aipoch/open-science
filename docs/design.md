# Open-Science shadcn/ui Design Specification

This specification defines the Open-Science workspace design system. The design system is based on shadcn/ui, Radix primitives, Tailwind CSS variables, and semantic tokens. Use shadcn semantic tokens (`bg-background`, `text-foreground`, `bg-card`, and so on) by default. Use workspace tokens (`bg-bg-10`, `text-text-000`, and so on) only for the named surfaces listed in **Workspace Tokens** and the component guidelines below. The canonical token values live in `src/renderer/src/assets/main.css`.

This document records reusable UI/UX rules only. It must not include sample project names, sample tasks, dataset names, organization IDs, personal email addresses, concrete model product names, or third-party brand copy.

## shadcn Baseline

### components.json

```json
{
  "$schema": "https://ui.shadcn.com/schema.json",
  "style": "radix-nova",
  "rsc": false,
  "tsx": true,
  "tailwind": {
    "config": "",
    "css": "src/renderer/src/assets/main.css",
    "baseColor": "neutral",
    "cssVariables": true,
    "prefix": ""
  },
  "aliases": {
    "components": "@/components",
    "utils": "@/lib/utils",
    "ui": "@/components/ui",
    "lib": "@/lib",
    "hooks": "@/hooks"
  },
  "iconLibrary": "lucide"
}
```

- Use `cssVariables: true`; expose all colors, radii, rings, through CSS variables.
- Use `neutral` as the `baseColor`; the Open-Science deep green should only appear through semantic tokens such as `--primary` and `--ring`.
- Use the `.dark` class to override shadcn tokens in dark mode. Components must use tokens from this specification only; do not invent new color variable names outside the shadcn and workspace token sets defined here.
- Prefer shadcn components for new UI: `Button`, `Dialog`, `DropdownMenu`, `Select`, `Input`, `Textarea`, `Card`, `Separator`, `ScrollArea`, and `Tooltip`.

### CSS and theme authority

`src/renderer/src/assets/main.css` defines the Tailwind imports, dark variant, `@theme inline`
registrations, `:root` light palette and `.dark` overrides. Use those definitions directly.
Workspace sidebar styling uses registered workspace and semantic colors. Register and document
any new color role before using it.

## Theme Tokens

Light surfaces use warm off-white backgrounds, white cards and deep-green primary controls.
Dark surfaces use the corresponding semantic overrides in `main.css`. `--background`, `--card`,
`--popover`, `--foreground`, `--muted-foreground`, `--primary` and `--ring` describe roles, not
interchangeable literal colors. The workspace tokens below describe their surface assignments.

## Token References

### Token Usage Rules

1. Default to shadcn semantic classes for new UI: `bg-background`, `text-foreground`, `bg-card`, `bg-accent`, `text-muted-foreground`, and so on.
2. Use workspace classes only where this document names a workspace surface (shell, sidebar rows, composer, session menus, markdown blocks, and similar).
3. Add color roles only when an existing semantic token cannot preserve the intended meaning and visual value. Register the role in `main.css` and document it here before using it in components.

### shadcn Semantic Tokens

| Token                     | Tailwind class                  | Usage                                         |
| ------------------------- | ------------------------------- | --------------------------------------------- |
| `--background`            | `bg-background`                 | Home page root and generic shells             |
| `--foreground`            | `text-foreground`               | Primary text on shadcn surfaces               |
| `--card`                  | `bg-card`                       | Cards, viewer panels, elevated surfaces       |
| `--popover`               | `bg-popover`                    | Menus, selects, popovers                      |
| `--secondary` / `--muted` | `bg-secondary`, `bg-muted`      | Weak containers and secondary buttons         |
| `--accent`                | `bg-accent`                     | Hover states, active tabs, Home list rows     |
| `--muted-foreground`      | `text-muted-foreground`         | Helper text and weak icons                    |
| `--border` / `--input`    | `border-border`, `border-input` | Borders and input outlines                    |
| `--ring`                  | `ring-ring`                     | Focus ring and active indicators              |
| `--primary`               | `text-primary`, `bg-primary`    | All primary actions, active states, and links |

### Workspace ↔ shadcn Equivalence

Workspace tokens share the same visual intent as several shadcn tokens. Workspace surfaces use the workspace class explicitly.

| Workspace token        | Tailwind class      | shadcn counterpart   | Usage                                                               |
| ---------------------- | ------------------- | -------------------- | ------------------------------------------------------------------- |
| `--bg-10`              | `bg-bg-10`          | `--background`       | Workspace shell, conversation, message scroller, preview background |
| `--bg-000`             | `bg-bg-000`         | `--card`             | Composer, dialogs, session menus, markdown table/code surfaces      |
| `--bg-200`             | `bg-bg-200`         | `--muted`            | Weak action surfaces, composer dock, code block body                |
| `--bg-300`             | `bg-bg-300`         | `--accent`           | Sidebar row hover/active, user message bubble, table headers        |
| `--text-000`           | `text-text-000`     | `--foreground`       | Primary workspace text                                              |
| `--text-100`           | `text-text-100`     | `--muted-foreground` | Secondary labels, menu text, placeholders                           |
| `--border-ink-channel` | `border-border-200` | `--border`           | Hairlines, separators, dialog/menu borders via opacity utilities    |

### Workspace Tokens

Workspace-only tokens without a shadcn counterpart, plus shadow tokens. For shared surface colors, see **Workspace ↔ shadcn Equivalence** above.

| Token                               | Tailwind class                                                                         | Light value                                                       | Usage                                                |
| ----------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------- |
| `--bg-400`                          | `bg-bg-400`                                                                            | `hsl(45 10% 88%)`                                                 | Sidebar row action hover                             |
| `--text-300`                        | `text-text-300`                                                                        | `hsl(43 3% 38%)`                                                  | Quiet metadata, action icons and loading dots        |
| `--rail-card-bg`                    | `bg-rail-card-bg`                                                                      | `hsl(0 0% 100%)`                                                  | Sidebar rail card                                    |
| `--danger-foreground`               | `text-danger-foreground`                                                               | `hsl(0 0% 100%)` (dark: `hsl(0 30% 14%)`)                         | Labels on filled `bg-danger-000` surfaces            |
| `--danger-000` / `--danger-900`     | `text-danger-000`, `bg-danger-900`                                                     | `hsl(0 45% 38%)`, `hsl(0 55% 95%)`                                | Destructive session menu and dialog actions          |
| `--action-panel-toggle`             | `text-action-panel-toggle`                                                             | `hsl(0 0% 42%)`                                                   | Collapsed preview toggle                             |
| `--surface-control-hover`           | `hover:bg-surface-control-hover`                                                       | `hsl(38 20% 90%)`                                                 | Header icon control hover                            |
| `--message-user-text`               | `text-message-user-text`                                                               | `hsl(0 0% 12%)`                                                   | User message bubble text                             |
| `--diff-added-*`                    | `bg-diff-added-surface`, `bg-diff-added-highlight`, `text-diff-added-foreground`       | Light green surfaces with `hsl(145 60% 24%)` foreground           | Added Version-diff rows, inline spans, and markers   |
| `--diff-removed-*`                  | `bg-diff-removed-surface`, `bg-diff-removed-highlight`, `text-diff-removed-foreground` | Light red surfaces with `hsl(0 55% 32%)` foreground               | Removed Version-diff rows, inline spans, and markers |
| `--shadow-card`                     | `shadow-card`                                                                          | `0 0 0 1px rgb(10 10 10 / 0.06), 0 4px 24px rgb(10 10 10 / 0.04)` | Sidebar rail card and composer dock                  |
| `--shadow-card-opaque`              | `shadow-card-opaque`                                                                   | `0 0 0 1px rgb(10 10 10 / 0.08), 0 8px 28px rgb(10 10 10 / 0.1)`  | Composer form                                        |
| `--shadow-menu` / `--shadow-dialog` | `shadow-menu`, `shadow-dialog`                                                         | `0 2px 8px rgb(0 0 0 / 0.08)`, `0 8px 32px rgb(10 10 10 / 12%)`   | Menus and modal dialogs                              |
| `--shadow-notice`                   | `shadow-notice`                                                                        | `0 2px 4px rgb(10 10 10 / 0.08), 0 6px 12px rgb(10 10 10 / 0.08)` | Floating notices and snackbars                       |
| `--shadow-sheet`                    | `shadow-sheet`                                                                         | `0 4px 24px rgb(10 10 10 / 0.04)`                                 | Borderless document sheets (SKILL.md panel)          |

Shared `text-100/200/300` and muted text retain ordinary-text contrast on the full workspace
surface ramp, including hover surfaces. Their icon consumers share that stronger hierarchy.
The success foreground and destructive accent also support small counts and custom status prose
on tinted surfaces; a shared color that conveys text cannot be calibrated for icons alone.
Primary and filled destructive actions use 90% hover backgrounds so inverse labels retain text
contrast. Filled danger controls pair `bg-danger-000` with `text-danger-foreground`; soft destructive Button
and Badge variants use the existing strong failure text roles instead of their background accent.

Notebook standard ANSI foreground/background roles (`--notebook-ansi-*`) use `light-dark()` and
follow the element's local `color-scheme`. Explicit backgrounds use paired tints; faint SGR spans
retain 90% opacity so recorded diagnostic text stays readable. Recorded escapes and persisted
output remain unchanged. Read-only Shiki lines select their dual-theme colors by the same local
scheme, using GitHub's high-contrast palettes on inset code surfaces. Replay fixes its scheme and
semantic surface/text pairs to light even when embedded in a dark application.
The [CSS Color specification](https://www.w3.org/TR/css-color-5/#light-dark) defines this selection
by the element's used color scheme; it does not require changing the application theme.

### Settings Status and Category Tokens

Settings views use named aliases for categorical data and host status. The aliases in `main.css`
resolve to established Tailwind palette values. Keep each semantic foreground paired with its
surface and local theme. Status foregrounds on theme-changing surfaces must include their matching dark role;
fixed light status blocks retain their paired light surface and foreground. The warning foreground
uses amber-800 for readable copy on tinted surfaces.

| Semantic role        | Tailwind classes                                                                                                                                                                                                                                   | Usage                                          |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Storage categories   | `bg-storage-artifacts`, `bg-storage-compute`, `bg-storage-content`, `bg-storage-literature`, `bg-storage-delegation`, `bg-storage-runtime`, `bg-storage-uploads`, `bg-storage-notebooks`, `bg-storage-execution-evidence`, `bg-storage-workspaces` | Disk-usage bar segments and legend swatches    |
| Success surface      | `bg-status-success-surface`, `text-status-success-foreground`                                                                                                                                                                                      | Reachable Compute host icon and badge          |
| Success accent       | `bg-status-success-accent/10`, `text-status-success-accent-foreground`                                                                                                                                                                             | Completed storage migration icon               |
| Failure surface      | `bg-status-failure-surface`, `text-status-failure-foreground`                                                                                                                                                                                      | Failed Compute host icon and badge             |
| Failure detail       | `border-status-failure-border`, `bg-status-failure-subtle/50`, `text-status-failure-accent`, `text-status-failure-strong`                                                                                                                          | Compute probe failure panel                    |
| Info surface         | `bg-status-info-surface`, `text-status-info-foreground`                                                                                                                                                                                            | Informational notices (e.g. "update the app")  |
| Warning surface      | `bg-status-warning-surface`, `text-status-warning-foreground`                                                                                                                                                                                      | Transient / retryable error notices            |
| Dark status variants | `dark:*-status-success-dark-*`, `dark:*-status-failure-dark-*`, `dark:*-status-info-dark-*`, `dark:*-status-warning-dark-*`                                                                                                                        | Preserve the existing dark-mode status palette |

Do not use these tokens as general brand accents. Storage colors distinguish categories; status
colors communicate a successful or failed probe/migration result.

### Named Layer Tokens

| Token                     | Tailwind class    | Value  | Usage                                                                |
| ------------------------- | ----------------- | ------ | -------------------------------------------------------------------- |
| `--z-index-modal`         | `z-modal`         | `50`   | Standard portaled modal layer (e.g. the notification center popover) |
| `--z-index-toast`         | `z-toast`         | `40`   | Background notices and undo snackbars below modal backdrops          |
| `--z-index-markdown-menu` | `z-markdown-menu` | `200`  | Streamdown Mermaid and table format menus above fullscreen content   |
| `--z-index-titlebar`      | —                 | `1000` | Windows application menu row above renderer overlays                 |

Shared `Dialog` and `AlertDialog` own modal stacking through `overlay-layer.ts`.
Their root advances the inherited layer by 20 (the first modal is 60); Select,
DropdownMenu, Popover and Tooltip use the intermediate +10 layer. React context
survives portals, so a child confirmation or menu remains above its owning modal.
Expanded workbench previews provide the same scope without remounting their content.
Use these shared primitives instead of importing Radix dialogs directly or adding
surface-specific z-index overrides. Existing standalone floating styles remain unchanged.

Background notices share `z-toast`: action toasts, the notification stack, persistent storage
recovery alerts, live message notices and their error fallback. Modal backdrops must cover these
notices while the background is blocked. Inline errors stay within their owning surface. Preserve
existing notice lifetimes and Undo deadlines when a modal opens.

Settings owns a foreground Undo host inside its dialog focus scope, above the panel and centered
at the viewport top. A stable portal container moves between that host and the background stack;
opening or closing Settings does not remount receipts or restart their countdowns. Other blocking
presentations continue to cover and disable Undo. The mobile Settings navigation drawer hides
and makes the foreground host inert until the drawer closes, without remounting receipts. The viewport-sized dialog boundary has no
transform or clipping; the inner Settings panel retains its own size, clipping and animation.

Quit-cancellation recovery is an explicit foreground exception: its owner mounts it outside the
inert base presentation at layer 70 so Retry and Dismiss remain reachable over Settings. It does
not use the background notice layer.

Body-portaled selection controls must respect `inert` and `aria-hidden` on their source ancestors.
Hide them while that source is inactive and restore them if the original selection remains valid.
Active-dialog menus and other foreground child layers retain their own ordering.

### Border Opacity

| Context                   | Light                   | Dark                         |
| ------------------------- | ----------------------- | ---------------------------- |
| Hairline / card ring      | `hsl(60 2% 12% / 0.1)`  | `hsl(53 12% 87% / 0.1)`      |
| Dialog border             | `hsl(60 2% 12% / 0.15)` | `hsl(53 12% 87% / 0.05-0.1)` |
| Split-pane divider        | `hsl(60 2% 12% / 0.2)`  | `hsl(53 12% 87% / 0.1)`      |
| Dropdown / outline button | `hsl(60 2% 12% / 0.3)`  | `hsl(53 12% 87% / 0.15)`     |
| Default input border      | `hsl(60 2% 12% / 0.4)`  | `hsl(53 12% 87% / 0.15)`     |

### Key Colors

Read current light/dark values from `:root` and `.dark` in `main.css`. Page background uses
`--background`, primary text `--foreground`, secondary/helper text `--muted-foreground`, cards
`--card`, menus `--popover`, actions `--primary`, and focus feedback `--ring`. Workspace-specific
roles remain explicit in the tables above.

## Style Guidelines

### Typography

- Global body text: `text-sm leading-5` or `text-base leading-6`, depending on page density. Long-form workspace content uses `text-[15px] leading-[1.625]`.
- Home brand title: `text-[26px] leading-none font-medium`.
- Section heading: `text-[17px] leading-6 font-medium`.
- Dialog title: `text-lg font-semibold`.
- Form label: `Label` + `text-sm font-medium`.
- Helper copy: `text-xs text-muted-foreground` or `text-sm text-muted-foreground`.
- Table small text: `text-[11px] leading-[1.625]`; identified table headers use `font-semibold`. Parsed PDF table previews follow the source-preserving rules below because extracted cells do not identify headers.
- Do not use negative letter spacing or viewport-driven font sizing.

### Radius

- Global base: `--radius: 0.5rem`.
- Small buttons, tabs, and toolbar buttons: `rounded-md`, approximately `6px`.
- Inputs, shared menu items, and navigation items: `rounded-lg`, `8px`.
- Cards / viewer panels: `rounded-lg`; viewer radius is `8px`.
- Dialog: `rounded-xl`, `12px`; shared DropdownMenu / Select content: `rounded-[15px]` around `8px` items with `6px` padding and a `1px` border.
- Composer: `rounded-2xl`, `16px`.
- Pills, drag handles, and status dots: `rounded-full`.
- Nested corners follow the inset: outer radius approximately equals inner radius plus padding and border. For example, Notebook figure cards use `16px` around an `8px` image inset by `8px`; flush-clipped images inherit their container radius.

### Background and Elevation

- Page root: `bg-background text-foreground` on Home and generic shells; workspace shell surfaces use `bg-bg-10`.
- Standard Card uses `bg-card text-card-foreground` and its shared ring treatment; see the Card section.
- Large viewer panel: `bg-card rounded-lg shadow-sm`; a single ring shadow may replace an explicit border.
- Shared control hover / open: `bg-muted text-foreground`; content-level active surfaces may use `bg-accent text-accent-foreground` where specified.
- Weak container: `bg-muted/50`.
- Inline code / resource reference: `bg-accent/50 text-primary rounded-md px-1.5 py-0.5 font-mono text-sm`.
- Workspace shell surfaces use `bg-bg-10`; white workspace surfaces use `bg-bg-000`.
- Sidebar row hover/active states use `hover:bg-bg-300` and active `bg-bg-300`.
- Session action menu items use `data-[highlighted]:bg-bg-200 data-[highlighted]:text-text-000`; destructive highlights use `data-[highlighted]:bg-danger-900`.
- Detached island panel: a narrow auxiliary column that must read as separated from its neighbors while staying visually unified with them (reference: the global-search advanced filter column) keeps the standard white surface — `bg-bg-000`, `rounded-xl`, `shadow-menu`, no border — and sits inside a `bg-bg-200` gutter track with equal margins on all four sides, so the light-gray spacing supplies the separation instead of a contrasting fill. The gutter track is rounded on its left side only (`border-radius: var(--radius-xl) 0 0 var(--radius-xl)`) so it flows into the dialog edge on the right. The island stretches to the full height of its track.
- Do not use large brand-color surfaces. Deep green is reserved for links, focus, status dots, active states, and primary actions.

### Shadows

- Dropdowns use `shadow-menu`; its light/dark values live in `main.css`.
- Dialogs use the shared `dialog-chrome` elevation (`shadow-dialog`).
- Settings uses its shared dialog surface and `shadow-dialog`.
- Composer forms use `shadow-card-opaque`; viewer and card owners select the documented semantic elevation for their surface.
- Workspace card surfaces use `shadow-card`; composer forms use `shadow-card-opaque`; session menus use `shadow-menu`; rename and delete dialogs use `shadow-dialog`. Borderless in-transcript document sheets use `shadow-sheet` (the ringless card elevation, since a 1px ring shadow reads as a border).
- Do not stack more than two decorative shadow layers on one surface, including a ring used as a permanent border. Prefer background, border opacity, and spacing for hierarchy. Keyboard-only focus rings are accessibility feedback and are exempt from the decorative-layer count; retain them. The shared shadow tokens in `src/renderer/src/assets/main.css` are authoritative in both themes. A three-layer decorative shadow is an implementation defect, not an exemption.

### Focus / Disabled

- Use `focus-visible:keyboard-focus` for shared buttons, conversation controls and message actions. It draws a 2px solid `--ring` outline with a 2px offset, appears immediately, and remains visible in forced-colors mode. The global `:focus-visible` fallback uses the same treatment; other composite controls retain their owner-specific focus styling. Do not remove outlines without an equally visible replacement.
- The composer text editor uses its caret without an additional inner focus outline; retain `outline-none focus-visible:outline-none` and native keyboard traversal. Unmodified Escape from a keyboard-focused control returns to the available message composer; a focused informational tooltip closes and returns to the composer in that same keypress, while menus, dialogs, editable fields, IME composition and other existing Escape handlers keep priority.
- Preview tab labels and their active close button are separate keyboard targets. Content wrappers with focusable child controls use `tabIndex={-1}`; they must not create an extra Tab stop that paints only a clipped line. Notebook kernel buttons use the inset focus treatment.
- Inside clipped scrollers or flush expandable rows, add `focus-visible:-outline-offset-2` so the full outline stays inside the control. Do not remove the focus indicator to hide clipping.
- Horizontal chip/tab rails reveal the entire keyboard-focused control with nearest scrolling and disable their edge fade while a child is `:focus-visible`. Keep real scroll regions and keyboard resize handles focusable; skip only structural content wrappers.
- Inputs use semantic `ring` feedback from their shared component.
- Disabled controls use `disabled:pointer-events-none disabled:opacity-50`; shared buttons also use `touch-manipulation`.
- **Exception — a disabled control that must explain _why_:** a natively `disabled` element receives no pointer events, so a `Tooltip` on it never opens. When the disabled state needs an on-hover explanation (e.g. the agent-framework Uninstall button when the runtime is not app-managed or is the active backend), render it as `aria-disabled` + `opacity-50 cursor-not-allowed` with a neutralized `onClick` instead of the native `disabled` attribute, so it keeps the greyed look yet stays hoverable as the tooltip trigger. Reserve this for standing (non-transient) reasons; transient busy states (in-flight install/detect) still use native `disabled` with no tooltip.
- Sidebar buttons and icon triggers may use `cursor-pointer`; decorative row wrappers provide hover/active styling only and must not imply a click target outside the nested button.
- Rows with a primary action must make the entire highlighted area clickable, including padding and metadata. Extend the native button with an absolutely positioned `::after` inside a relative row; keep independent actions above it with `relative z-10` (or existing absolute positioning). Disabled primary actions must not retain an active extension; disabled secondary buttons keep pointer events so clicks cannot pass through to the primary action. Keep editors outside the extended target and preserve native keyboard activation.
- Hover, focus, and active states must not change width, height, padding, or border width.

### Motion

- Menu, option, and navigation hover highlights update immediately; do not animate their background or foreground colors.
- Inline action reveal: `transition-opacity duration-150`, default `opacity-0`, then `opacity-100` on hover or focus-visible. Keyboard focus reveals the action immediately (`focus-within:transition-none` for an action group).
- Keep purposeful transforms and dialog entry/exit motion, with reduced-motion support.
- Session row action reveal uses `transition-opacity duration-200 ease-out`; its hover colors update immediately.
- A Session generating a research film rests its film mark in the action slot. On hover or keyboard focus (`:focus-visible`) the mark slides left over `150ms` and the action reveal waits `100ms` before fading in and enabling pointer hits; on leave the action drops pointer hits immediately while fading out and the mark returns after `200ms`, so the two never overlap. Reduced motion skips both transitions, which swaps them instantly.
- Dialog open: `data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95`.
- Dialog close: `data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95`.
- Overlay: `fade-in-0 / fade-out-0`; the light scrim is `rgb(0 0 0 / 0.5)`.
- Transform motion is limited to tooltips and opted-in information previews, dialogs, sheets, collapsible content, anchored annotation controls, subtle button feedback, the message-center bell on fresh unread arrivals, Smart Collection result transfers, and the tab selection indicators described below, and must respect `motion-reduce`.
- Shared Tooltips and information previews marked `hover-bubble` enter from their Radix-computed anchor over 240ms: scale grows smoothly from 0.9 to 1 while opacity increases from 0 to 1, without moving their triggers. Scale must never exceed 100%; do not add overshoot or rebound. Only delayed tooltips animate; immediate openings within the shared skip window appear without entry motion. Session and CSL style previews follow the same rule using their existing group warm windows, and keyboard openings remain immediate. Switching between CSL styles preserves the 320px preview width without replaying scale motion. Tooltips and information previews close immediately, with pointer events disabled while closed, so outgoing hints and cards neither overlap the next preview nor retain a Radix dismissable layer that consumes Escape. Owners that unmount content directly (evaluation details) retain immediate dismissal. Reduced motion disables these animations. Preserve information-preview hover delays, pointer leave grace, focus/keyboard behavior, dimensions and collision handling. Click-only Popovers, hover action menus, annotation panels, native `title` hints and moving run-mark previews retain their own presentation.
- Annotation controls group navigation, marking, region actions and history with quiet dividers. Their anchored panels enter over 160ms with opacity and a 6px translation away from the trigger, and exit over 100ms without scaling their content. Mark type and color controls use compact square rows under group labels; the disclosure chevron rotates with the open state. The split annotation button applies the current type/color on the left and opens its palette on right-side hover (120ms intent, 180ms leave grace) or click; the disclosure half uses stronger hover shading. Hover opening preserves document focus, while click/keyboard opening retains normal popover focus behavior. Selection actions appear with a 3px offset only on entry; scroll-driven positioning stays immediate. Reduced motion uses a 100ms entry / 75ms exit opacity fade. Hover, selection and focus feedback remains immediate.
- A user-started Smart Collection update or re-analysis opens the screening view after any required cost confirmation, with a loading state while the start receipt is pending. The running/queued or paused header progress control also opens it without starting or resuming work; Pause remains separate and stops actual analysis. Resume and Retry continue the same run and only its pending or failed papers, preserving the original selection, committed successes and cumulative usage; there is no display-only pause. A top-left Back to results control returns to the preserved results/search controls, including during startup. A late receipt never reopens a view the user has left. Completion stays visible until manual Back. Resume validates the saved rule, model policy, paper digests and completed results before dispatch; changed inputs or incomplete historical checkpoints require explicit re-analysis. Existing run/item states and database fields are reused. Automatic request budgets remain cumulative; reaching the existing per-run automatic cap requires the separately labelled Continue in a new run action. Focus moves to Back on entry and to the results region on manual return.
- Live screening updates stay within the progress subscribers; the Library retains its settled result snapshot until analysis pauses or ends. Unchanged collection counts preserve the sidebar array identity. The Library memoizes its PDF preview with stable callbacks so unrelated parent renders do not descend into the preview; changes to the preview item or reading action dependencies still propagate. This does not suppress PDF resizing, annotation updates, or file changes.
- The screening view transfers visible candidates to four fixed destination piles: AI matches, Not matched, Needs review, and Failed / unavailable (the full explanation remains on hover). All headings use a fixed single-line height and both empty and populated cards use 118px height. Missing-evidence placeholders go to Failed / unavailable because no model evaluation occurred; they remain Not evaluated in the results table. Each group shows its actual count and latest paper; its heading expands up to four recent papers. Read at most six recent committed items per group (24 total), so a long streak in one group cannot erase another group's preview. No new classification state or persisted data is introduced. Limit candidates to four; 650ms incoming flights remain readable independently of inference throughput; list reordering takes at most 240ms, and counts reconcile immediately without a playback backlog. Committed item results notify the renderer without waiting for the four-result aggregate metadata batch: the first notification is immediate, and a 250ms throttle includes a trailing notification even when peers remain pending. Summary counts use database aggregates rather than materializing full checkpoints; execution and resume still read and validate checkpoints. The process view measures only newly departing candidate cards and memoizes unchanged pile/card content. Every newly observed committed outcome starts its own flight, including concurrent arrivals in the same group. Each group allows up to eight in-flight cards; an overflow retains only the latest pending result instead of an unbounded playback queue. Landed previews are separate from flight overlays and change only on landing, ordered by result arrival so an older landing cannot replace a newer cover. Flights retain the measured candidate width at takeoff, then continuously narrow along a gently lifted path and settle at the receiving width; never switch to the narrow destination size before moving. Card height stays fixed. New outcomes outside the four-card candidate preview also enter from the candidate lane with its width. Opening, reconnecting and resuming hydrate without replay. Reduced motion and narrow layouts use static updates. Each pile has up to three inset sheets in 6px steps, bounded by the real count; an older saved paper covers the stationary receiving slot until the incoming card lands, then its text is replaced. Decorative covers are hidden from assistive technology. The center working robot and directional particles animate only while processing; paused analysis uses a breathing Pause glyph. Reduced motion, hidden pages, disconnected transport, errors and narrow layouts disable indicator animation.
- Brand loading indicators may use fixed-geometry transform and opacity motion for orbiting or gathering particles; they must become static under `prefers-reduced-motion`, and the full-canvas startup logo is capped at 30 drawn frames per second.

### PDF reading and annotations

- PDF reading order is automatic. The reader shows no manual body-region configuration panel or overlays. Extraction uses complete PDF logical structure when available, then page layout; ambiguous untagged layouts retain native order. Historical manual body selections no longer control extraction.

- All single-page PDFs, including Literature attachments, use an image-style preview with centered fit, pan and zoom controls. Hide reading tabs, annotations, translation, search and page navigation; do not offer a full-reader switch. Existing saved annotations and translations remain stored. Multi-page PDFs retain the complete reader.

- PDF floating toolbars use 28px fine-pointer buttons, at least 24px-wide split disclosures, compact gaps and 44px coarse-pointer targets. In the reader dock, keep dividers between tool groups. Each split tool has no internal divider and shares one background on hover or while open. The interaction and view controls fit on one row at the default reading width and wrap in narrower panes. Keep selected states, focus indicators and tooltips. Notes & Annotations uses 32px controls, 12px utility text and 4px vertical toolbar padding, matching Replay density.
- Completed PDF analysis shows the figures/tables directly, including cached results on reopen, with a screen-reader completion announcement. Keep analysis options (parallel pages and explicit re-analysis) in the result header's overflow popover, or beside the empty-result message. Loading, active progress, cancellation, partial results and failures retain their existing visible feedback and recovery actions.

- Original PDF, Figures & Tables, and Notes & Annotations use distinct leading document, image, and notebook icons with visible labels. Figures & Tables also accepts finalized upload/artifact PDF versions independently of Literature membership, Agent context, or annotation write access. Opening Figures & Tables restores cached results only. New analysis requires an explicit Analyze PDF or Download and continue action; uploading, opening a preview, and switching tabs never start analysis. Cancellation does not automatically restart analysis.
- Parsed PDF tables in Figures & Tables preserve source row/column spans, use a collapsed border on every cell, and share one neutral theme surface without inferring headers from the first row or merged cells. Text and numbers use the same start alignment, with tabular digits and numeric no-wrap retained. Only the hovered cell is tinted, including when it spans multiple rows; row-spanning content stays vertically centered. Minimum widths apply uniformly because the first DOM cell below a rowspan may belong to a later column. These rules also apply to cached tables and do not change source text or exports.
- Empty Notes shows a short explanation and a return-to-PDF action; an unavailable source shows a status instead of an empty panel.
- Notes & Annotations belong to an immutable PDF document within the current user’s personal database. Workspace and Literature sources with the same verified SHA-256 and byte length share one notebook, including independent uploads across Projects. Different PDF bytes remain isolated; names, paths, titles and bibliographic identifiers do not establish PDF identity. Historical groups join only after verification, with reviewed choices for conflicting edits, deletions or missing native-import baselines. Shared edits, Tags and deletions apply to every linked source; removing one source or Project retains notes while another managed copy/reference survives. Session identity records creation context, while Bookmarks retain their independent Session scope. Package notes remain optional, inert read-only snapshots.
- Uploading a PDF to Workspace does not create a Literature reference. Add to Literature uses the Literature icon and navigates to the current Project’s Literature view with the PDF staged in the existing Add PDFs metadata-review flow. Confirmation imports the verified managed version without re-uploading, links the reference to the Project and makes it visible in All references. The flow reuses existing bibliographic duplicate policies and attachment-error recovery; it does not offer a separate reference/Collection selector, add a Project–Collection relationship or require a Share notes action.
- Active text marking uses the I-beam cursor across the document; area selection uses a crosshair, and comment buttons retain a pointer. Escape dismisses the inner popup or exits the active tool before closing a containing preview dialog.
- PDF navigation uses the same 1120px reader-width breakpoint as Notes: docked on wide readers and floating at the left edge on narrow readers, including resized dialogs. Floating navigation does not shrink the PDF, has no backdrop or focus trap, leaves at least 16px on the right, and hides its resize handle. Escape or Close dismisses it and returns focus to the PDF. When both sidebars float, Escape closes Notes if focus is within Notes or its toggle; otherwise it closes navigation first. Resizing preserves its selected mode and preferred docked width. When no readable native outline is available, Outline is visibly disabled with `aria-disabled`, guarded activation, and a reason tooltip on hover or keyboard focus; Pages remains usable.
- Notes docks beside the PDF when the reader is at least 1120px wide, including the full preview dialog at the default application size. In narrower readers (including a modal after shrinking the application) it floats at the right edge without shrinking the PDF, with no backdrop or focus trap; its width is capped to leave a 16px left margin. Floating notes retain Close and full-view actions, hide the resize handle, and consume Escape after nested controls. Resizing preserves drafts and the preferred docked width.
- Notes uses shared selects, inputs, tags, and annotation colors. Only the explicit source action navigates to the PDF; clicking the card does not. The source action preserves the draft when returning from the PDF. Filters retain the edited card until Save or Cancel.
- Search and filters start collapsed. The action toolbar stays on one row at narrow widths by hiding optional labels. Page and mark type lead each card; provenance is secondary, quotes have a line limit, and tags stay within one row with overflow access and removal on hover or keyboard focus.
- Import progress includes a loading indicator, cancellation, and unsupported-type counts. A durable import receipt prevents deleted native annotations from returning on reopen; preview and export replace only the original objects listed in that receipt, retaining unsupported objects.
- Reading-position lookup uses ordered page placeholders without scanning every page geometry; memoized page canvases avoid unrelated toolbar renders, and note keystrokes remain local to the editor.
- Unavailable area actions remain focusable and hoverable with `aria-disabled`, a reason tooltip, and guarded activation. A Library preview without a conversation explains how to enable sending an area to Agent.

## Component Guidelines

Choose a shared renderer component in the [component guide](components.md).

### App Shell

- Root node: `min-h-svh bg-background text-foreground`.
- Home container: `mx-auto max-w-[1080px] px-8 py-7 pb-16`.
- Workspace: `flex h-svh min-w-0 bg-bg-10 text-foreground overflow-hidden`.
- Main content column: `min-w-0 flex-1 overflow-hidden`.
- Use `ScrollArea` for scrollable content. Do not create multiple nested scroll containers in the same direction.
- The App Shell presentation owner selects the only root presentation allowed to be interactive.
  Feature stores retain their own requested/open state; they do not coordinate presentation order
  with one another.
- Root presentation priority is fixed: close confirmation, Web event recovery, missing data-root
  recovery, legacy data move, update, compute approval, Connector approval, credential request, Skill import approval,
  global search, Settings, preview, then base content. A covered presentation stays requested and
  resumes when higher-priority work clears.
- Archived Session rows and permanent-delete confirmations show the owning Project name so
  identically named Sessions remain distinguishable. If the delete RPC rejects, the current modal
  announces that the result could not be confirmed and offers Retry; it does not claim the Session
  was kept or deleted until an authoritative result arrives.
- Archive and restore compare a persisted generation, independently of the displayed archive date.
  Project archive revisions advance on both transitions; Session commands use the existing Session
  revision. A stale command refreshes the authoritative projection for an explicit retry and does
  not replay itself. Archive operations preserve the research activity timestamp.
- A successful Project or Session archive adds an eight-second app-root Undo receipt. The latest
  unexpired archive owns the visible shortcut hint and responds to `Cmd+Z` on macOS or `Ctrl+Z` on
  Windows/Linux; older receipts remain clickable. Text inputs, textareas, selects, ARIA textboxes,
  contenteditable editors, IME composition, modified chords, and key repeat retain native behavior.
  Expired receipts never consume the shortcut, and Settings -> Archived remains the durable restore
  path after the transient receipt disappears.
- Undo notices appear immediately in the shared top-center application stack, entering over 180ms with a 4px upward offset
  and leaving over 140ms. Animate only opacity and transform; reduced motion skips animation. Remaining Undo notices reposition over 180ms when the stack changes.
  Pause expiry while the notice has pointer hover, keyboard focus, or an in-flight restore. Resume the remaining time after the pause; do not restart a full timeout. Archive shortcut availability and receipt pruning use the same paused deadline. Permission receipt validity continues to use the authoritative renewal API. Use the shared opaque `bg-card`
  surface with `border-border`, a compact `rounded-3xl` capsule (8px vertical padding), centered content and `shadow-menu`, and keep the Undo action visually light rather
  than presenting it as a filled primary button.
- Session visibility, App Shell shortcut eligibility, and `Cmd/Ctrl+W` routing must consume that
  projection. Do not rebuild parallel Boolean gate lists in `AppContent` or feature components.
- When a presentation above preview/base owns the shell, base content is `inert` and
  `aria-hidden`. Nested dialogs and fullscreen viewers retain local priority before base-pane or
  window close behavior.
- Web event recovery keeps base content blocked until the event cursor is live. An ordinary
  disconnect offers Reload immediately while retrying up to eight total connection attempts with
  bounded backoff. Exhausted attempts and unsafe replay both stop reconnecting and require Reload.

### Button

- Primary action: `Button variant="default"` for create, confirm, and save actions.
- Secondary action: `Button variant="secondary"`.
- Outline action: `Button variant="outline"`; default is `border-border bg-card text-foreground`, and hover / `aria-expanded` use `bg-muted` without changing geometry.
- Lightweight / icon action: `Button variant="ghost" size="icon"`.
- Destructive action: `Button variant="destructive"` or menu item `text-destructive focus:text-destructive`.
- Default button: `h-8 px-2.5 rounded-lg text-sm font-medium`.
- Small button: `h-7 px-2.5 text-[0.8rem]`; large button: `h-9 px-2.5`.
- Icon button: usually `size-8 rounded-lg`; compact top bars and row actions use `size-7`.
- Shared Button uses `focus-visible:keyboard-focus`, with semantic outline colors defined in `main.css`; do not substitute the Input ring contract. Disabled buttons remain noninteractive at `opacity-50`.
- Async command and copy buttons reuse their existing owner state. Wrap their icon/label in `.button-feedback`, keyed to the operation phase, for a 180ms whole-label fade and 3px entry offset. Keep the button itself mounted so focus, Radix triggers and hit targets survive. Do not key to progress percentages or countdown text, animate individual letters, or defer an operation for animation. Existing progress, partial failures and recovery notices remain authoritative. Keep live regions outside keyed content.
- Loading commands expose `aria-busy` and preserve their existing disabled rules. Reduced motion disables the content animation and nested spinner rotation. Dense navigation, selection, send/stop and cancellation controls retain immediate feedback.
- The Home update action reveals its label on hover and keyboard focus over 200ms. Touch, download progress and failures keep the label visible. Clicking always opens the existing update dialog once; revealing a label adds no disclosure state. The Session update action retains its persistent label.

### SplitButton

Use `@/components/ui/split-button` for a primary action with a separate dropdown arrow.
Compose `SplitButtonGroup`, `SplitButtonPrimary`, `SplitButtonTrigger` and `SplitButtonContent`
inside `SplitButton`. Labels arrive translated from the caller.

```tsx
<SplitButton disabled={disabled} busy={busy} hideMenu={!hasAlternatives}>
  <SplitButtonGroup>
    <SplitButtonPrimary className="border-0" onClick={onPrimary}>
      {primaryLabel}
    </SplitButtonPrimary>
    <SplitButtonTrigger className="border-0" size="icon" aria-label={optionsLabel}>
      <ChevronDown aria-hidden="true" />
    </SplitButtonTrigger>
  </SplitButtonGroup>
  <SplitButtonContent matchWidth align="end">
    <DropdownMenuItem onSelect={onAlternative}>{alternativeLabel}</DropdownMenuItem>
  </SplitButtonContent>
</SplitButton>
```

- Default `kind="menu"` accepts existing `DropdownMenuItem` and radio items. Use
  `kind="popover"` for search, session pickers and custom panels; retain their focus and keyboard
  behavior. Options, selection, hover/pinning and effects belong to the caller.
- Use `open` / `onOpenChange` for controlled state, or `defaultOpen` for uncontrolled state.
  Root `disabled` or `busy` disables both buttons; each segment also accepts `disabled`.
  `hideMenu` removes the arrow and panel when only the primary action is needed.
- Both segments accept Button props, including `variant`, `size`, `className`, `ref` and
  `asChild`. Preserve existing colors and icons; custom filled segments use `border-0` to avoid
  transparent gaps. Keep the shared separator and neutral panel background.
- Use `matchWidth` for short menus. Give larger panels their own width and `align="start"` or
  `"end"`; content retains positioning, collision, portal `container` and layer props.
  The component handles connected corners, final placement and reversible 240/160 ms animation.
  Let the component manage panel mounting; do not conditionally render or key content by `open`,
  or override its animation.
- Examples: [QuestionSkipButton](../src/renderer/src/pages/workspace/QuestionSkipButton.tsx)
  for actions, [PermissionScopeButton](../src/renderer/src/pages/workspace/PermissionScopeButton.tsx)
  for radio choices, and [LibraryChatButton](../src/renderer/src/pages/workspace/previews/LibraryChatButton.tsx)
  for search and hover/pinning. Preserve the [Tooltip focus guard](#tooltip-on-menu-and-dialog-triggers).

### External Link

- Ordinary external text links use the shared `ExternalTextLink` component: an underlined `text-primary` label trailed by a lucide `ArrowUpRight` icon. Do not use a bare `<a>` or a Unicode `↗` for those links. Specialized branded controls (the GitHub badge), actionable consent flows (startup issue submission), and Agent Markdown links retain their own owners, accessible names, activation checks and navigation policy; their different visual treatment is intentional. This exception does not cover ordinary help, documentation or resource links.
- Navigation: it renders `<a target="_blank" rel="noreferrer">`; the main process (`setWindowOpenHandler` → `shell.openExternal`) opens these in the system browser, never in an app window.
- In-app / agent-markdown prose links keep the inline Activity Stream style and do not get the arrow.

### Card / Panel

- Home list rows do not need a heavy outer card; the row itself uses `rounded-lg hover:bg-accent`.
- Shared Card uses a 12px radius, a 1px foreground-opacity ring, and 16px spacing (12px for `size="sm"`); see `components/ui/card.tsx`. It has no default decorative shadow. Domain panels may specify their own elevation.
- Workspace viewer: `m-2 rounded-lg bg-card shadow-sm overflow-hidden`.
- Output resource card: `h-20 w-32 rounded-xl bg-card shadow-sm overflow-hidden`; target size is `128px x 80px` with a `12px` radius.
- Tool row group: `rounded-xl bg-muted/50 p-1.5`.
- Do not nest decorative cards. Use cards only for repeated items, tool panels, dialog content, and viewers.

### Information notice chrome

- `components/ui/notice-chrome.ts` owns the visual classes shared by ActionToast, NotificationLiveToast and compact ErrorNotice: 16px card radius, semantic border/card surface, 16px padding, 14px text, and consistent 32px-minimum actions and dismiss controls.
- Titles use 14px semibold; explanatory copy uses 14px with 24px line height. Notification metadata, detail previews and auxiliary labels may remain 12px for density.
- `components/notice.tsx` is the shared message renderer. Contextual guidance and operation feedback inside an existing row, form, dialog or panel use `inline`: no nested border, background or card padding; 14px text with 20px line height, an 8px icon gap and first-line icon alignment. `InlineNotice` selects this presentation automatically; `Notice` and `ErrorNotice` accept it explicitly when controls or diagnostics are needed. Complex forms composing `inlineNoticeClassName` use the same unboxed typography and own their layout. Keep related reasons in one notice.
- Keep the 16px bordered card for floating recovery and region-level failures that replace content or need a distinct recovery group. Startup blockers retain the full-page layout. Do not choose a card solely because the semantic level is error. Input validation stays beside its input.
- Inline notices stretch within their available content area without combining a forced full width with external horizontal margins. Flex text columns must grow where they own the remaining row width. Icons stay beside the first text line at narrow widths; long diagnostics wrap without hiding text. Actions may move below the summary. Cards with horizontal margins must use automatic width or a padded parent.
- Semantic `level` values are `info`, `warning` and `error`: info uses an information icon with status-info color, warning a triangle with status-warning color, and error a circle alert with status-failure color. Keep body text neutral for readability; level does not create business state or choose a live-region role. Existing teal/amber/red caller props map to these presentation levels.
- Titles, description/content, actions and diagnostics are optional sections of the same component. Notices with description or content place actions below the summary so explanations retain the full available text width; title-only notices may keep trailing actions on the same row when space permits. Compact errors and Notebook provisioning failures compose ErrorNotice; narrow cards place trailing actions below the summary. Technical errors remain scrollable and fully selectable, with existing recovery callbacks.
- Warning text, badges and confirmation icons use the status-warning token family in both themes. Unrelated amber chart series and favorite stars retain their own palette.
- Title-only ActionToast feedback and Undo snackbars share noticeCapsuleClassName and reuse the shared surface colors and controls with a compact 24px-radius capsule, 8px vertical padding and vertically centered content. Short ActionToast and Undo text stays on one line with an ellipsis when it overflows. Keep the full text in the DOM and native hover title. Existing business action buttons remain visible; messages without a business action do not gain one. Do not add an expand/collapse row to a capsule. Title-only ActionToast capsules fit their content up to 24rem or the viewport minus 24px; the shared stack centers them horizontally without stretching them. The viewport-wide stack reserves space below the cards for a natural shadow fade; nested Undo wrappers do not clip shadows.
- Arrow anchoring, event icons, timers, unread state, receipt expiry, recovery and dismissal remain with each existing owner. Embedded cards have no floating shadow; floating notices use the lower `shadow-notice` elevation, while dialogs retain `shadow-dialog` and Undo capsules use `shadow-menu`. Undo enters with a 4px upward offset and 180ms fade, exits over 140ms, and skips motion under reduced-motion preferences. The notice stack does not own business state.
- Notebook background upgrade progress and environment errors use the bottom-right `BottomNoticeStack`, alongside catalog, remote-job and notification-render recovery errors. Quit recovery stays outside that background stacking context so its existing emergency controls remain above active modals. Its cards flow vertically with an 8px gap, a viewport-bounded scroll area, and 12px edge spacing; it owns no state. Error cards use shared notice chrome; progress stays a compact capsule. Keep Notebook pane recovery local, and preserve the desktop message-center panel, mobile notification sheet, full-page startup gate and native OS surfaces.
- Background Notebook memory pressure uses a title-only `ActionToast` in that bottom stack. It can be closed and expires after six seconds, pausing while hovered or focused. Dismissal suppresses repeated samples in the same pressure episode until recovery; it never changes execution policy. Do not place this notice in the workspace grid or open a modal for background pressure. Actual execution refusals keep the retry dialog. Fresh macOS warning and normal-recovery samples permit new work; critical or unavailable samples still block it, without automatically retrying stopped work.

### Dialog / AlertDialog

- Choose one main scroll owner per dialog. Simple forms may scroll the whole panel. A structured dialog with fixed header/footer uses a constrained flex column, a `min-h-0` scrolling body, and non-shrinking header/footer; body viewport caps must still shrink within the remaining panel height. Keep intentionally bounded lists and text inputs independently scrollable.
- Scroll viewports containing absolutely positioned descendants (including `sr-only` file inputs) must establish their own containing block with `relative`. Otherwise those descendants can extend an ancestor's scroll range and produce a second scrollbar. Verify actual overflow and access to the final content; hiding the outer scrollbar alone is insufficient.
- Use `Dialog` for regular form dialogs.
- Use `AlertDialog` for destructive confirmations, except the dedicated Skill and Connector batch management review described below. Those secondary pages use an explicitly non-modal review in their bottom action dock; ordinary per-resource deletion remains an `AlertDialog`.
- Shared dialog dimensions and placement come from `components/ui/dialog.tsx` and `dialog-chrome.ts`; domain dialogs explicitly choose their width and scroll bounds.
- Settings owns its restored/maximized dimensions as described in the Settings section.
- Compact confirmations use the shared `dialog-chrome` frame: `rounded-xl border border-border bg-card shadow-dialog`, a divided header/footer and `p-5` body. Session deletion is 420px wide; Project deletion is 440px. Clamp widths to the viewport.
- Header: `px-5 py-4`, with `border-b` when needed.
- Body: `px-5 py-5`; form items use `space-y-4` or `space-y-6`.
- Footer: `flex justify-end gap-2 px-5 py-4`, with `border-t` when needed.
- Close: `DialogClose` + `Button variant="ghost" size="icon"`, using `size-6` or `size-7`.
- Overlay: `fixed inset-0 bg-black/50`, using Radix state animations for open and close. Compact workspace confirmations share this overlay.
- Delete confirmation copy must include the session name and state that session artifacts remain in the project.
- Information and recovery headings reuse `dialogTitleClassName` (18px semibold), with `dialogDescriptionClassName` (14px) for explanations. Context metadata, counters and technical details may remain 12px. Keep purpose-specific widths, scroll containers and action order.
- Compact migration outcome cards use the shared panel, title, description and wrapping button styles, with a continuous 20px inset rather than a divided header/footer. Status icons use the semantic status palette.
- External-link confirmation uses translated JSX for its visible heading and the shared dialog header/body/footer and Button; its existing portal, focus scope and explicit close policy remain owned by LinkSafetyModal.
- Rename dialog input uses `h-9 rounded-lg border-border-200 bg-bg-000 text-sm text-text-000 placeholder:text-text-100` and a subtle `ring-border-200/25` focus ring.
- Session Artifact download dialog: use a scrollable `Dialog` up to `640px` wide and `80svh` high, with a compact header, an artifact checklist, and a persistent footer. Repair an incomplete Project Files index before treating the list as authoritative. Select every Artifact by default; show the selected/total count, file type, and size; disable download when none are selected; and keep failed items selected after a partial batch download.

### DropdownMenu / Popover / Select

- Use DropdownMenu for action menus, Popover for lightweight auxiliary layers, and Select for single-value selection.
- `DropdownMenuContent`: `overscroll-contain rounded-[15px] border border-border bg-popover p-1.5 text-popover-foreground shadow-menu`; `shadow-menu` is `0 2px 8px rgb(0 0 0 / 0.08)`. Popovers may keep their domain-specific layout.
- Use the shared borderless `PopoverPanel` surface for anchored popovers. Nested notices, forms and secondary copy use normal foreground and muted tokens; do not depend on inverse Tooltip colors. Compact Tooltips retain the shared theme-aware inverse treatment; callers must not replace it with fixed black/white colors.
- Shared menu label: `px-2 py-1 text-xs text-muted-foreground`.
- Shared menu items have `min-h-8`, 8px horizontal padding and 6px vertical padding; labels may wrap without a forced 32px height.
- Shared item hover / keyboard highlight: `bg-muted text-foreground`; disabled items are non-interactive at `opacity-50`.
- Session action menus compose the shared ActionMenu provider/content; styling comes from `components/action-menu/` and `components/ui/dropdown-menu.tsx`.
- Session action trigger uses `MoreVertical`, stays hidden at rest even on the selected row, reveals on row hover, keyboard focus, or menu-open, and has an `aria-label` that includes the session title. Keep it visible in the mobile navigation drawer so touch users do not depend on hover.
- Session action items inherit shared ActionMenu keyboard, disabled, focus and pending-action behavior.
- Destructive Session actions use the shared danger treatment.
- Session action ordering comes from `SESSION_ACTION_RECIPE` in `pages/workspace/session-action-menu.ts`: Pin/Unpin and Edit; separator; Discuss, View replay, artifact download/check, Notebook, Export submenu, Fork, Archive; separator; Delete. Bindings hide unavailable actions and preserve their admission checks.
- Select trigger: `h-8 rounded-lg border border-border bg-card px-2.5`; hover and `data-state=open` use `bg-muted`, and keyboard focus uses the shared 3px ring.
- Select content uses the same overscroll containment, surface, border, radius, and shadow as DropdownMenu. Options are `min-h-8 rounded-lg`; keyboard highlight uses `bg-muted text-foreground`.
- Menus do not use a page scrim.

#### PopoverPanel

For composition and caller responsibilities, see [PopoverPanel in the component guide](components.md#popoverpanel).

The panel uses borderless surfaces and a shadow in both themes. The arrow follows the final placement
and matches the surface it touches, including the footer when a side panel shifts near a window edge.
Group bottom actions in the full-width, subtly tinted footer and use
`Button size="xs"` for commands. Keep row-specific controls beside the item they act on.
When a scrollable list has an active editor, keep its save errors visible and let keyboard users move
directly between that editor and its footer actions. Notebook network settings use this layout to
confirm address removal and access revocation.

### Shared context menus

Renderer context menus integrate through `src/renderer/src/components/action-menu/`; do not build a
surface-specific Radix menu. Define actions in a capability catalog, order them in recipes, keep
effects in owner-provided bindings, mount one `ActionMenuProvider`, and register each region with
`ActionMenuTarget`. Use a stable resource identity for `identityKey`; the provider owns menu
snapshots, pending-action deduplication, dismissal, error handling, and focus restoration.

Preview integrations extend
`src/renderer/src/pages/workspace/preview-actions/preview-action-model.ts` and use
`PreviewActionMenuAdapterProvider`. Iframe previews register through
`useRegisterPreviewContextMenuFrame`; retain the main-process protocol/frame/editability checks,
stale-frame rejection, and `[data-preview-context-menu-passthrough]` behavior. Electron supplies
child-frame coordinates in the root viewport: normalize DIP `x`/`y` by zoom exactly once in the main
bridge, then anchor with the resulting renderer CSS pixels. Keep the original `frame` reference,
add no iframe offset or coordinate heuristic, and keep the pointer menu portal under `document.body`.

Cover catalog/recipe/binding resolution and target lifecycle with unit tests. For iframe changes,
also use a real Playwright right-click at non-100% Electron zoom and verify passthrough; a synthetic
`webContents.emit()` event is not sufficient as the only regression test.

### Tooltip on menu and dialog triggers

Radix `Tooltip.Trigger` opens on **focus** as well as hover, and `DropdownMenu`/`Dialog` return
focus to their trigger on close. Dismissing the menu by clicking elsewhere therefore reopens the
tooltip even though the pointer is elsewhere (upstream: radix-ui/primitives#2248; no React-side prop
exists — `ignoreNonKeyboardFocus` was only merged into Radix Vue).

Guard `TooltipTrigger`'s `onFocus` with a `:focus-visible` check on every `Tooltip` +
`DropdownMenuTrigger` (or `DialogTrigger`) combination. Keyboard Tab can still expose hints, and
Radix's composed event handlers skip the internal open logic when the event is default-prevented.

```tsx
<TooltipTrigger
  asChild
  onFocus={(event) => {
    if (!event.currentTarget.matches(':focus-visible')) event.preventDefault()
  }}
>
```

This guard is a mitigation, not a universal modality proof: Chromium can retain `:focus-visible`
during pointer-origin modal focus restoration, so that case needs a real-browser regression and
input-modality handling. Avoid the alternatives: `onCloseAutoFocus={(e) => e.preventDefault()}`
breaks focus return for keyboard/screen reader users, and fully controlled `open` state is more code
for the same behavior. Reference implementation: `ConversationPanel.tsx` (composer "+" and
split-send triggers, commit `b363657fd`, PR #798).

### Tabs / ToggleGroup

- Model settings and Specialist capability tabs move only the selected underline or background between tabs over 220ms with a non-overshooting ease-out. Keep each list's motion independent and relative to the list inside scrolled dialogs. Labels, hit targets, hover colors, content lifecycle, and Radix keyboard activation stay unchanged; reduced motion selects immediately with no slide.
- Use the existing domain tab owners and Radix tab semantics where applicable. Preview tabs have their own owner.
- Active tab: `h-8 rounded-md bg-accent px-3 py-1.5 text-sm text-accent-foreground`.
- Inactive tab: `h-8 rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground`.
- Tab container: `h-11 px-2 overflow-x-auto`. The preview tab strip reuses `scrollbar-auto-hide` from the session list for a thin, transparent-track scrollbar revealed on hover or keyboard focus. Preserve horizontal scrolling and selected-tab reveal.
- Side chat tabs use the same decorative `size-3.5` Lucide icon treatment as other tool tabs.
- Close icon: `size-4 rounded-sm opacity-0 group-hover:opacity-100 focus-visible:opacity-100`.
- Use `ToggleGroup type="single"` for grid/list mutually exclusive switches.

### Sidebar

- Sidebar surfaces use registered workspace and semantic colors.
- Expanded width should follow content density; the settings dialog left navigation is approximately `192px`.
- The workspace sidebar collapses its resizable panel and retains its reopen control. Icon-only navigation actions need tooltips.
- Shared menu items have `min-h-8`, 8px horizontal padding and 6px vertical padding; labels may wrap without a forced 32px height.
- Active item: `bg-bg-300 text-foreground font-medium`.
- Category label: `px-2 pt-3 text-xs text-muted-foreground`.
- Sidebar border: `border-border`.
- Workspace sidebar uses the resizable panel owner in `workspace-panel-layout.tsx`, with a 16% default/minimum open size.
- Workspace rail card: `m-2 mr-0 flex min-h-0 flex-1 flex-col rounded-lg bg-rail-card-bg shadow-card`.
- Workspace brand title uses `text-text-000`; section labels use `text-text-100`.
- `Cmd+B` on macOS and `Ctrl+B` on Windows/Linux toggle the Workspace sidebar. At mobile widths, the same shortcut toggles the navigation drawer.
- Sessions nav uses `aria-label="Sessions"` and a scroll body `min-h-0 flex-1 overflow-y-auto py-1`.
- Holding `Cmd` on macOS or `Ctrl` on Windows/Linux reveals numbered shortcut pills beside the first nine Sessions in their current visual order. `Cmd+1`–`Cmd+9` or `Ctrl+1`–`Ctrl+9` opens the matching Session; modal dialogs and modified Alt/Shift chords retain priority.
- The Session toolbar offers Collapse all / Expand all on the leading edge, with view options and title search on the trailing edge. View options filter the four existing groups and sort within them by last update or locale-aware numeric title. Imported sources and their continuations stay together. The client remembers the sort mode across projects. Filters and disclosures apply to the current project view. A title query opens matching groups temporarily; clearing it restores browsing disclosures. Numbered shortcuts follow the filtered, expanded rows.
- Session row wrapper owns hover/active visuals only: `group mx-1.5 rounded-md px-2.5 py-1.5 text-sm text-text-000 hover:bg-bg-300 select-none`; active adds `bg-bg-300`.
- Session title button is the row click target: `flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left`.
- Session titles stay still on one line with an ellipsis; the preview wraps the complete title. A right-edge gradient from transparent to the current row surface covers overflowing text and leaves the Session action trigger legible; it ends in `rail-card-bg` at rest and `bg-bg-300` on hovered or selected rows.
- In the `Active` group, running and user-waiting Session titles use `font-semibold`; recently completed idle Sessions keep the regular title weight.
- Session status dots are decorative and `aria-hidden`; provide adjacent `sr-only` text such as `Session status: Running`.
- Session groups appear in `Pinned`, `Imported research`, `Active`, and `Recents` order and omit empty headings. Imported research and its continuations stay together. Other pinned Sessions stay in `Pinned`. `Active` includes running and user-waiting Sessions, Sessions generating a research film, and idle Sessions within 15 minutes of their latest activity. In-progress films show a video icon named `Research film in progress`. On desktop it rests in the Session action slot and moves into a reserved slot left of the actions whenever the actions are shown, the action menu is open, or a shortcut pill is displayed, so the title truncation never changes; when a shortcut pill is shown, the pill stays at the row end and the film mark takes its own flex slot beside it so wider pills (`Ctrl+1`) never overlap the icon. Mobile keeps the actions visible and shows the icon left of them, as does an imported row, whose read-only lock keeps the action slot. A research film dialog blocked by another generation can open the Session that owns it. Session selection and Side chat activity alone preserve the current group.
- Footer settings area uses a top fade `bg-gradient-to-t from-rail-card-bg to-rail-card-bg/0` and a `h-8 w-8` icon button.

- Desktop Session previews wait 300ms on the first hover, then switch immediately within a browsing burst. Allow 300ms to cross into the card and reset the first-hover delay 300ms after closing. Load details only when the preview opens through the existing branch-aware owner.
- Interactive Session previews use non-modal Popover, with explicit ArrowRight entry from the row to rename, Escape dismissal, and focus restoration. Tab retains natural row/action traversal. Finishing a keyboard rename returns focus to its title control; deliberate blur navigation keeps its chosen focus. Editing and pending saves protect the active Session against hover replacement; Enter/blur commits and Escape cancels through the existing rename flow.

### Session information

- Keep a persistent ellipsis menu immediately after the diagnostics button in the conversation
  header for an existing Session. Reuse the sidebar action catalog and owner bindings for Edit,
  Pin/Unpin, Fork, the Export submenu, and Archive, including their existing availability and
  confirmation rules. Group Edit/Pin, Side chat/Fork, Export, and Archive with separators. Its New side
  chat action opens an empty side chat and preserves the main composer's draft, annotations and
  attachments; it never sends the main draft. Retain the existing Side chat availability policy
  and display the reason on unavailable actions. The composer entry retains its draft-send behavior.

The upper-right pin toggles the current Session through the shared Session controller, moving it into or out of the sidebar’s pinned section. Its pressed state follows the Session store; it stays disabled until Session persistence is ready.

- The conversation header's Session number and title open a click- and keyboard-accessible,
  non-modal information Popover. Limit the header trigger to 320px (or the available width),
  truncate its title on one line, and expose the full title on hover. Show the current Session number at the right of the card title,
  keeping the number fully visible. Keep the title on one line with ellipsis and the description
  to at most two lines. Use the shared semantic surface, rounded-xl and shadow-menu, with a
  viewport-bounded width of 360px.
- Order the card as title/description, optional source Session, created/updated local timestamps,
  current-branch message count with Assistant subtotal, unique Session Artifact count, then Edit
  session. Counts exclude hidden control messages; loading values are unavailable, never false zeros.
- Reuse the existing Session editor and its save/conflict handling. Opening it dismisses the card;
  closing it restores focus to the persistent header trigger. Source navigation uses the existing
  navigation owner; unavailable sources retain their recorded identity without a misleading link.

### Message Center

- Treat the bell as a user-attention surface, not a general activity feed or audit viewer. Items are
  limited to user-initiated task outcomes and requests that need a decision; ordinary Project and
  Session create, rename, archive, restore, and delete operations do not generate unread items.
- Place the shared bell before Settings on Home, immediately after Settings in the desktop Workspace
  footer, and in the always-visible mobile conversation header when the sidebar is hidden.
- Show a red dot when unread items exist. Opening the panel does not mark items read; opening one
  item marks that item read, and the header provides an explicit mark-all action.
- A new unread item after the first ready snapshot briefly swings the bell; the red dot pops only
  when that arrival changes the unread count from zero to positive. Initial hydration and updates
  to existing items do not animate. Reduced-motion preference disables both animations.
- Show authorization lifecycle state separately from read state. Resolving, rejecting, expiring, or
  cancelling a request does not imply that the user has read its notification.
- Item icons use two-dimensional encoding: the glyph says what happened, the tone says whether it
  still needs the user. `task.completed` uses `CircleCheck`, `task.failed` uses `CircleX`,
  `authorization.required` uses `ShieldCheck`, and `task.needs-attention` refines by wait reason —
  `MessageCircleQuestion` for `waiting-for-user`, `KeyRound` for `waiting-permission`,
  `ClipboardList` for `waiting-plan-approval`, and `TriangleAlert` for anomalies such as length or
  turn limits, refusals, and unclean stops. Pending tones use the `session-waiting`, `success-000`,
  and `danger-000` tokens on tinted tiles (`bg-*/10`); once a request is settled
  (`resolved`/`rejected`/`expired`/`cancelled`) or its target is invalidated, the glyph stays but
  the tone falls back to neutral (`bg-bg-300 text-text-300`), so chromatic tokens only ever mark
  fresh outcomes or requests that still need a decision. Both the bell panel and the live toast
  resolve this through the shared `resolveNotificationEventVisual` helper.
- The desktop panel caps at 440px wide. Rows show the context label and relative time on the meta
  line, then the title (`font-semibold` while unread, `font-medium text-text-100` once read), then
  a detail preview clamped to two lines (`line-clamp-2`), then the state as a compact rounded-full
  chip that reuses the item's tone. Unread rows keep the `bg-bg-100/70` tint and trailing red dot;
  invalidated rows dim with `opacity-60`. Group headings (`Unread` / `Earlier`) are sticky against
  the panel background while their section scrolls.
- Use the same backend-owned list and unread state on Electron, local Web, and remote Web. Native OS
  banners, Dock/taskbar attention, and native badges are optional desktop delivery adapters and must
  not affect whether an inbox item is recorded.
- Keep summaries safe for persistent display: never include secrets, raw connector arguments,
  command bodies, credentials, or full approval payloads. Navigation targets are structured Project
  and Session ids rather than stored UI URLs.

### Input / Textarea / Field

- Use shadcn `Input`, `Textarea`, `Label`, and `Field`.
- Shared Input defaults are defined in `components/ui/input.tsx`: 32px height, transparent background (theme-aware dark input fill), 10px horizontal padding, and responsive text size. Domain forms may override dimensions explicitly.
- Shared Textarea uses content field sizing and a 64px minimum height (`components/ui/textarea.tsx`); longer context forms may override that minimum.
- Placeholder and helper text use `text-muted-foreground`.
- A left-emphasis input may use `border-l-2 border-l-primary`, while all other sides still use `border-input`.
- Error state: set `aria-invalid=true`, use shadcn's default invalid ring/border, and show a `text-destructive` description.

### Activity Stream

- Message tool cards use compact, flat surfaces: `rounded-lg border border-border-200 bg-bg-000`,
  10px horizontal insets, 8px section gaps, and 28px icon tiles with 16px glyphs. Literature cards
  use 10px padding; structured Notebook/Artifact summaries use 8px vertical section padding.
  Keep document counts in the header metadata row instead of a separate footer. Use 13px
  medium-weight titles, readable metadata, wrapping badges and small action buttons;
  preserve all sources, warnings, approval details and existing disclosures.

- Notebook tool details use compact summary cards for runtime discovery, runtime binding/switching, restart,
  and state inspection; Artifact writes show file name, type and size without loading file bytes.
  Keep the existing tool-row disclosure and put raw Notebook input/output behind collapsed detail
  disclosures. Runtime paths in Message summaries are expandable; approval cards show exact targets.
  Show failures directly with bounded diagnostic previews and an explicit truncation notice. A
  failed activity must not confirm a successful restart. State summaries show recent runs and mark
  compacted history; full history remains in the Notebook preview.
- Permission cards for these operations summarize the requested action and its impact before
  execution. Restart approvals explain variable loss and retained history. Runtime switch approvals
  explain that the selected language kernel loses its memory while other kernels are unaffected. Artifact approvals retain
  source paths and inspectable request metadata while omitting inline content bytes. Keep existing
  Allow/Deny options, scopes, correlation, and submission behavior unchanged.
- Environment selection and switching belong to the runtime-management flow, independently of
  code-risk review. `notebookRuntimeSelection` carries the confirmation context; `previousRuntimeId`
  and `previousLabel` describe the previous binding, not risk evidence. The existing binding and
  Run records remain the source of runtime identity. Sharing the approval channel does not make
  environment selection a code risk or authorize later risky code. Hiding code-risk receipts must
  not hide runtime-management activities or remove their history.
- Host-owned Notebook code-risk approvals use one warning icon and a short review title; omit
  the Notebook category badge, duplicate info tooltips, and repeated one-shot scope description.
  Show the risk source and line number in a warning-tone summary, followed by the verbatim,
  copyable code with line numbers and warning-highlighted risk lines. Risk line links focus and
  scroll within the always-visible code block without moving the conversation. Keep the
  environment in a compact badge at the upper right of the approval header; omit its bottom
  Execution details disclosure and working-directory metadata from the approval card. Conversation
  transcript receipts retain their Execution details disclosure. Retain Allow once / Deny; do not offer a conversation grant.
  Only validated host-owned payloads use this view; unrecognized inputs retain their raw preview.
- Notebook Message code blocks share the numbered-code presentation across Python, R, REPL and
  Shell. PowerShell runs and reviews use the recorded shell runtime for their language label and
  syntax highlighting; a `bash` kernel kind alone does not imply Bash syntax. Historical records
  without runtime evidence retain Bash display rather than guessing from command text.
  Preserve leading blank lines and indentation so line references match the original source;
  output/log sections do not gain source line numbers. Risk highlighting is opt-in and uses the
  existing warning tokens; copying always returns only the original code.
- Code-risk review records are hidden from Message activity rows and visible step counts. The
  Notebook Run remains the source of execution status. Keep review records in the existing
  history format for approval evidence and timing; waiting time must still be excluded from Run
  elapsed time. Execution-time approval cards remain visible and interactive. Review-only groups
  render no empty transcript surface, and no historical records need migration.

- Outer shell: `ScrollArea className="min-w-0 flex-1"`.
- Message scroller surface uses `bg-bg-10` with a top fade `bg-gradient-to-b from-bg-10 to-bg-10/0`.
- Message content is centered in `mx-auto w-full max-w-4xl pb-[56px]`.
- Selecting a Session whose persisted content is not hydrated yet replaces the transcript with a
  conversation-shaped skeleton: one right-aligned user bubble and two left-aligned Agent text
  groups on `bg-bg-10`, using `bg-bg-300`, the existing message radii, and pulse opacity motion.
  Keep the header, sidebar, preview, and composer stable; hide the decorative skeleton from assistive
  technology, and disable its pulse under reduced motion. Already-hydrated Session switches render
  directly so short in-memory transitions never flash a loading surface.
- Desktop conversations with at least four visible human-authored runs show **Run Marks** in the
  scroller's left gutter. One mark belongs to the visible user Message that admitted the Run; model
  Turns inside that Run do not create marks. At rest, all marks stay equally short. Marks whose conversation segments intersect the transcript
  viewport use `bg-text-000`; off-screen segments remain gray. Multiple visible segments may be dark
  at once, including a visible response whose prompt has scrolled off-screen. Scrolling and content
  resizing refresh this highlight independently of pointer hover.
  Pointer position drives a continuous wave across four neighboring marks on each side, using a
  cosine falloff and 200ms transform easing. Keyboard focus centers the wave on the focused mark.
  All lists use a dense 8px pitch with fixed hit geometry and reduced-motion support; pointer updates
  are coalesced to one per animation frame within the rail. Colors
  update immediately. The rail clips overflow at 480px (or the available window height), never
  compresses marks below 8px, and follows transcript reading progress only when the current mark reaches a
  visible edge. The rail does not scroll independently on wheel or touch input; keyboard focus can
  still reveal a clipped mark. Its outer frame stays fixed at the conversation panel midpoint so
  bottom approval or permission surfaces do not shift it. The current Run remains available through
  `aria-current`; the visible-segment highlight remains when hover ends.
  The 1px marks share one 256px-wide, 88px-high preview card. Moving between marks repositions that
  card with a 200ms transform transition; entry and exit fade without changing the button hit areas.
  The card is hoverable, closes after 120ms outside the rail/card, and dismisses on Escape,
  transcript scrolling, viewport resizing, rail position changes, activation, or session/branch changes. Keyboard focus
  opens the same preview and supplies `aria-describedby`. Position is clamped to 12px viewport
  margins, with the preferred side mirrored in RTL. Reduced motion disables transitions and entry
  animation. The preview remains hidden below `md`, like the rail.
  Activating a mark or its preview card scrolls that Message to the top with reduced-motion support.
  The preview is a native button outside the Tab sequence; activating it returns focus to its mark
  and closes the preview. Off-screen Messages use the same transcript reveal path as the marks. The preview shows
  the user Message as a dark single-line excerpt plus up to two muted lines from the first visible
  Agent Message explicitly linked through `responseToMessageId`; historical Agent Messages without
  that link are not inferred and leave the preview user-only. Hidden control Messages never appear
  in the rail or preview. Do not render the rail below `md`.
- User bubble: `ml-auto max-w-[90%] md:max-w-[min(85%,56rem)] rounded-2xl bg-bg-300 px-3.5 py-2 md:px-4 md:py-2.5 text-sm md:text-[15px] text-message-user-text`.
- Assistant wrapper: `w-full max-w-[56rem] text-sm md:text-[15px] leading-relaxed text-text-000`.
- Message metadata uses `text-[11px] text-text-000/70 tabular-nums` below the content so timestamps and elapsed status meet WCAG contrast on workspace surfaces. Visible timestamp formatting follows the selected interface language: User Messages show `Sent ...`, completed Agent Messages show `Completed ...`, and failed Agent Messages show `Failed ...`. Terminal timestamps are persisted separately from mutable record update times. Treat the Agent footer as Turn-level metadata: render it after the last visible Message, Tool activity, Plan record, compaction record, handoff, or inline Subagent update explicitly owned by that Prompt, rather than nesting it inside the final Agent Message fragment. Agent footers keep terminal time, elapsed time, and `Calls` on one line without a separator (`Completed ... Elapsed 2m 5s Calls`). `Calls` uses a dashed underline and reveals a compact Context-window-style popover on pointer hover or keyboard focus. The popover has a proportional color bar above its token rows and a divided `Total` row below them. When an adapter reports a reliable agentic model-call count, show `1 call` or `N calls` as smaller muted text aligned to the right of the popover title; omit it rather than estimating when unavailable. Show Input, Cache, and Output when only aggregate cache data is available; split Cache into Cache read and Cache write, with distinct colors and bar segments, only when the agent reports both categories. The displayed categories are mutually exclusive and `Total` is their sum.
- Settled Main conversation turns collapse intermediate Agent messages and tool activity behind a
  keyboard-accessible “previous messages” disclosure. Count only hidden Agent messages, excluding
  tool activity and the final visible reply; tool-only turns remain expanded. Keep the final reply and completion actions
  visible. Failed turns retain a failure label, partial reply and existing error/recovery surfaces;
  running, waiting, cancelled and interrupted turns remain expanded. Group only explicitly owned
  rows with a reliable persisted turn outcome; ambiguous legacy history stays visible. Expansion is
  transient and scoped to the Session and active branch. Search, annotations and native find reveal
  hidden content before locating it. Isolated Subagent transcripts retain their existing behavior.
- Agent loading surface is transparent and keeps `px-3 py-2` for stable transcript geometry; elapsed and status text use `text-text-000/70`, while the brand indicator uses `text-text-300`. A silent foreground prompt shows `[indicator] · Thinking` with elapsed time and the existing slow-response hint. Active tools show `[indicator] · Interacting with tools` without a timer. Permission and Plan approval waits show `[indicator] · Waiting for your approval`; pending credential requests and ask-user elicitation show `[indicator] · Waiting for your response`. User waits take precedence over visible assistant output and remain untimed until resolved. Outside those waits, visible assistant text or images hide the indicator; when the current tool transitions to a terminal state, Thinking returns with a fresh timer until the next visible output. Runtime stop, failure, disconnect, and compaction clear the transient indicator state. Historical, duplicate, and late tool events must not revive it or reorder the activity timeline.
- User Message copy and edit actions sit immediately left of the bubble and use the standard inline-action opacity transition on row hover or keyboard focus. When editing creates multiple Branches, keep the Branch navigation persistently visible at the right end of the metadata footer below the bubble, after the sent time, with previous/next controls around a Branch icon and the current/total count. Let the footer wrap on narrow surfaces so the navigation remains the final bottom row without colliding with the sent time.
- Tool row: `h-8 rounded-lg px-2 text-[13px] hover:bg-foreground/[0.04]`.
- Context compaction is a standalone, non-interactive activity row rather than a generic Tool group.
  Render it as a conversation-boundary milestone with subtle horizontal rules rather than a Tool
  surface. Pair its lifecycle title with one short explanation: earlier context is being summarized,
  was summarized so the Session can continue, or remains unchanged after failure/cancellation. Use a
  spinner while active, the compression glyph when complete, the standard failure icon on error, and
  a neutral cancelled state. The Context-window chart uses the same compression glyph instead of
  scissors. Persist the row on its originating Message Branch and do not let duplicate, replayed, or
  late lifecycle events reopen a terminal row.
- Tool row metadata: `text-[12.5px] text-muted-foreground tabular-nums`.
- Link: `text-primary underline-offset-4 hover:underline`.
- Inline code / resource reference: `rounded-md bg-accent/50 px-1.5 py-0.5 font-mono text-sm text-primary`.

### Agent Markdown

- Markdown shell uses `.agent-markdown-root` with `max-w-full min-w-0 break-words` and `overflow-anchor: none`.
- Streamdown prose uses compact spacing with `prose-p:my-1`, `prose-ul:my-1`, `prose-ol:my-1`, `prose-li:my-0.5`, and `prose-headings:my-2`.
- Assistant Session Message links always show the local globe mark. Only domains admitted by the effective Network Allowed domains policy may replace it with a lazy, no-referrer favicon from `https://<hostname>/favicon.ico`; URL paths on the same hostname share one source so Chromium can coalesce requests and reuse its HTTP cache. Hover and keyboard focus reveal only the locally composed title, hostname, and URL summary. An admitted HTTPS source may open in the in-app preview after activation; an unadmitted source stays on the external-link safety path and never creates the remote preview iframe. This treatment is opt-in from `WorkspaceMessageItem`; Settings, update notes, and file previews keep the plain Agent Markdown link.
- Rich blocks (code, table, mermaid) keep a `my-[1.1em]` vertical rhythm against surrounding prose, bumped to `mt-[0.9em]` when directly following a heading or paragraph. The rhythm lives on the block elements themselves — Streamdown's per-block wrapper is `display: contents` in streaming sessions, so self `first:mt-0 last:mb-0` would zero every margin there; message edges are zeroed by container-level selectors that cover both the direct-child and contents-wrapped structures.
- Streamdown tables render bare in the prose flow: the wrapper carries no border, background, radius, or padding, and Streamdown's own scroll-viewport chrome (`rounded-md border bg-background`) is neutralized, so the cell grid itself is the only frame.
- Table cells: `border border-border-200 bg-bg-000 px-3 py-2 text-left align-top break-normal`; table headers add `bg-sd-table-head font-semibold` (a lighter tint than the cell surface).
- Code block is a single rounded surface: `rounded-xl border border-border-200 bg-sd-code-bg` with no header bar and no inner frame; Streamdown's body chrome (`p-4 border bg-background`) and the header label are suppressed. The pre uses compact equal padding (`p-2.5`) and a left-aligned `2ch + 0.5ch` line-number gutter (matched via the generated `counter(line)` class attribute — line spans carry no `.line` class).
- Mermaid blocks use the code block's outer frame (`rounded-xl border border-border-200 bg-bg-000`); the label row and Streamdown's viewport chrome are suppressed, content insets by `m-2.5`.
- Block actions (copy / download / fullscreen) float inside the top-right corner, equidistant (`right-2 top-2`) from the block's top and right edges, as a borderless chip: `rounded-lg bg-sd-code-actions-bg` (no border, no shadow). The chip is `opacity-0` at rest and fades in on block `:hover` / `:focus-within` (instant under `prefers-reduced-motion`); individual `size-7` buttons use `text-sd-muted` with a `bg-sd-code-actions-hover text-sd-ink` hover. `--sd-code-bg` rides the app's warm inset-surface token (`var(--bg-200)`, flips per theme automatically) so code blocks share the tool-panel / table-header family; `--sd-code-actions-bg` and `--sd-code-actions-hover` are same-hue steps that flip per theme in the `:root` / `.dark` token blocks.
- A monochrome language icon is prepended to each code block's action chip by `install-streamdown.ts` (`installCodeLanguageBadges`, MutationObserver-based, same pattern as the other Streamdown DOM adapters); the language label rides on the badge's native `title` attribute. Icons come from `language-icons.ts`, a bundled map of simple-icons (CC0) path data keyed by slug with fence-language aliases; unmapped languages fall back to a generic stroke code glyph. Blocks without a language get no badge.
- Inline code in prose uses the Streamdown inline code token.

### Composer

- Switching Sessions stops desktop microphone capture without waiting for recognition. Final text
  belongs only to the originating draft, never to the newly selected Session. Changed or sent
  drafts offer the text for explicit insertion; deleted drafts are not recreated. Escape discards
  the current recording. Dictation never submits a message or grants another microphone request.

- Outer shell: `mx-auto w-full max-w-[520px] px-6 pb-4`.
- Panel: `rounded-2xl bg-card px-3 py-2 shadow-sm`; target size is approximately `502px x 92px`.
- Text area: `min-h-10 max-h-[200px] resize-none bg-transparent px-0 py-1.5 text-[15px] leading-6 outline-none`.
- Toolbar: `flex h-8 items-center gap-1`.
- Icon buttons: `Button variant="ghost" size="icon"`, `size-8`.
- Workspace composer shell: `px-4 pb-2`; center content in `mx-auto w-full max-w-4xl`, then use `px-1 md:px-3` so the composer text track aligns with the message content after the form's own `px-3`.
- Workspace composer form: `relative z-10 flex flex-col gap-2 rounded-2xl bg-bg-000 px-3 py-2 shadow-card-opaque`.
- When a runnable Specialist is bound, keep the composer at its normal height and use a two-pixel
  edge in the exact color of that Specialist's avatar tile. When the selection changes, fade only
  that edge from transparent to opaque; do not add a multicolor gradient, glow, or geometry motion.
  Under `prefers-reduced-motion`, show the final edge immediately.
- Show the active Specialist as its avatar tile in a standard `size-8` composer icon button, with no
  separate label, arrow, border, or persistent gray container. The button's accessible label exposes
  the full Specialist name. Its popover searches display name, stable name, and description; supports
  Arrow Up/Down, Home/End, Enter, and ordinary pointer selection; fits within the viewport on narrow
  screens; and stays at or below `16rem` so it does not dominate compressed three-column layouts.
- During a normal running root turn, the primary composer submit action captures the current doc,
  attachments, permission profile, Specialist, Session, Agent Frame, and Message Branch into a
  renderer-memory queue instead of overlapping the active runtime prompt. The queue drains one item
  at a time after the bound Session becomes sendable, including while another Session is selected.
  An open or running Side chat allows both automatic dispatch and Send now in its parent Session.
- Show the queue disclosure at the right edge of the Notebook chrome above the ordinary composer.
  Expanded rows render as a compact list at the top of the form using its existing surface with
  hairline separators rather than nested cards. Dragging over another row moves neighboring rows
  aside to preview whether the item will land before or after it. Each row also supports Arrow
  Up/Arrow Down keyboard reordering, Edit, Remove, and Send now. Edit moves an item back into an
  empty composer, including its annotations, attachments and unfinished transfers. Restored queue
  edits retain their branch, authorization, model configuration and historical revision target in
  renderer memory. The composer identifies queued editing; Exit queued editing keeps the content
  as an ordinary draft. Submitting a restored edit reuses queue admission and dispatch. Send now promotes the item and first tries to inject it into the current
  run through the agent framework's native follow-up, without cancelling that run. While inject is in
  flight, the row shows a sending state. Native follow-up validates the captured target against the
  bound runtime generation and rechecks the turn after asynchronous preparation. If inject is unavailable or refused, Send now keeps the live
  turn and sends the promoted item after that run finishes; the row returns to queued. Stop remains
  the explicit control for cancelling a live turn without sending a queued message. Branch, admission,
  cancellation, or edit failures keep
  the row and show a recoverable inline error.
- Queued messages are transient and Session-scoped. They are not persisted across renderer restart.
  A collapsed queue still announces items needing attention. Removing an unsent item offers an
  eight-second Undo action, retaining its captured target and attachments until restored or expired.
  Closing with unsent queued messages requires an explicit decision to review them or force quit;
  messages already appended to the transcript do not count as unsent.
  Bind each item to its admission Message Branch and block branch switching
  while that Session has queued work; inline message edits remain available and enter the queue as revisions so a later dispatch cannot silently retarget it. Pause queue
  dispatch while a visible root or delegated Permission request is pending. Keep the Permission
  Profile selector and other Agent controls read-only until that queue is empty so every item retains
  its captured authorization level and Specialist binding.
- Blocking interactions own the composer lane in this order: Permission approval, credential
  request, Ask-User elicitation, Plan approval, then the ordinary composer. Side Chat lives in a
  right-hand Preview panel tab and does not take over this lane.
- Permission, credential, Ask User, and Plan surfaces overlay the ordinary composer lane and the
  transcript above it. Keep the ordinary composer and its status chrome in layout but visually and
  interactively hidden while the overlay is open. When a Session is waiting but its request details
  are unavailable, keep the ordinary composer visible and inert. Mount the overlay with its content,
  so opening, resizing, resolving, or closing a
  blocking surface never changes the message viewport height or the reader's scroll position.
- Hide both the Notebook-chrome queue disclosure and its expanded composer rows while Permission,
  credential, Ask User, or Plan owns the lane; keep the transient queue in memory so it reappears when
  the ordinary composer returns.
- Permission approval uses the shared bottom resize handle and replaces the ordinary composer while
  pending. Its embedded content uses the panel's single border rather than nesting another card. Show the resize handle and reserve space for it only when the height can change. The
  panel can grow upward only by the amount of currently hidden scroll overflow, never beyond
  `min(70dvh, 44rem)`; content that already fits cannot be stretched into empty space. At the maximum
  height, remaining content scrolls inside the panel while the title banner and Allow/Deny action bar
  stay pinned to the panel top and bottom. Pressing the resize hit area changes only the visible
  handle, not the full hit-area background.
- Ask-User elicitation uses the same content-bounded bottom resize behavior. Key the resize shell to
  the elicitation request so a new question starts at its natural height instead of inheriting the
  previous question's manual height.
- Optional boolean fields distinguish an unanswered value from explicit Yes/No beside the switch,
  with Clear selection returning to unanswered. Empty optional text and multi-select values are
  omitted consistently by validation and submission. Choice-question input and the current step
  survive Session navigation in renderer memory; they remain separate from confirmed steps and
  are cleared when the request settles. Unsubmitted edits are not persisted across app restarts.
- Plan approval uses the same content-bounded bottom panel shell and single-border embedded surface.
  Its compact summary normally has no hidden overflow, so the top resize handle cannot stretch it
  into empty space. The card shows the Plan lifecycle, task summary, confidence, and inline revision
  field; keep only Open and Approve in its top action group. Open activates the Plan in the right
  Preview panel, where the complete Plan and the separate Dismiss action remain available.
- While Permission
  approval, Ask-User elicitation, or Plan approval owns the composer lane, hide the Notebook, jobs,
  and Plan status chrome above it. Restore that status chrome only with the ordinary composer.
- Textarea: `min-h-[36px] max-h-[200px] py-1.5 text-[15px] leading-relaxed text-text-000 placeholder:text-text-100`.
- Empty composers show an **Input help** ghost icon action beside the placeholder. Its popover and the editor's `aria-describedby` expose the same complete platform-specific command list (`/` for Skills, `@` for files and Library, `#` for Sessions, global search, and history navigation). Hide the action once content exists; narrow and assistive-technology users must not depend on a truncated placeholder.
- Toolbar action buttons are `h-8 w-8`; send uses `bg-primary text-primary-foreground hover:bg-primary/80`, cancel uses `bg-bg-200 text-text-000 hover:bg-bg-300`.
- Read-only state: apply `opacity-50` to the input content and action area as a whole, but do not shrink the layout.
- Drag-and-drop state: use `ring-ring/50`, `border-ring/50`, or a semantic success token. Do not hardcode a new green.
- Native files can be dropped anywhere in the central conversation (header, transcript, empty
  space, or composer), excluding the left navigation, right preview, and portal dialogs. Use one
  bounded overlay with neutral attachment/package wording because native hover events may hide
  filenames. Ordinary files use the existing composer intake and remain draft attachments until
  submission; one `.science` package opens the existing Project import flow. Reject mixed package
  batches without partially attaching or importing. Respect blocked composer and Project availability.
- Reject native drops containing folders before attachment staging or package import, including
  folders named with a `.science` suffix. Add nothing from that batch, preserve existing attachments,
  and show a dismissible notice directing the user to select files inside the folder instead.
- Project Home also accepts one `.science` package across its content area with the same bounded
  overlay. Dropping opens the existing destination Project picker, followed by the existing import
  preview and confirmation; Home does not preselect the previously visited Project.
- Keep the new-Session `.science` import guide and keyboard-accessible picker visible at rest.
  Ordinary file drags must not highlight that package-only guide. Clear hover feedback on leave,
  drop, cancellation, or window blur.

### Resource Viewer / File Library

- Right viewer area: `border-l border-border/20`; the light split line is `rgba(31 31 30 / 0.2)`.
- Viewer container: `m-2 rounded-lg bg-card shadow-sm overflow-hidden`; target size is approximately `655px x 644px`.
- Viewer header: `h-9 px-3 flex items-center gap-2`.
- Viewer toolbar buttons: `Button variant="ghost" size="icon"`, `size-7 rounded-md`.
- Image / document preview area: `flex-1 min-h-0 overflow-auto bg-card`.
- Session-package attachments show a muted source Badge below the original filename. Resource
  badges pair `attachment-skill-*` (green), `attachment-connector-*` (violet), or
  `attachment-specialist-*` (blue) surfaces with their foregrounds in both themes. Show extraction
  progress using `PreviewLoadingContent` in the file body. Open extracted members inside the ZIP tab.
- Empty preview panel shell and scroll body use `bg-bg-10`.
- CSV/TSV previews use the first record as column headers and explicitly disclose that convention,
  including for files without headers. Byte-limited reads and parser row limits independently make
  the total unknown; show only the previewed row/column range in that case. Show an exact total only
  when neither limit truncated the content. Keep parsing and rendering bounded.
- File library search: `Input` or `CommandInput`, with focus using `ring-ring`.
- File library view switch: `ToggleGroup type="single"`; inactive hover uses `bg-muted`, and the selected item uses `bg-bg-400 text-text-000`. Keep these states neutral rather than using `accent`.
- File row: `h-9 rounded-md px-2 hover:bg-bg-200`; keep the text color unchanged on hover.
- File card: `rounded-lg border bg-card p-2 shadow-sm hover:border-border-200 hover:bg-bg-100`.

## Page Guidelines

### Home

- Root: `min-h-svh bg-background text-foreground`.
- Container: `mx-auto max-w-[1080px] px-8 py-7 pb-16`.
- Header: `flex items-center justify-between`.
- Language and theme preferences live in Settings > General > Appearance; omit their shortcuts
  from the Home header. The Settings gear opens Settings directly.
- Brand title: display `Open-Science`, `text-[26px] leading-none font-medium`.
- Global search: expose a `Search` ghost icon action in the header; it opens the same shared dialog as
  `Cmd/Ctrl+K` and does not maintain a second search state.
- Global search opens directly on the result groups without a recent-query chip row. Search queries are not recorded in browser storage; existing recent-query data is left unused.
- Global search filters: keep a labelled, primary-tinted Filters button fixed at the right of the
  horizontally scrollable category row. The button reveals a full-width second row containing the
  existing scope, order, time, and category refinement controls. Use `aria-expanded` and
  `aria-controls`; collapsed controls must leave the keyboard tab order. Collapsing retains filter
  values, and a numeric badge counts effective non-default controls (including order). Reopening
  search collapses the row without persisting its visibility. The expanded button uses a stronger
  primary tint. Keep both themes and narrow windows usable.
- Account menu: `Button variant="ghost" size="icon"`, `size-9 rounded-lg`.
- Main create button: `Button variant="outline" size="sm"` or `Button size="sm"`; the compact button is `h-8 px-3 text-xs rounded-md`.
- List title: `text-[17px] leading-6 font-medium`.
- Projects title: use `GalleryVerticalEnd`; activity counters sit beside each Project name and split
  `running` from `waiting on you` rather than presenting one ambiguous total.
- Project actions: use the shared Session dropdown styling and size the surface to its content so
  inline padding stays balanced. The first action is `Pin project` / `Unpin project`, using an outline
  / filled star; `Settings` opens `Project Settings` for Name and Description, and its edit action is
  labelled `Save`. Pinned Projects form the first group while each pinned and unpinned group retains
  the existing most-recent-activity ordering.
- Project description: explain that the optional description is shown in the Project list for the
  user's reference and is not included in the agent prompt.
- Session updates: show a responsive card grid above the Project/Recent columns for
  every non-archived Session that is `running`, `waiting-permission`, `waiting-plan-approval`, or has
  an unread `task.completed` notification while idle. Cards occupy one column on compact screens and
  two columns on desktop, filling rows from top to bottom. Waiting Sessions come first, then running
  Sessions, then completed Sessions. Every card opens its Session and contains only the Session title,
  Project name, state, and state-relative time. Cards use the clickable pointer cursor. Opening a
  completed Session marks its task outcome read, so that card no longer appears when the user returns
  Home. A completed card also reveals a dismiss action on pointer hover or keyboard focus; dismissing
  marks every unread completion outcome for that Session read without opening it, and the action stays
  visible on touch devices.
- Home reads live Session projections from the application-level runtime owner; it does not mount
  Workspace commands or preview side effects. Background artifacts remain durable, but only the
  foreground Workspace for their owning Project may auto-open a molecule preview.
- Session activity labels: the Home and Project summaries combine every waiting reason as
  `waiting on you`, while individual Home cards and Workspace rows show the exact shared reason:
  `waiting-for-user` maps to `Waiting for your answer`, `waiting-permission` maps to
  `Waiting for permission`, and `waiting-plan-approval` maps to `Waiting for plan approval`.
  `running` maps to `Running`; unread successful outcomes map to `Completed`. Use the
  existing `session-running`, `session-waiting`, and `success-000` tokens. `session-running` is blue
  in both themes; Running uses a rotating loader in Session update cards and Project counts plus an
  intermittent left-to-right light sweep over the card title, with both title and loader static under
  reduced motion. Waiting keeps its amber pulse, while Completed uses a static green check in both
  the Session update card and message center.
- Session update cards and the Projects / Recent sessions containers use `shadow-card` without an
  additional border, so its built-in hairline ring matches the New project button instead of
  stacking into a heavier outline.
- Recent sessions: the secondary line is always the owning Project name, never a prompt preview or a
  repeat of the Session title. Once the Session catalog is complete, if the entire Recent sessions
  list is empty, each Project row also shows its artifact count from a complete Project Files index;
  partial index counts are omitted. While those counts are visible, Project Files change events
  refresh the affected Project so index repair and file changes do not leave stale totals.
- Global search Session rows share the same result skeleton as Artifact rows: a `size-10` leading
  visual anchor, two text lines, and stable trailing metadata. Artifact rows use their thumbnail and
  contextual actions; Session rows use a neutral icon tile and show their SQLite-backed `#number` as
  quiet monospaced tabular text. Do not render a redundant Session type badge. A pure numeric query
  matches positive Session-number prefixes and ranks an exact number first; nonnumeric queries remain
  title-only so global search does not expand into message-body or metadata search.
- Session title search compares NFKC-normalized, lowercase text while preserving the original title
  for display. Compatibility forms (including full-width input) and composed/decomposed accents
  match; accents remain significant, so substring matches must include any trailing combining marks
  (including the dot produced by lowercasing `İ`). `ß` is not expanded to `ss`. Full-width numeric queries
  follow the same Session-number lookup as ASCII digits. This policy applies to the local Session
  title catalog, not the separate Artifact filename search.
- List row: `h-10 rounded-lg px-3 hover:bg-accent hover:text-accent-foreground`.
- Inline more actions use opacity reveal only in `(hover:hover) and (pointer:fine)`. Coarse pointers keep the action visible with a 44px target (`size-11`); desktop retains `size-7` and the hover/focus/open behavior.

### Onboarding

- Root: `h-svh overflow-y-auto bg-bg-10 text-text-000`.
- Container: `mx-auto min-h-full w-full max-w-[1040px] px-4 py-5 sm:px-8 sm:py-7`.
- Brand: reuse the exact Home treatment, `font-serif text-[26px] font-medium leading-none tracking-[-0.02em] text-text-000`; do not recolor it with `primary`.
- Main layout: one column with compact spacing below `md`; at `md` and wider use `mt-12 grid grid-cols-[240px_minmax(0,1fr)] gap-10`. The left column is unframed introduction/progress, and the right column is the only visible work card.
- Work surface: one shadcn `Card`, `min-h-[420px] gap-0 rounded-lg bg-bg-000 py-0 shadow-card ring-1 ring-border-200`; do not nest visual cards inside it.
- Current step uses `bg-primary text-primary-foreground`; completed and inactive labels remain neutral.
- Commands use shadcn `Button`; primary commands inherit the shared deep-green `primary` variant.
- If the default data location cannot be loaded and no custom location is selected, keep Continue disabled and preserve Retry, Back, and Browse. A confirmed custom location may still use the existing restart confirmation; never treat an unknown location as an implicit default.
- ProviderForm field guidance uses the shared `FieldHelp` component next to the field label. It accepts only `content: ReactNode`; field types and copy mappings remain owned by the form.
- `FieldHelp` uses a neutral shadcn `Button variant="ghost" size="icon-xs"`, overridden to `size-[18px] rounded-full bg-transparent text-muted-foreground/50`. Hover, keyboard focus, and open states use `bg-muted text-foreground`; it uses Lucide `CircleHelp` and never uses `primary`.
- Provider type, Base URL, API key, and Supported models descriptions live only in the shared shadcn `Tooltip` (`max-w-[280px] px-3 py-2 text-xs leading-5 whitespace-normal`); do not render helper copy below those controls. Validation errors remain inline below their inputs.
- If OS secure storage is unavailable, retain the reduced-protection warning above the form and make the Tooltip copy describe that state accurately.

### Workspace

- Root: `flex h-svh min-w-0 overflow-hidden bg-bg-10 text-foreground`.
- Root shell: `h-screen overflow-hidden bg-bg-10 p-[10px] text-[13px] leading-normal text-text-000`.
- Left navigation: the resizable panel collapses to `0%` and retains its reopen control; expanded state uses the workspace navigation owner.
- Top tabs: `h-11 px-2`, active tab `h-8 rounded-md bg-accent`.
- Activity stream: `ScrollArea className="min-w-0 flex-1"`.
- Composer: fixed to the bottom of the activity stream and constrained to `max-w-4xl`, with the composer text track aligned to the message content.
- While the root turn is busy, the composer primary-action slot shows Stop for an empty or unavailable draft and switches to an upward-arrow queue action when the draft can be submitted. Clicking the arrow or pressing Enter adds the draft to the message queue; clearing or successfully queueing the draft restores Stop. Keep Stop in the options menu while the queue action occupies the primary slot. Retain the same two-control width (primary action and options) so the model picker and pointer targets do not shift. Pending Stop shows progress and blocks duplicate cancellation and queue submission.
- Right viewer area: `border-l border-border/20`.
- Side chat headers follow Replay chrome: a compact title/information popover on the left and ghost icon actions for the main Session, full screen, and close on the right. The information popover identifies the owning Session; it does not represent the exact conversation context snapshot. Reuse tool-panel expansion so draft, transcript and running state survive layout changes; returning to the main Session collapses the expanded surface.
- Desktop side-panel dividers reveal a centered, full-height 2px `text-200` line on hover,
  keyboard focus, and drag. Mouse resize targets extend 10px to either side of the divider;
  collapsed dividers stay hidden and disabled. Keep the one-pixel layout footprint.
  Arrow-key resizing must work on first opening and after collapsing and reopening either panel.
- Right card: `m-2 rounded-lg bg-card shadow-sm`.
- An open Notebook Variables view shares the Preview with the Notebook and manual kernel terminal
  when the Notebook surface is at least `55rem` wide, using a fixed 40% right column. Below that
  container width it collapses to the focused Variables view; resizing back preserves the user's
  open intent. The outer Preview remains the only horizontal resize control.
- Conversation panel shell: `bg-bg-10 p-2 pl-4`.
- Composer area uses a top fade `bg-gradient-to-t from-bg-10 to-bg-10/0`.
- Message scroller and preview panel both use `bg-bg-10`.
- The **First message** shortcut reveals after upward scrolling and auto-hides after idle. Hover or focus-within pauses that timeout; pointer leave or focus exit resumes it. Never hide a focused control or move it to `tabIndex=-1` while it remains the active element.

#### Composer skill selector

- The composer input is a `contenteditable` editor (`role="textbox" aria-multiline`), not a textarea, so it can hold inline non-editable mention chips. Its muted `text-text-300` placeholder is `Ask anything — / skills · @ files · # sessions · ⌘K search · ↑↓ history` on macOS and uses `Ctrl+K` on Windows/Linux. `/` selects a Skill, `@` selects an artifact file, an exact Library reference, the current Project's Library, or a Collection retrieval scope, and `#` selects an active Session (current Project first, then other active Projects). Retrieval scopes are visually separated from exact references and carry no catalog records or file bytes; `@Library` is Project-scoped in Workspace and instructs the Agent to page through only records associated with the trusted current Project. A global user-level Library search requires an explicit `scope: "library"` tool request, while exact composer references can be searched together with `scope: "items"` and their item ids. Every Library search card exposes its scope, query, page, result range, total count, and representative titles. A literature-review Artifact can additionally freeze the complete reviewed item/revision set, retrieval criteria, and app-owned capture time in its Literature manifest. Session rows show timestamp before source Project and the SQLite-backed `#number` at the right. A pure numeric query matches Session-number prefixes and ranks an exact number first; other queries continue to match title or Project. Session chips persist only `{ type: 'session', sessionId, title }`: the title is a reference-time display snapshot, while navigation and Host reads resolve the globally unique `sessionId` dynamically.
- `ArrowUp` at the logical start recalls prompt history and `ArrowDown` moves toward the saved scratch draft. Existing Sessions use User Messages from the current visible Branch only; New Conversation uses the most recently active same-Project Sessions' visible opening prompts. Turns with top-level uploads are excluded, while structured Skill and explicit `@` chips are restored. Deleted or Specialist-disallowed Skills become plain `/<name>` text. Mention popups, IME composition, selections, modifier arrows, staged attachments, and normal multiline caret movement retain priority.
- Composer undo and redo are application-managed across text, mention chips, long pasted text, and staged attachments. `Cmd+Z` / `Cmd+Shift+Z` on macOS and `Ctrl+Z` / `Ctrl+Shift+Z` on Windows and Linux move backward and forward through the current draft's bounded in-memory history. A new edit after undo discards the redo branch; send, clear, prompt-history replacement, customize prefill, and Session deletion clear both directions.
- Typing `/` at a word boundary opens a **skill popup** above the input: `absolute bottom-full mb-1 z-50 bg-bg-000 border-0.5 border-border-200 rounded-xl shadow p-1.5 min-w-[320px] max-w-[440px] max-h-[min(45vh,18rem)]`. It is a `role="listbox"` of `role="option"` rows — name (`font-medium text-sm truncate`) + source badge (`text-[10px] px-1.5 py-0.5 rounded bg-accent text-accent-foreground`) + 2-line description (`text-xs text-text-300 line-clamp-2`); active row `bg-bg-200 !text-text-000`. Plain `Tab` and `Enter` both select the active option; modified `Shift+Tab` keeps normal backward focus navigation. A footer hint bar shows `↑↓ navigate · Enter / Tab select · Esc close`. The `@` artifact popup follows the same selection contract and leaves plain `Tab` untouched while no selectable result is available.
- Selecting inserts an inline **skill chip**: `inline-flex px-1.5 mx-0.5 bg-skill-chip text-skill-chip-foreground rounded text-sm font-medium select-none`, `contenteditable="false"`, label `/<Name>`, carrying `data-mention-type="skill" data-skill-id`. Backspace deletes the whole chip; chips are atomic to caret motion. Inline mentions and editable template slots have no vertical padding so inserting one does not increase the height of an otherwise single-line draft.
- On send, chips serialize to `/<Name>` inline in the visible message, and their skill ids are carried as `forcedSkillIds`: the agent prompt is prefixed with a steering nudge naming the skills. Main Agent can select only Skills currently enabled for Main; the main process rejects stale or forged disabled Skill ids. A Specialist sees its exact assigned scope and may force-load an assigned Skill that is disabled for Main for that turn only (the message text the user sees is unchanged).

### Settings

- **Network / Agent & Notebook network** retains shared Settings history and breadcrumbs. Explain
  restricted public HTTPS reads and broad domain grants before the custom-public-domain editor.
  Built-in services use collapsed groups with explicit expand affordances; switches mean automatic
  access, while disabled groups require approval and required package services remain locked.
- Put hostname validation beside the input, distinguish Add to list from Save changes, and report
  unsaved changes through the shared leave guard. Save blocks concurrent edits; errors retain drafts.
  Explain that saving resets protected connections. Inactive protection gets an explicit scope notice.
- Custom public domains accept exact hostnames, leading `*.` rules, and pasted HTTP(S) URLs.
  URL input saves only the hostname, preserving subdomain labels such as `www`; scheme, port,
  path, query and fragment are discarded. Wildcards cover every descendant subdomain but not the
  root domain, which must be added separately. Explicit ask rules and private-address blocks remain
  effective. Existing exact-host settings need no migration; older versions may drop wildcard rules.
- Trusted private services have a separate local-only flow: exact hostname and port, DNS review,
  displayed address set and installation-wide data-sending consequence, then explicit Add and Save.
  Input edits invalidate prior reviews; late results cannot restore them. Saved rules support review
  again and removal. DNS review does not claim connectivity. Private trust never admits link previews.

- Use a large `Dialog`; the restored panel is `h-[min(688px,calc(100vh-2rem))] w-[min(960px,calc(100vw-2rem))] rounded-xl border border-border bg-card shadow-dialog`. Maximize uses `inset-4`, filling the viewport with a stable 16px margin and never shrinking the restored panel.
- Settings consumes the global semantic palette: background `#FAFAF8`, card/popover `#FFFFFF`, muted/secondary `#ECECEA`, border/input `#DEDEDA`, foreground `#202321`, and muted foreground `#646762`. Do not scope token overrides to the dialog or use `body:has(...)`; Radix portals inherit these root tokens directly.
- Left navigation: `w-48 shrink-0 border-r border-border bg-background`, divided into a `min-h-0 flex-1 overflow-y-auto` destination list and a fixed auxiliary footer. The destination list uses `p-3` and four labeled groups — **System** (General), **Intelligence** (Model, Agent, Skills, Specialists, Memory), **Connections** (Connectors, Network, Remote, Credentials), **Workspace** (Tags, Permissions, Runtimes, Storage, Compute, Usage, Archived); each group has a `text-xs font-medium text-muted-foreground` heading over its rows. **Archived** is the final Workspace destination rather than a pinned or singleton group. The footer keeps only the external **Feedback** action, separated from destinations by `border-t border-border` and padded with `px-3 py-2`.
- Nav item: `h-8 w-full rounded-lg px-2 text-sm gap-2 hover:bg-muted`, with a `size-4` leading icon (`text-muted-foreground`) and a truncating label.
- Active: `bg-muted text-foreground font-medium`; the neutral selection keeps deep green reserved for primary actions, focus, links, enabled switches, and success.
- Content header: `h-12 border-b border-border px-3`, a space-between row. Left cluster: back / forward `size-7` icon buttons (`ArrowLeft` / `ArrowRight`, `disabled:opacity-40`), a `h-4 w-px bg-border` divider, then either a breadcrumb or a plain `h2 text-sm font-semibold` title. Center: the settings-wide search field (`min-w-0 flex-1 max-w-xs`), a combobox whose results list deep-links across panels through the dialog's own navigation and briefly rings the landed panel's first content block with `--primary`; it is not mounted below the `md` breakpoint, so the search shortcut never targets an invisible field. Right cluster: a maximize / restore `size-7` toggle (`Maximize2` / `Minimize2`) and a `size-7` close (`X`); both use `hover:bg-muted hover:text-foreground`.
- Workspace navigation places a `ChartNoAxesCombined` **Usage** panel between **Compute** and **Archived**. Electron and Web read the SQLite Session Usage projection without opening Session files. The renderer reuses that projection for 10 minutes across panel switches; reopening Usage after expiry reloads it, while the visible refresh action always reloads it on demand. If that projection cannot be loaded, the panel shows a retryable error instead of calculating potentially incomplete totals from the currently hydrated Sessions. The projection duplicates provider-reported per-turn Usage from authoritative Session files and is not a separately editable UI ledger. Summary periods use local calendar boundaries, while the full-width heatmap and **Daily token usage** Input / Cache / Output bars show the latest 30 local days without horizontal scrolling. The daily chart states its 30-day total and uses rounded 100% / 50% / 0 axis marks with compact `k` / `M` / `B` labels. Conversation graphs are authoritative over their flat active-Branch compatibility view, and all graph branches contribute actual incurred token cost. Token totals include reported conversation and auxiliary usage. A fixed note explains that only reported usage is included and that older Sessions or some providers may not report usage; the page does not estimate missing tokens or display a per-run coverage ratio. Total Session / Project / Run / Artifact values are cumulative through now, while New Session / Project / Run / Artifact values are scoped to the selected period and vertically paired with their corresponding totals. New Artifact records persist `createdAt`; historical records without it fall back to the timestamp of their first associated message. Archived Sessions and Projects remain included. Individually deleting a Session removes its Usage contribution, while deleting a Project retains that Project's metadata and the Usage facts of Sessions not previously deleted individually so historical Project and global totals remain cumulative.
- Breadcrumb: a clickable root segment (`text-muted-foreground hover:text-foreground`), a muted `/` separator, and the truncated current page label in `text-foreground`, all at `text-sm font-semibold`.
- Right content column uses `bg-card`; its content area scrolls independently (`min-h-0 flex-1 overflow-y-auto`). Panels pad with `p-5`, and maximize mode constrains inner content to `max-w-[880px]`.
- First-level groups use `SettingsSection`: `text-base font-semibold` title, optional `text-[13px] leading-5 text-muted-foreground` description, and a hairline separator between groups. Do not wrap ordinary sections in cards. General and Tags open with `SettingsPanelHeader` — a fixed panel-top layout of title, description, and an optional panel-scoped search plus primary action pinned to the trailing edge.
- General > Appearance keeps Theme, Interface scale, and Language together. Interface scale is a compact single-select control with 90%, 100%, 110%, and 125% options; it applies immediately to the desktop renderer and persists per device.
- General begins with **About**, keeping app identity, version/update controls, Help Center, and release history easy to find before the preference flow. The identity/update row uses `SettingsRow`; Help Center and Release notes are full-width, divided `ExternalTextLink` rows with inline lucide icons and a trailing `ArrowUpRight`. On devices with hover support, a fine primary pointer, and no coarse pointer, each resource title rests vertically centered while its supporting description is transparent; pointer hover or keyboard focus reveals the description and changes the leading icon from muted foreground to `primary`, using transform and opacity only. Touch and coarse-pointer surfaces keep the description visible, including hybrid devices that also report hover support and a fine primary pointer. Both resources open in the system browser through the shared external-link policy; Settings never embeds a documentation browser.
- Preference label/control pairs use `SettingsRow`: a two-column grid with the label and optional description on the left and a stable `12rem` to `20rem` control column on the right. Create and edit forms use one consistent stacked field rhythm instead: a visible `text-sm font-medium` label above a full-width Input, Textarea, or Select, followed by helper or error text. Cards remain for repeated objects, install/status surfaces, paths, errors, and drop zones.
- Theme and browser-local language preferences synchronize across same-origin tabs through storage events. Invalid or removed preferences return to System; desktop language remains owned by Main. Failed desktop language saves restore the confirmed language across the interface and cache, with a dismissible error at the visible language control; selecting a language retries the save. Late replies do not override newer choices.
- The Windows/Linux app-icon picker translates built-in option labels, accessible names and descriptions. Preview loading shows progress, a retryable error or an explicit empty result. Missing capability hides the section; a missing current preview names the saved icon without changing its selection.
- Runtimes uses a compact Workbench hierarchy: Recheck owns its last-checked timestamp directly below the button; a checking or healthy Notebook network guard is a neutral status row while warning and failure states retain semantic status colours; environment-specific Packages and Reinstall actions share one card action row, with Reinstall kept secondary until recovery is blocked.
- Editor fields needed for the primary task stay visible. Optional or uncommon fields live under a borderless **Advanced settings** disclosure with `aria-expanded` / `aria-controls`; it is collapsed by default and opens initially when imported credentials must be entered or existing advanced values would otherwise be hidden. Do not wrap the disclosure in a card.
- Form textareas use the shared `Textarea`; binary settings use the shared `Switch`.
- Memory note and category drafts retain the object identity and revision captured when editing begins. External snapshots show a read-only **Latest saved version** alongside the unchanged draft. A conflicting save preserves the draft and reports the existing conflict error; Cancel and reopening the editor starts from the latest saved values. No automatic merging or overwriting is offered.
- Network > Proxy is a breadcrumb-backed second-level form. It offers System (the historical default), Manual, and Direct modes; Manual uses a labeled proxy URL, optional bypass rules, blur/save validation, and explicit rejection of embedded credentials. System keeps per-request OS/PAC resolution inside Electron while new agent processes inherit only the proxy environment present when Open-Science started; Manual supplies a fixed proxy to both stacks, and Direct clears proxy variables. Saving reports inline loading, error, or quiet success and explains that only new requests and processes adopt the change; live agents, notebook kernels, and installers are not restarted.
- Select fields use `Select`, with a `32px` trigger height.
- A visible Settings search or filter field owns the platform search shortcut: `Cmd+K` on macOS and `Ctrl+K` on Windows/Linux focus it without selecting or clearing its value. The topmost nested Settings dialog wins over a search behind it; hidden or disabled searches do not intercept the shortcut. Persistent list-toolbars show the shortcut as right-aligned keycaps inside the field, while transient searches such as runtime-package and Specialist capability filters expose the same behavior through `aria-keyshortcuts` without repeating the visual hint.
- The first Escape in Settings search closes the result list but preserves input focus and does not reopen it until typing or ArrowDown. A later Escape follows ordinary dialog dismissal; IME composition keeps priority.

#### Resource identity and display names

- Connector, Skill, and Specialist `name` values are stable invocation identities. They are fixed after creation and are used by host APIs, generated Skill documents, package references, and policy routing. Editing a presentation label must never change these references.
- `displayName` is presentation-only and may appear in lists, search results, prompts, and approval UI. Connector and Specialist editors may change it freely. A Skill may read an optional `displayName` from external `SKILL.md` frontmatter and falls back to `name`; built-in Skills and app-generated Skill exports omit that non-standard field, and the app does not maintain a separate Skill display-name field outside the manifest.
- A Specialist also has an immutable public `id`. Create infers it from a compatible `name` by normalizing case, whitespace, underscores, and repeated hyphens; an unsafe, reserved, or already-used inferred value falls back to a UUID. Advanced settings may override the ID before creation, subject to the same lowercase-letter, number, hyphen, reserved-prefix, and uniqueness checks. Export writes this stored ID to `manifest.json`, so marketplace folders can use the stable `specialists/<id>/versions/<version>` path. Existing Specialist IDs are preserved without migration.
- Connector context follows a distinct derived path: after live tool discovery the app generates an on-demand `mcp-<name>/SKILL.md`. Its frontmatter identity and every `host.mcp` example use immutable `name`; `displayName` may appear only in generated prose (or through an explicit `listConnectors()` result). Updating a Connector regenerates this document and reloads Skills without creating an invocation alias. Auth-recovery guidance derived from Connector configuration and discovered login tools remains part of the generated document.
- A custom Connector also has an immutable local `id`. Create infers it from a compatible `name` by normalizing case, whitespace, underscores, and repeated hyphens; an unsafe, reserved, or already-used inferred value falls back to a UUID. Advanced settings may override the ID before creation, subject to the same lowercase-letter, number, hyphen, reserved-prefix, and uniqueness checks used by Specialist IDs. Local Specialist capability references and durable permission grants use the stored ID, while runtime calls, generated Connector Skills, and portable package references use the immutable lowercase-hyphenated `name`. Package import/export resolves between the two through the live Connector catalog. Existing Connector IDs are preserved without migration. Deletion atomically removes the Connector and records its ID in an optional pending-deletion journal before permission grants and Tag assignments are pruned; the ID remains reserved until all cleanup succeeds, and startup retries journaled cleanup before refreshing Connector Skills.
- Connector template schemas use snake_case JSON keys while application-facing TypeScript objects remain camelCase. Schema v1 treats the public `oauth.client_id`, `oauth.redirect_uri`, and boolean `required_secrets.oauth_client_secret` marker as optional additions, so existing v1 templates remain importable and pre-registered OAuth clients can round-trip without a schema-version bump. Export never includes secret values, and import does not synthesize compatibility aliases from a display name or accept the earlier camelCase JSON keys.
- Specialist package schema v1 uses snake_case JSON keys (`display_name`, `system_prompt`, `skill_ids`, and `connector_ids`) while application-facing TypeScript objects remain camelCase. Package `name` stays the immutable invocation identity, the capability arrays contain portable names, and local Specialist persistence contains installation IDs. Import rejects the earlier camelCase JSON keys. Featured Skills are exported as references and are never copied into `skills/`. Additional package attachments are archive-scanned but ignored after preview; only content under `skills/<skill-id>/` enters the bundled Skill installation plan.
- Public JavaScript host APIs and their object fields use camelCase (`listSkills`, `listConnectors`, `attachSkill`, `displayName`, `systemPrompt`, and related fields). The agent-facing `host.compute` discovery/detail contract preserves its documented wire field names: `listRegistered()` and `listPreferred()` summaries use `provider_id` and `display_name`, while the `details(providerId, { mode: 'read' })` probe snapshot uses `probed_at`, `exit_code`, `error_tail`, `mem_mib`, and `detected_scheduler`; its public method names remain camelCase. Internal transport operation names may remain snake_case behind that boundary.

#### Cross-resource Tags

- Resource assignment pickers in Literature, Skills, Connectors, and Specialists share a
  searchable combobox. Opening focuses the input; filtering highlights the first matching Tag.
  Up/Down cycle through matches and the final **Create** option; Enter activates the highlighted
  option. Existing Tags toggle assignment. With no matching Tags, Enter creates and assigns the
  input name. Exact normalized names suppress duplicate creation; IME confirmation never submits.
  The active highlight is independent from the checkmark indicating an existing assignment.
- Escape dismisses the picker and restores its trigger. Tab dismisses without submitting and
  continues keyboard navigation. Keep each owner's existing close-on-select policy: Literature
  supports repeated selection; Settings summaries close after all current saves succeed. Pending
  creation cannot be submitted twice. Existing Tags update checkmarks optimistically without
  spinners or disabling other options; users can select or deselect while saves are pending.
  Failures remain visible in the picker with the query retained;
  newer input and reopened pickers are not overwritten by an older asynchronous completion.
  The full Tags editor remains the place to choose a custom name, icon, and color.

- Settings -> Workspace -> Tags is the shared organization surface for catalog resources. V1
  adapters cover Skills, Connectors, runnable Specialists, Literature references and PDF annotations; the Reviewer placeholder is excluded.
  The bordered master-detail frame owns the available content height: its independently scrolling
  left column uses the shared muted panel background, while the right detail column uses the shared
  card background. The left column manages Tags and the right column aggregates assigned resources
  with resource-type and text filters. Selecting a result navigates through the existing Settings
  history to that resource's detail or editor.
- The Tag list is a single-action selector: every row keeps its resource count in one right-aligned
  trailing column. Persistent edit and delete icon actions belong to the selected custom Tag's detail
  header instead of individual list rows; the protected Favorites Tag exposes neither action. A
  leading handle reorders custom Tags by pointer or keyboard. Favorites instead shows a fixed lock
  affordance and always remains first. **New Tag** is the final left-column action. Create and edit
  open as breadcrumb-backed Settings second-level pages with the same stacked form rhythm and
  bottom-aligned Cancel / Create or Save actions used by other Settings editors; Back and Forward
  restore the corresponding list or form history entry.
- A Tag may belong to any number of resources and a resource may have any number of Tags. The same
  Tag filter is available in the three catalog panels and in the Specialist capability picker, but
  Specialist persistence continues to store concrete Skill and Connector IDs rather than a dynamic
  Tag query.
- Favorites is a protected built-in Tag. Its persisted row has the stable `systemKey` `favorite` and
  fixed seed ID `tag-favorite`; application behavior checks `systemKey`, never the ID. Its localized
  label, star icon, and amber color come from the renderer registry. Custom Tags persist one
  user-entered display name plus fixed-palette icon and color keys; custom names are not translated.
- Custom Tag IDs use Prisma CUID generation. `nameKey` is a main-process-only uniqueness key derived
  from the cleaned display name with NFKC normalization and deterministic lowercase; it never crosses
  the renderer contract. Names compare case-insensitively without changing the cleaned display value
  shown to the user.
- SQLite owns `Tag` definitions, their unique contiguous `sortOrder`, and `TagAssignment` edges.
  Favorites owns position `0`; custom Tags own positions `1..N`, and newly created Tags append. The
  ordered Tag snapshot is the single global presentation order, so every resource with multiple Tags
  renders its badges in that same order. An assignment's composite identity is
  `(tagId, resourceType, resourceId)`; deleting a custom Tag cascades its edges. `resourceType` stays a
  registry-validated string so later resource adapters do not require a table rebuild. Catalog
  reconciliation prunes references to deleted resources, while each V1 resource-deletion workflow
  also removes its assignments before the deleted ID can be reused. Skill, Connector, and Specialist
  file formats are unchanged, and no pin, bookmark, Group, import/export, or cloud-sync data is
  migrated.
- Temporary catalog unavailability, including a Skill identity conflict, preserves existing Tag
  assignments. Reconciliation uses all existing resource IDs; adding assignments still requires an
  available resource. No catalog or assignment storage format changes are needed.
- A Tag editor keeps its draft and submission version when a newer snapshot arrives. A conflict
  blocks saving until the user reloads the latest values or explicitly keeps the draft for another
  save. That save still checks the acknowledged version. Reordering retains its existing timestamp
  semantics and can therefore require confirmation without discarding the draft.
- Resource catalog loading is tracked independently by type. Failed catalogs show a retry action,
  available resource rows remain visible, and Tag totals and type totals count known assignments
  even when metadata is missing. An incomplete catalog is not presented as an empty Tag.
- Resource rows and detail/editor surfaces share the same searchable assignment menu. Creating a Tag
  from that menu assigns it immediately with the default visual; the Tags manager can then change its
  icon or color. Assignment changes update optimistically and reload the authoritative snapshot after
  a failure. Rollback preserves newer authoritative revisions and other pending assignments; order
  rollback only runs while the failed operation still owns the current Tag array. The Tags browser
  keeps its selected Tag, resource filter, query, and scroll position when
  Settings history opens a resource and returns.

#### Specialist-scoped resources and Marketplace

- A Skill or Connector's access is derived from Main enablement and Specialist memberships, not a persisted scope enum. Current rows show actual users and a Manage access control; they do not show the historical four-state scope labels.
- Skill and Connector batch management keep search first, followed by the source/group and status filters in one row. Search takes the remaining width; narrow layouts shrink the controls and hide the decorative search keycaps while retaining the shortcut and accessible labels.
- Settings -> Skills and Settings -> Connectors combine Main Agent and named Specialists in one **All Agents/Specialists** filter; Main Agent is the first concrete option and filters by the existing enablement preference. Both catalogs omit the redundant scope filter.
- Skill and Connector rows project actual access as a fixed **Used by** label followed by a compact avatar stack before Tag badges: an avatar exists only when that agent can use the resource. Main Agent occupies the first slot only when enabled; named Specialists otherwise begin the stack, with up to three actual users visible and an exact `+N` overflow slot. Resources with no users render neither the label nor the stack. The stack spreads through transform-only motion on hover/focus and opens a bounded, scrollable non-modal popover on hover, click, or keyboard focus. Its compact continuous list begins with **Used by Agents and Specialists** and contains no status labels, divider, or empty-state row. Scrolling the surrounding Settings surface dismisses the popover before its trigger leaves view, while the bounded usage list remains independently scrollable. Main Agent is informative only; named Specialist rows navigate to their editable or read-only Settings detail and participate in Settings Back history.
- Skill and Connector detail pages keep their Main switch in an **Availability** section. Skill detail reuses the same actual-user avatar stack and compact popover instead of an unbounded wrap of name chips, and omits the access row when no agent uses the Skill; Connector detail retains its existing read-only Specialist list.
- Settings deletion remains a device-level action, distinct from removing a capability from one Specialist. A shared resource requires an impact preview before device deletion/removal; Specialist detail changes only that Specialist's membership. When a Specialist is deleted, its optional Skill checklist derives eligibility from live scope rather than package provenance: **Select all** selects only Personal or Imported Skills that are disabled for Main and have no other Specialist owner or reference, while retained rows stay disabled and explain the Main or other-Specialist usage. The existing package transaction journal remains recoverable until Marketplace provenance, deleted-Skill enablement tombstones, and Specialist/Skill Tag assignments are cleaned up; startup retries that idempotent cleanup before removing the journal. Specialist creation and writable Skill operations enter the same recovery barrier first, so deleted IDs cannot be recreated while cleanup for their previous generation is still pending. Bundled Connectors are never physically deletable.
- The Specialist Marketplace is external content, not a built-in catalog. The app loads signed static metadata from configured official mirrors or user-approved GitHub repositories, downloads a digest-pinned export-compatible ZIP only during the reviewed install flow, and defaults newly installed Skills to Main off. Marketplace listings render as a responsive grid of cards (identity tile, name, status and trust pills, summary, publisher and version, source, and the View details / Manage action) rather than a stacked row list, with a filter-chip row scoped to fields the signed schema already carries — **All**, **Official**, **Community**, and **Updates available** with catalog-wide counts. Marketplace cards derive **Installed** / **Update available** from persisted provenance plus the current imported Specialist identity; deleting or replacing that Specialist must not leave a stale installed badge. New provenance stores both the upstream artifact digest and the selection-filtered ZIP digest actually installed. Historical records without the latter remain readable but fail closed without an exact installed badge until a later reinstall/update records it.
- Installed custom Specialist rows render capability scope, acquisition source, publisher, package version, and local-change status as separate read-only badges rather than one separator-delimited sentence. Exact digest-linked provenance shows **Marketplace** plus its publisher; ordinary or unverifiable historical imports show **Imported ZIP**. If more than one Marketplace source has exact provenance for the same installed archive, the latest `installedAt` record supplies the displayed publisher.
- A custom Specialist row's avatar is a separate 44 px quick-edit trigger rather than part of the detail button. It opens a compact, collision-aware appearance popover containing the same grouped shared app icon registry and six colors as the full editor; the icon groups sit in an aligned, bounded scroll area so the quick surface stays compact. Each choice saves immediately through the existing revision-checked Specialist update path, updates the avatar optimistically, stays open for a second choice, and rolls back with an inline retry on failure. Built-in Specialists and Reviewer remain display-only, while the rest of the row continues to open the full editor.
- After successful signature and digest verification, Marketplace root and release bytes are retained as a replaceable last-known-good cache. An unavailable source may show those verified listings with their refresh time, but installation still requires a currently downloadable ZIP with the pinned digest. User-added source removal deletes its cache without deleting installed Specialist provenance.
- Marketplace listings may declare an optional non-empty Author distinct from their required publisher. The Author appears on Marketplace cards and release details only when present; it is signed catalog metadata and is not persisted into the installed Specialist profile.
- Marketplace updates use the same two-stage download/review interaction and atomic Specialist package overwrite transaction as installation. The user explicitly confirms the installed and incoming versions plus any local-change or shared-Skill conflicts; newly added Skills remain disabled for Main, and existing resources are retained unless the user removes them separately.

#### Skills panel

- Panel navigation is breadcrumb-driven: the list, detail, create, edit, import, and upload screens are second-level pages reached through the settings header's back / forward history and maximize control, not separate dialogs.
- The Imported group header keeps a neutral **Import** dropdown visible even when the group is empty or collapsed. It duplicates the existing upload, GitHub, and installed-folder actions from **Add skill** so both entry points remain available and share the same menu items and platform availability rules. The group description is source-neutral: **Skills you imported into Open-Science.**
- Directly copied Personal and Imported packages at `<configRoot>/skills/<source>/<name>/SKILL.md` use the same central catalog as Settings and every agent framework, where `<source>` is `personal` or `imported` and `<name>` is 1–64 lowercase letters or numbers separated by single hyphens. The shared agent system prompt supplies both absolute source paths: it may author a user-requested package in Personal, while Imported is informational and GitHub, attachment, search, preview, or confirmation sources remain on the application-owned import flow.
- `storageRoot` is the historical code name for this fixed, non-relocatable `configRoot`; it is not the user-selectable `dataRoot`. Personal and Imported source packages, Settings, and the app-owned agent profiles live below `configRoot`. `dataRoot` holds relocatable artifacts, notebooks, and rebuildable compute/runtime assets and does not participate in user-Skill discovery.
- Personal and Imported directories are the writable source of truth. The app scans those two sources into one central catalog; agent frameworks do not independently scan them in place. The user-Skill catalog observer watches `<configRoot>/skills`, coalesces bursts to at most one running and one pending reconciliation, and falls back to reconciliation every 30 seconds when recursive watching is unavailable. A catalog fingerprint change refreshes Settings and retires the current agent runtime generation. An active turn finishes against its existing generation, while every later turn resumes through a freshly provisioned generation.
- User-Skill compatibility hashing is incremental. A rebuildable index at `<configRoot>/runtime-support/user-skill-compatibility-v1.json` stores only relative package/file paths, file size and timestamps, and SHA-256 hashes; it never stores file contents or absolute paths. Unchanged files reuse their hashes, changed files are streamed through the hasher, deleted entries are pruned, and a missing or corrupt index is rebuilt from the Personal and Imported sources. The index lives outside `<configRoot>/skills`, so persisting it cannot trigger the catalog observer.
- Before an agent runtime starts, the enabled central catalog is copied into that framework's isolated, rebuildable Skill projection. Claude keeps its private profile at `<configRoot>/claude` and publishes Agent-readable Skills at `<configRoot>/runtime-support/agent-skills/claude/v1/<revision>/.claude/skills/<skill-name>`. Shared, isolated, and custom Claude sessions mount that revision as an additional directory for supporting-file access while keeping the workspace `project` settings source disabled. A primary-session-only, allowlisted loader aliases Claude's native `Skill { skill, args? }` call to the selected immutable package; its short always-loaded tool description points Claude to scoped canonical names and descriptions encoded as described constants in the `skill` input schema, avoiding Claude Code's per-tool-description truncation while keeping Featured, Personal, Imported, Connector, and Compute Skills discoverable without enabling workspace project settings. Discovery metadata is bounded to 256 Skills and 64 KiB per session; overflow packages remain explicitly invocable by canonical name through the schema's string fallback. Its Agent-facing server name is the neutral `skills`, so discovery and invocation expose neither an application plugin namespace nor an `os-` catalog marker. Reviewer, Side chat, and restricted inference sessions do not receive this loader or catalog: Claude gets an isolated empty projection, OpenCode and Codex skip application Skill and Connector materialization before their restricted profiles are applied, and Pi drops its Skill runtime server and runs in a per-runtime Pi home, agent directory, and session store instead of Main's. Specialists see only their exact Skill scope. The projection root permits only `.claude/skills`, preventing project settings, hooks, agents, commands, or `CLAUDE.md` from entering through this mount. OpenCode and Codex continue to project primary-session content into `<configRoot>/opencode/config/opencode/skills/os-<catalog-id>`, `<configRoot>/codex/skills/os-<catalog-id>`, or `<configRoot>/codex-subscription/skills/os-<catalog-id>`; for those backends the internal `os-<catalog-id>` directory remains a projection identity, not the user package name. Projections are normalized and made read-only while preserving executable bits; the Personal/Imported source package remains authoritative. Claude revisions are immutable snapshots so a running session never observes a half-updated Skill tree. The single-instance desktop runtime retains every revision published by its current process for active-session safety, then removes those rebuildable revisions on the next process's first provision.
- Notebook processes receive built-in read-only access to existing application-managed Skill projections: `<configRoot>/codex/skills`, `codex-subscription/skills`, `opencode/config/opencode/skills`, `runtime-support/agent-skills/claude`, and `codebuddy/skill-runtime/.claude/skills`. This directory policy makes supporting references, scripts, and assets readable without a folder grant; it does not filter files by the current Agent's Skill discovery scope. Provider credentials and private profile directories are outside the built-in grant. Missing projections are skipped, and symlinked/junction projection paths are not promoted into grants. Protected execution retains explicit write denials even under a broader writable folder grant; Windows standard mode retains its existing OS-permission behavior. Existing processes receive the policy when restarted; no permission records, migration, or new persisted state are introduced.
- Specialist switching follows the provider's identity boundary. Claude replaces its provider Session because Specialist identity and Skill metadata are Session-level, then the renderer replays the bounded visible conversation history on the next turn. Codex and OpenCode retain their provider Session and do not replay history; every Specialist turn declares the current identity and exact scope as superseding all earlier Specialist identities and scopes, while every Main turn carries a compact declaration that revokes any earlier Specialist identity and Specialist-only Skill or Connector scope. If a switch wins while compatible resume is in flight, these turn-prefix routes re-resolve the latest binding locally and publish the already-resumed provider Session without a second resume, disposal, or replay.
- Names beginning with `os-` or `mcp-`, names matching a bundled Featured/Internal Skill, Specialist sidecar IDs colliding with a bundled ID, and duplicate user sidecar IDs are logged and excluded so app-owned packages and user identities stay authoritative. Unsafe sidecar IDs are ignored. Existing newest-wins behavior remains for out-of-band Personal/Imported name duplicates; normal create/import flows prevent those collisions.
- The Skills header shows Installed count, Browse Marketplace and Add skill. Source, Agent, Tag and search filters share the next wrapping row. Each category owns Select multiple / Done; selection happens in the current catalog, not a separate Manage page.
- "Add skill" is a neutral (not primary) `DropdownMenu` trigger: `h-8 rounded-lg border border-border bg-card px-2.5 text-sm font-medium hover:bg-muted`, with a leading `Plus` and a trailing `ChevronDown` (`opacity-70`). Its items — Write from scratch, Upload a skill, Import from GitHub — use `gap-2.5`, a leading icon, and a stacked label + `text-xs text-muted-foreground` hint.
- Category selection uses native checkboxes and one `ResourceSelectionBar` for selected resources. It offers Add to Specialist and an action menu for unlinking Specialists, stopping Main Agent loading and deleting eligible resources. Hidden-by-filter counts remain visible. The existing assignment and deletion owners retain validation, partial-failure feedback and confirmation; selection does not itself persist access changes.
- Marketplace batch installation uses its own review/progress owner.
- Skills group by source (Featured / Imported / Personal). Each group header is a full-width collapse toggle: `text-sm font-semibold` label with a `ChevronDown` that rotates `-rotate-90` when collapsed, over a `text-xs text-muted-foreground` subtitle.
- Skill row: `flex min-h-14 items-center gap-2 py-2.5`, rows separated by `divide-y divide-border`. The name (`text-sm`) over description is a flex-1 button opening the detail page; the metadata line starts with the agent avatar stack and then Tag badges. Trailing controls are Tag assignment, the source-appropriate action menu, a Manage access popover, and a details affordance. The menu orders Export, Edit, separator, Delete and shows only actions valid for that source/platform; a protected Delete item remains visible as a muted, `aria-disabled` row with a trailing information icon, and its reason appears on hover or keyboard focus instead of expanding the menu. Featured Skills expose no action menu.
- Main Agent and per-Specialist access live in `ResourceAssignmentControls`, shared by list rows and `ResourceAvailability` on detail pages. Use its existing toggles and guarded mutation owner.
- Skill detail page: header row pairs a `size-6` scroll icon (`ScrollText`, `text-primary`) + `text-base font-semibold` name + a rounded source badge (`bg-muted text-xs text-muted-foreground`, e.g. Featured), with a `text-xs text-muted-foreground` "Updated N days ago" line and a `[text-wrap:pretty]` description below. An **Availability** section owns the shared Manage access popover and linked actual-user stack. A **Files** section (`border-t border-border pt-4`) renders the `SKILL.md` body via `AgentMarkdown`; a **Details** section lists frontmatter Author / License / Third-party as stacked `text-xs` label + `text-sm` value rows, shown only when present.
- Editor (create / edit) uses the shared stacked field rhythm for Name, Description, and Content. Content offers a Write / Upload toggle where pasting a `SKILL.md` auto-fills the frontmatter. The optional References dropzone, which writes into the skill's `references/`, lives under **Advanced settings** and opens initially when the Skill already has reference files.
- Import from GitHub is scan-first. Its labeled input accepts either keywords or a direct `owner/repo`, `owner/repo@ref`, or `github.com` URL, with **Find skills** as the main action. Direct references scan immediately; keywords search public GitHub repositories and render at most ten compact rows (`owner/repo`, optional two-line description, star count, neutral **Scan for skills** action). A selected repository keeps the results visible while its row action shows a spinner and **Scanning…**, then collapses the repository results after a successful scan; a full-size **Show repositories** / **Hide repositories** control restores or collapses them. A divider separates repository matches from Skill candidates. Scanned candidates use per-row checkboxes with **Select all** and **Invert selection** in a dedicated selection toolbar; already-imported skills (matched by exact source URL or by the same folder name) show a muted `Imported` pill and are not pre-selected. The neutral batch action shows its own spinner and **Importing…** while importing instead of a page-level loading message, and otherwise reads "Import selected (N)" (`border border-border bg-card hover:bg-muted`), never primary green. Empty searches keep the input as the recovery path; GitHub failures use the shared inline `ErrorNotice`.
- The import header exposes a neutral **Manage GitHub credential** action that navigates to the centralized **Credentials > GitHub** detail page instead of duplicating secret input inside the import workflow. That detail page owns token inspection, verification, replacement, and explicit removal. Main verifies a candidate against GitHub before replacing the existing credential and stores a reference protected by the selected Settings credential backend plus a masked hint (OS encryption by default). Search, scan, lazy preview, Settings import, and conversation-requested import all reuse the same authenticated request seam; the token is attached only to exact trusted GitHub API/raw-content hosts. Missing or undecryptable credentials fall back to anonymous requests without exposing plaintext to the renderer, and rate-limit errors direct the user to the credential-management entry point.
- A conversation-requested GitHub import uses the same preview-first semantics in an application modal: the app scans the resolved repo URL, pins candidates to the resolved commit so preview and import share one immutable snapshot, lists every discovered Skill, pre-selects candidates that are not already imported, loads a candidate's full preview only when requested, and writes only the user's confirmed selection. The agent never installs GitHub content directly into its own runtime Skill directory.
- Upload is a full-page dropzone (`Drag and drop or click to upload`) accepting a `.md` file or a `.zip` / `.skill` bundle, with a centered "Write from scratch instead" fallback. A dropped file is **parsed first, not imported**: on success it advances to a "Confirm import" page (parsed name, description, and — for a bundle — the file list), with a neutral **Import** button and a **Choose a different file** escape. Nothing is written until Import is confirmed.
- Duplicate detection on the confirm page uses two signals: an **exact re-upload** (the bundle's sha256 content signature already matches an import) and a **same-name skill** already in the catalog (any source; also covers `.md` uploads). Either one shows an "Already uploaded" pill on the name and an `Info`-icon reminder below the button row (`text-xs text-muted-foreground`) — "…already imported — re-importing is a no-op." for an exact match, or `A skill named "X" already exists.` for a name match. The reminder never blocks import.
- When a file fails to parse into a valid Skill, show a shared inline `ErrorNotice` directly under the dropzone. Keep the selection and retry/reselect actions available; use the neutral surface and semantic warning icon.
- Export is the first item in a non-built-in Skill's row action menu and immediately opens the native Save As dialog. Only one Skill export may run at a time; every row action menu stays disabled until that Save As operation settles. The portable ZIP contains the Skill's `SKILL.md` and ordinary supporting files, excludes Open-Science provenance/ownership metadata, and can be uploaded again through the standard Skill import flow. Cancellation is silent, a successful save shows a short status, and failures use the shared inline `ErrorNotice`.
- Stray file drops are neutralized app-wide: the renderer entry prevents the default `dragover` / `drop` so a file released outside a dropzone can never navigate the window to `file://…`.

#### Connectors panel

- The Connector catalog shows Installed count and Add connector, followed by group, Agent, Tag and search filters. Category selection remains in the list through the shared resource selection controls.
- Featured, Directory and Custom Connector categories use shared resource selection, assignment and deletion review. Main Agent and Specialist access remain independently controlled.
- Bulk deletion previews custom Connector configurations only. Bundled Connectors and Connectors used by Specialists are protected. Usage must load successfully from a healthy catalog before preview and is refreshed again before confirmation executes; newly referenced targets are kept. Deletion reuses the existing cleanup workflow and journal, retains shared credentials, and reports failed targets. The preview never expands the set the user reviewed.

- Native web reading in OpenCode and Claude Code offers **Once** and **This conversation**. The
  conversation grant includes its delegated children and permits reading across websites; show
  that scope in the approval card body before the user approves. Keep the provider response
  one-shot so application-owned revocation remains effective. This capability does not grant
  shell execution, web search, or arbitrary MCP access, and does not change Auto editing.
- Native text web search in Claude Code offers **Once** and **This conversation**, separately from
  web reading. The card explains that conversation approval covers searches by this conversation
  and its subagents. Verified pending searches and later searches reuse that approval, while every
  provider receives its own one-shot response. Search grants use `builtin:web_search`, remain
  revocable through existing permissions, and never expand existing `builtin:web_fetch` grants.
  OpenCode's generic `other` search events and Codex Responses/Bridge lack this native identity
  contract and retain their existing permission behavior. Search is not a default global grant.
- Remembered permission rows identify Connector tools by the current Connector display name,
  public server ID, and exact tool name. The name opens the existing Connector Settings route in
  active, policy-covered, and blocked states. Revoke accessible names also include the scope.
- Command-group grants may retain a reviewed `approvalSummary` for an exact known prefix. It is
  display metadata and never participates in authorization. Raw commands, paths, arguments, and
  qualifier digests remain outside the permission-list IPC projection. Historical and unsupported
  groups explicitly show that command details are unavailable, with creation time when present;
  they are not silently backfilled, revoked, or reapproved.
- Permission scope prefixes, qualifier categories, policy explanations, tooltips, and accessible
  names are localized in the renderer; Connector/tool identities and user-authored names remain
  literal. The Restore defaults button derives its completed appearance from the latest missing
  count. Permission revoke resolves slow metadata before committing so response construction does
  not spend the Registry-owned Undo window; an unavailable Undo reports that no restore occurred.

- Local MCP arguments use one multiline text field. Editing replaces the argument list with one element per line, preserving spaces and blank lines; an empty field clears the list. Until the field is edited, preserve the original array, including empty values and embedded line breaks. Explain the replacement semantics when saved arguments contain embedded line breaks. Omitted arguments retain the stored array while the transport stays on stdio, including redacted historical values; credential availability restrictions remain in force. Template import/export preserves literal arrays, and the command preview quotes each element to show its boundary.
- Tool permission controls in a bundled Connector detail remain disabled until the current tool permission save settles. Failed saves restore interactivity and retain the existing inline error feedback.
- Credentials distinguish a pending list read, a failed read, an empty result and a deleted entry. Failed reads retain saved rows and use the shared ErrorNotice with Retry. All credential reads, mutation snapshots and compensating refreshes use one renderer coordinator; overlapping mutations finish with a fresh authoritative list.
- Linux headless instances may explicitly select `--credential-store=file` at startup. Settings-managed secrets then use reversible `file:v1:` refs in the existing private, atomically written JSON documents; this is unencrypted storage. Default OS storage and Compute protection remain unchanged. Provider/credential forms and environment checks show the effective protection honestly. The choice is not persisted, existing encrypted refs are not automatically migrated, and file refs require explicit file mode on subsequent starts. See `packages/open-science/CLI.md` for scope and restart behavior.
- Existing pre-registered OAuth credentials expose a write-only replacement client-secret field. Replacement preserves the credential ID, Connector bindings and valid login state, uses the selected Settings credential backend and retires affected clients before refreshing consumers. An unreadable client secret requires replacement before sign-in; unreadable login state requires sign-in. These recovery hints are derived, with no persisted status or schema change.
- Credential creation acknowledges its saved ID even when the subsequent list projection fails. The editor remains on that saved identity and shows a retryable list error; Retry never creates another record. The creation result may omit its full list, which must not be treated as an empty or complete one-row snapshot.
- A saved shared-credential change whose runtime refresh fails reports the completed save explicitly. Connector retries finish the affected in-memory security generation only after client reset and current-configuration validation; this adds no durable recovery state.

- Skills and Connectors use the catalog header/filter and category selection layouts above. Contact email is configured in Credentials / Literature services.
- Bundled and custom rows retain the leading generic Connector glyph. The name and description open detail for bundled Connectors and edit for custom Connectors; the metadata line begins with Connector-specific status when present, then the shared actual-user avatar stack and Tag badges.
- Trailing controls retain Connector-specific retry, configure, and sign-in actions, followed by Tag assignment, the custom Connector action menu and shared Manage access popover. The custom menu orders Export, Edit, separator, Remove; removal continues to use the Specialist impact check and confirmation dialog.
- Creating a custom OAuth Connector saves its configuration first, then immediately starts browser authorization in a cancellable dialog. Cancelling or failing authorization keeps the saved Connector disabled so the user can retry from the same dialog or finish later. Existing Connector rows reuse this dialog for sign-in rather than presenting a separate inline waiting state.
- When a runtime refresh shows that a previously authenticated OAuth Connector has lost its tokens, the app raises one transient global notice with a shortcut back to Settings. The Connector row remains the persistent source of truth and continues to show that sign-in is required. This notice is session-local UI state: it adds no persisted status field, migration, or shared enum value.

## Recoverable operations

- Connector, Compute, Skill, Provider, Network, Memory category, Tag, service credential, and device
  credential drafts participate in the shared Settings leave guard, including section changes,
  history navigation and closing Settings. Successful saves clear dirty/busy state before navigation;
  failed submissions retain editable input. Asynchronous completions from a closed or replaced editor
  cannot navigate the current editor. Invalid SSH ports remain visible when advanced settings are
  collapsed. Loading SSH aliases, failing to load them and finding no aliases have distinct
  presentations with retry on failure.
- Notification bulk-read and storage migration cancellation display pending and failure feedback.
  Cancellation requests do not claim completion before the owning operation acknowledges it.
- Desktop artifact downloads show processed-file progress and allow cancellation. Keep selections
  stable while saving, wait for the actual terminal result and offer retry after cancellation errors.
  A cancelled session batch retains successfully published files and selects only unfinished files
  for retry; a cancelled project archive leaves the previous destination intact.
- Notebook action errors remain visible regardless of the selected sidebar tab. Restarting R
  requires confirmation that variables and loaded packages will be lost while saved files and
  conversation history remain.
- Literature import lets users exclude individual records. Selection changes recompute identity
  matches against the selected set; pending or failed previews disable import and failures offer
  retry. Excluded rows retain their diagnostics. Commit revalidates the selected records through
  the existing transactional identity owner.
- Empty global search results link to Archived settings, where archived projects and conversations
  can be filtered by title or project. Onboarding explains why a tested model connection is needed
  before setup can finish.

## Error notices

Web initial open and refresh reuse the desktop particle Logo throughout the HTML bootstrap,
settings/session loading, and initial event connection. Keep the same centered layout on an opaque
background until ready; do not expose the unfinished homepage. Reuse the existing animation timeline
across those stages. Desktop startup, database checks, and onboarding retain their existing behavior.
After the page has reached `live`, network interruptions instead pause interaction with a translucent
spinner/status overlay, preserving the visible page context and drafts. Show the detailed recovery dialog only
after five continuous seconds without reaching `live`; transitions between connecting,
reconnecting, and replaying do not restart that wait. Explicit authorization or resynchronization
failures show their recovery dialog immediately. Reaching `live` removes recovery content
immediately, including any closing animation, so normal refreshes never flash a reload error.
Retain draft preservation, preview leave confirmation, modal focus containment, and the App Shell
shortcut gate. This presentation uses a transient timer and a page-local record of having reached `live`; it adds no connection enum or
persisted state.

See the [page-by-page surface decisions](error-surfaces.md) for placement, lifetime, modal layout,
intentional exceptions and validation. Cross-panel Settings write failures use a dismissible shared
notice above the scroll area. Global action feedback uses the top-center stack; background Notebook and recovery notices share the bottom-right stack.
Local-file failures and Literature undo stay inside their owning content region.

Restrict only the feature or region made unavailable by a failure; use application-wide blocking only
when the application cannot operate safely. All floating background errors offer dismissal without
clearing their underlying failure or safety gates. Keep recovery available in the owning surface:
Session-load failures in Settings / Archived, size limits beside the affected conversation composer,
and Notebook status/setup failures in Settings / Runtimes. Environment diagnostics start collapsed,
outside the live summary; Retry shows pending feedback and never disables Close.

Settings region warnings and operation failures, including preference saves, app-icon previews, logs, credentials, connection tests and storage scans, use the shared Notice surface. Keep retry, dismiss and diagnostics inside the owning notice when present, and keep the language rollback explanation available to screen readers. Input-linked validation stays beside its input using fieldErrorClassName (12px text, 20px line height, destructive text color and safe word wrapping), preserving ids and aria-describedby. Do not ellipsize embedded messages. Dense resource-row status labels, validation counters and destructive actions retain their existing compact presentation.

Use the shared `ErrorNotice` for error summaries. The default is a compact inline surface across
Settings, workspace previews, conversations, and Literature: a neutral `bg-card` surface with a
`border-border` outline, a small semantically colored status icon, 16px padding, and 14px copy.
Place a single recovery action at the trailing edge, wrapping below the copy in narrow containers.
Place multiple ordinary recovery actions at the upper trailing edge beside the summary, secondary
before primary in visual and keyboard order. Wrap below when space is limited. Keep described
choices in their existing content grid.
Keep inline actions low emphasis so they do not compete with the page's primary task. Omit the
flask and avoid a second border or background in wrappers. All copy and identifiers wrap.

Conflicts can include owner-provided content and two described choices below the summary. Tag
editors show the latest saved name, icon, and color without replacing the draft. Continue editing
only acknowledges that version; a separate Save submits the draft. Loading the latest version
replaces the draft. Each action's consequence is connected with `aria-describedby`.

Callers translate all copy. Inline technical codes use a native, initially closed diagnostic
disclosure with a caller-provided label; recovery actions remain available outside it. When using
`role`, ErrorNotice announces only its summary, leaving diagnostics outside the live region.
Preserve semantic tones, loading/disabled behavior, and visible keyboard focus.

Only app startup blockers (database startup and initial settings loading) opt into `fullPage`:
center the decorative flask (`size-18`) above a bounded `max-w-md` column, with larger status icons,
16px headings, and trailing actions. This single presentation option replaces independent brand
visibility and compactness switches; it does not introduce application state or persisted data.

Provenance diagnostics share the summary's width below a divider. A disclosure button exposes its
expanded state and controls the diagnostic region; the copy action belongs in that region's header
and appears only while expanded. Keep diagnostics selectable, keyboard-scrollable, and bounded in
height. Report copy success inline and copy failures next to the diagnostic text. The error summary's
alert region excludes the diagnostic payload so opening it does not announce the entire JSON blob.

### ErrorNotice API

`src/renderer/src/components/error-notice.tsx` is the generic error facade over `Notice`. Optional
presentation props are `fullPage`, `inline`, `role`, `level`, `content`, `children`,
`diagnosticsLabel`, and `dismissButton`. Levels are `info`, `success`, `warning`, and `error`; an
explicit level overrides the legacy tone. Other sections render only when provided:

- `icon` + `tone` — `teal` (update the app), `amber` (transient / retryable), `red` (data or
  installation integrity). Tones resolve to the `status-info` / `status-warning` /
  `status-failure` token families registered in `main.css`; do not reintroduce inline
  `oklch()`/hex values.
- `title`, `description`, `errorCode`
- `help` — `{ whyLabel, why, howLabel, how }`
- `issueLink` — `{ label, tooltip, onClick }`
- `secondaryButton` / `primaryButton` — `{ label, onClick, disabled?, loading? }`; `loading` shows
  a spinner and disables the button.

The component holds no user-visible copy of its own. Consumers include `DatabaseStartupGate`,
Settings, previews, and conversation recovery.

### Startup issue drafts

`src/renderer/src/lib/startup-issue.ts` provides:

- `buildStartupIssueUrl(error, diagnostics?)` — GitHub `issues/new` URL with a prefilled title and
  body (What happened / Environment / Steps to reproduce / Error stack). Oversized stacks are
  trimmed by binary search against the real percent-encoded URL length (~7800-char budget).
- `StartupIssueDialog` owns the editable diagnostics preview and exact-payload consent. Keep the
  external GitHub link disabled until the user has reviewed the current URL; editing diagnostics
  invalidates prior consent.

## Clickable Area Guidelines

| Area              | Clickable part                                       | shadcn pattern                                                                           |
| ----------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Home              | Account menu                                         | `Button ghost icon` + `DropdownMenu`                                                     |
| Home              | Main create button                                   | `Button default` or `Button outline size=sm`                                             |
| Home              | List row                                             | `button` / `Link` + `hover:bg-accent`                                                    |
| Home              | Row actions                                          | `Button ghost icon` + opacity reveal                                                     |
| Dialog            | Close                                                | `DialogClose` or `Button ghost icon`                                                     |
| Dialog            | Cancel / confirm                                     | `DialogFooter` + `Button secondary/default`                                              |
| Settings          | Left navigation                                      | `Button ghost` or `TabsTrigger`; active uses `bg-muted`                                  |
| Settings          | Back / forward                                       | `size-7` icon `button` (`ArrowLeft` / `ArrowRight`), `disabled:opacity-40`               |
| Settings          | Breadcrumb root                                      | Text `button` (`text-muted-foreground hover:text-foreground`)                            |
| Settings          | Usage panel                                          | Left navigation `Button ghost` with `ChartNoAxesCombined`; active uses `bg-muted`        |
| Settings          | Maximize / restore                                   | `size-7` icon `button` (`Maximize2` / `Minimize2`)                                       |
| Settings          | Close                                                | `size-7` icon `button` (`X`)                                                             |
| Settings          | Select field                                         | `Select`                                                                                 |
| Skills            | Add skill                                            | Neutral `DropdownMenu` trigger (`border border-border bg-card`) + `Plus` / `ChevronDown` |
| Skills            | Select multiple / Manage access                      | Category selection, native row checkboxes and shared assignment popovers                 |
| Skills            | Delete selected                                      | Neutral delete entry + explicit destructive confirmation in the inline batch review      |
| Skills            | Group header                                         | Full-width collapse `button` + rotating `ChevronDown`                                    |
| Skills            | Skill row                                            | Flex-1 `button` → detail; hover reveals no extra chrome                                  |
| Skills            | Agent usage                                          | Overlapping avatar stack + exact `+N` + scrollable non-modal `Popover`                   |
| Skills            | Export / edit / delete                               | One `DropdownMenu`; destructive item follows a separator                                 |
| Skills            | Enable toggle                                        | Shared assignment popover toggles                                                        |
| Skills            | Import selected                                      | Neutral `button` (`border border-border bg-card`), not primary                           |
| Connectors        | Add connector                                        | Final neutral `Button outline` in the header action row                                  |
| Connectors        | Connector row                                        | Leading Connector glyph + flex-1 name/description `button` → detail/edit                 |
| Connectors        | Agent usage                                          | Shared overlapping avatar stack + scrollable non-modal `Popover`                         |
| Connectors        | Export / edit / remove                               | One `DropdownMenu`; destructive item follows a separator                                 |
| Connectors        | Enable toggle                                        | Shared resource assignment access popover                                                |
| Sidebar           | Back / collapse                                      | Workspace navigation + `Button ghost icon`                                               |
| Sidebar           | Navigation row                                       | Workspace navigation button                                                              |
| Workspace sidebar | New conversation                                     | `button` + `hover:bg-bg-300 cursor-pointer`                                              |
| Workspace sidebar | Session row                                          | Nested `button`; wrapper owns hover/active only                                          |
| Workspace sidebar | Session actions                                      | Icon `button` + opacity reveal + `DropdownMenu`                                          |
| Workspace sidebar | Settings                                             | Icon `button` + `hover:bg-bg-300 cursor-pointer`                                         |
| Activity stream   | Tool row                                             | `Button ghost`-style row, hover `bg-foreground/[0.04]`                                   |
| Activity stream   | Link / reference                                     | `text-primary hover:underline`                                                           |
| Activity stream   | Output card                                          | `Card` or button card                                                                    |
| Composer          | Add / options / send                                 | `Button ghost icon`                                                                      |
| Composer          | Text field                                           | `Textarea` or contenteditable shell, preserving shadcn focus ring                        |
| Session menu      | Pin / rename / Artifact download / notebook / delete | `DropdownMenu.Item`; destructive delete uses `text-danger-000`                           |
| Workspace dialogs | Rename / delete / Artifact download                  | Compact dialog chrome; download uses a scrollable checklist and persistent footer        |
| Viewer            | Tab                                                  | `TabsTrigger`                                                                            |
| Viewer            | More / fullscreen / download / close                 | `Button ghost icon` + `Tooltip`                                                          |
| File library      | Search                                               | `Input` / `CommandInput`                                                                 |
| File library      | Grid/list switch                                     | `ToggleGroup type="single"`; hover `bg-muted`, selected `bg-bg-400`                      |
| File library      | File card / file row                                 | `Card` / button row + neutral hover `bg-bg-100` / `bg-bg-200`                            |

## Windows application menu row

Windows desktop main windows place File, Edit, View and Help next to the Open-Science brand in a
36px title-bar row. Electron `titleBarOverlay` retains native caption controls, window resizing and
system window behavior. Reserve those controls with the `titlebar-area-*` CSS environment variables;
only the menu buttons use `app-region: no-drag`, leaving the rest of the row draggable. Native popups
preserve the editing target and use the existing command owners for settings, search, interface scale,
close and quit. Alt/F10 focus the menu row; arrows move between menus and open them; Escape returns
focus to the previous control. Scale and theme changes synchronize the native overlay from the existing
renderer preferences and color tokens. Account for the row in full-height application layouts.
Native fullscreen hides the row and removes its layout offset; leaving fullscreen restores both.
Fullscreen state comes from the native window, including a fresh snapshot after renderer reload;
Alt/F10 menu entry is inactive while the row is hidden. This state is not persisted.
macOS and Linux keep their existing native window/menu presentation, and Web clients add no desktop row.

## Language Guidelines

- Product naming is consistently `Open-Science` in visible app surfaces such as window titles, sidebars, app menus, about information, and help entry points.
- Do not include sample project names, sample research topics, dataset names, personal email addresses, organization IDs, or concrete model product names in reusable UI specifications or base components.
- Support and diagnostics copy should use generic wording, such as "Contact Open-Science support", "Download diagnostic logs", and "Share diagnostic ID".
- Settings for model, font, licensing, theme, and related preferences should use functional names and should not bind explanatory copy to a specific vendor brand.
- Reasoning or response explanations should use neutral wording, such as "the time the system spends preparing a response", and should avoid personified or brand-specific language.
- Technical terms such as shadcn, Radix, Tailwind, token, class, hover, focus, and active may remain in English. User-facing interface copy should use a consistent language style within the same page.
- Every icon-only action must have a localizable accessible name and a shared `Tooltip`; do not rely on the icon alone to communicate meaning. A conventional Close control in a dialog or sheet header may omit the tooltip when it has a translated accessible name, visible close glyph, and the overlay retains Escape dismissal and focus return. This narrow exception avoids a redundant overlay over modal chrome; it does not exempt toolbar, preview, tab, toast or content actions. Controls with persistent visible text, native form controls and noninteractive decorative icons do not require a redundant tooltip. Native-disabled transient busy controls cannot expose a hover tooltip; use the disabled-state guidance above when a standing reason needs explanation.

### Hover content and numeric stability

- Usage's **Daily token usage** chart owns one continuous inspection tooltip. Full-height date columns, including zero days and gaps, select immediately with matching values and highlight; bar geometry stays fixed. Pointer-driven tooltip movement alone eases over 120ms, without replaying entry scaling. First opening, keyboard/touch selection and reduced motion position immediately. The surface stays readable while hovered, supports Escape and outside dismissal, fits the viewport, and closes on scroll, resize or panel exit. This chart-only moving information preview does not change ordinary Tooltip timing or the heatmap.
- Mount one TooltipProvider per coherent toolbar, list, or action group. Ordinary button hints inherit the shared 200ms delay; subsequent hints within a 300ms skip window open immediately. Do not add local timing overrides for ordinary controls. Do not mount a new provider for every adjacent icon. Reusable Home header controls opt out of their standalone provider so the whole row shares hover intent, including the GitHub badge, message bell, network status and update action. Explicit `200ms` values match the default but should be removed from ordinary call sites in favor of the shared group provider. Local `0ms`, `150ms` or `300ms` delays on ordinary controls are not justified by their current presence. The documented 300ms Session/CSL preview browsing behavior and immediate chart inspection have separate interaction owners. The truncated Plan summary may retain its 1200ms explanatory preview delay: it expands readable content rather than labeling an action. Other exceptions require a documented content-preview purpose and preserved keyboard behavior; tests may use zero delay to exercise behavior deterministically.
- Text hints remain hoverable, dismissible with Escape, and bounded by the viewport. Long content gets internal scrolling. Preserve primary reference, attachment, and run-jump clicks.
- CSL examples use a focusable preview button and a non-modal Popover: hover/focus discovers, click/tap pins, Escape/outside interaction dismisses, and internal scrolling preserves the panel. Show the complete style title, lazy-load and deduplicate per style, retain cached examples, and offer Retry after failure. The formatter's plain-text contract and content-addressed style identities stay unchanged.
- Root canvas, body, and application root share the current theme background so exposed scrolling regions remain continuous; document canvases retain their own surface.
- Use tabular digits for comparable numeric columns and changing counts/durations. Right-align numeric columns by default; parsed PDF table previews use the uniform start alignment specified above. Reserve a minimum duration width where appropriate; retain existing formats and units.

## File version comparisons

Version comparisons retain the first and last three lines of each unchanged run and show explicit
omitted line ranges. Omitted rows contain range metadata, never synthetic source text. All changed
lines remain subject to the existing Worker time, memory, concurrency and output limits; exceeding
the output budget is an explicit failure, never a successful truncated result. Markdown with omitted
sections is shown as source excerpts because the missing text may contain fences or reference definitions.
Complete files remain available through version previews and per-version downloads; this surface does
not expand omitted ranges in place.

Comparison failures use compact `ErrorNotice` with controlled translated explanations. Concurrency,
timeout and temporarily unavailable storage offer a direct manual retry through fresh inspection;
capacity failures explain the limit and return to version preview. Raw internal errors are not displayed.
Visible CR/LF/CRLF labels and trailing-newline/BOM summaries clarify format changes without changing raw
segments. BOM flags and omitted ranges are transient comparison metadata, not persisted version fields.

### Shared source diff viewer

Use `components/diff-viewer.tsx` for a single file's unified patch. Pass `name`, `patch`, and a
translated `unavailable` explanation; optional `language` overrides the filename extension and
`defaultOpen` controls initial disclosure. The caller owns requests, loading, errors and mutations.
The viewer uses a single line-number gutter (old for deletions, new otherwise), a diagonally hatched red deletion
rail and solid green addition rail, existing light/dark diff tokens, and
optional lazy syntax highlighting. Unknown languages and highlighting failures retain source text.
Malformed or oversized patches fall back to selectable raw text; absent patches show the caller's
explanation. Muted separators count omitted unchanged lines before and between hunks; they have no expansion
control because the patch does not contain those lines. Do not infer a trailing omission count. Horizontal scrolling stays inside the viewer. Semantic Markdown version comparison
continues to use its existing specialized presentation.

### Skill editor leave protection

Settings owns navigation requests; the mounted Skill editor reports only transient dirty/busy
state. Back, Forward, breadcrumbs, panel selection, search, external route intents, Cancel, Close
and the close-active-pane shortcut consult that state before unmounting the editor. Host-driven
session navigation also calls the Settings handle’s `requestLeave` before changing the workspace
or closing Settings. A dirty draft
requires **Keep editing** or **Discard changes**. An in-flight save/import must settle before
discard becomes available; dismissal does not cancel or roll back a write. A successful Create/Save
returns to the Skills list without a discard prompt, while a failed or conflicting write retains the
draft. Search clears its query and highlights the destination only after navigation is accepted.
This protection does not add cross-restart autosave, a persisted draft format or a domain enum.

### New conversation start

- Group the heading, research starters and composer in one bounded start surface without a separate logo. Keep it visible while editing or staging files; place package import below as a secondary action.
- Research starters use a native horizontal rail with circular arrows over faded edges, without reserving side columns. Hide each arrow at its boundary; a keyboard-focused arrow remains visible and aria-disabled until focus leaves. Use scroll padding to reveal focused items clear of the overlays. They prepare or append an editable prompt, never submit it. Preserve references, attachments and Reading context.
- The first user message creates the active conversation and docks the same mounted editor at the bottom. Animate its position with a 200ms transform only; reduced motion docks immediately. Existing conversations remain docked. File staging and failed validation do not change the layout.

### File intake areas

- Use `FileDropZone` for inline file selection and file drops. It composes `useFileDropZone`, `FileDropOverlay`, and the shared Button; callers own file validation, destinations, and persistence.
- Keep a compact picker/drop strip visible above existing attachments. Highlight the owning region during file drags without shifting layout. Use explicit action copy to distinguish importing references from attaching PDFs to one reference.
- File drops must not bubble into another intake region or navigate the browser. Portaled content, covered surfaces, and busy operations must not start an underlying import.
- Selecting files and dropping files use the same admission rules. Reject folders and unsupported combinations explicitly; never silently take only the first file. Keep successful attachments when another file fails, name the failure, and stop remaining files when a batch is cancelled.
