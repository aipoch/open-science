# Open-Science — Agent Notes

Repository-wide rules every change must follow. Each rule names its owner document; read that
document before changing the area it covers.

## Where to look

| Need                                                      | Owner document                                                                         |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Commands, worktrees, approval boundaries, per-area checks | [Coding-agent navigation](docs/development-quick-reference.md#coding-agent-navigation) |
| Test selection, Test Impact Set, module registration      | [Testing](docs/testing.md)                                                             |
| Renderer components, tokens, interaction rules            | [Design specification](docs/design.md)                                                 |
| Error and warning placement, lifetime, modal contract     | [Error surfaces](docs/error-surfaces.md)                                               |
| Locale catalogs, plurals, contexts, terminology, guard    | [Localization glossary](docs/i18n-glossary.md)                                         |
| Database schema changes                                   | [Database schema changes](docs/development-quick-reference.md#database-schema-changes) |
| Commit and PR conventions                                 | [Commit messages](CONTRIBUTING.md#commit-messages)                                     |

## CLI/MCP contract

For every new or changed business capability, decide external-agent exposure before coding.

When exposed, register it in the `packages/open-science` Agent capability registry with a stable
`snake_case` name, the correct group (`discovery`, `setup`, `research`, `delivery`, or
`literature`), a strict input schema, description, MCP annotations, exposure flags, and a handler
that reuses the existing Open-Science client or service.

Add unit and real stdio MCP integration tests. Verify correct group isolation. When a first-class CLI
command is required, update its parsing, help, dispatch, and tests. Record the capability name,
MCP group, CLI entrypoint, and validation commands in the PR.

For Desktop-only or internal capabilities, record the CLI/MCP boundary and rationale in the PR.

## User-visible strings

Details: [Localization glossary](docs/i18n-glossary.md).

- Every user-visible renderer string goes through `t()` or `<Trans>` and needs an entry in all eight
  locales under `src/shared/i18n/locales/`: de, es, fr, ja, ko, ru, zh-Hans, zh-Hant. There is no
  English catalog.
- The key is the **English source text verbatim**, never a semantic path. Editing English copy
  changes the key; rename the catalog entries in the same commit.
- Translate each locale independently from the English key. zh-Hant is not a character conversion
  of zh-Hans.
- Follow the glossary's binding terminology and keep technical identifiers unchanged.
- Before committing, run `npx vitest run src/renderer/src/i18n/resources.test.ts`; the same guard
  runs in `npm test` and fails the PR on any violation.

## Error surfaces

Compose `src/renderer/src/components/error-notice.tsx` for new error surfaces instead of rolling
your own layout. The caller translates all copy; the component holds none. Choose placement and
lifetime by the failure's actual scope per [Error surfaces](docs/error-surfaces.md); see the
[ErrorNotice API](docs/design.md#errornotice-api) for props and tones.

## Shared renderer controls

- **Split buttons:** for a primary action with a separate dropdown arrow, reuse
  `src/renderer/src/components/ui/split-button.tsx`. Keep options, permissions and effects in the
  caller. See [SplitButton](docs/design.md#splitbutton).
- **Context menus:** integrate through `src/renderer/src/components/action-menu/`; do not build a
  surface-specific Radix menu. Iframe preview changes need a real Playwright right-click at non-100%
  Electron zoom. See [Shared context menus](docs/design.md#shared-context-menus).
- **Tooltip on a menu or dialog trigger:** guard `TooltipTrigger`'s `onFocus` with a
  `:focus-visible` check, or the tooltip reopens when the menu closes. See
  [Tooltip on menu and dialog triggers](docs/design.md#tooltip-on-menu-and-dialog-triggers).
