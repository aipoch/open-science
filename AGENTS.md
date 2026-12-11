# Open-Science — Agent Notes

Repository-wide rules every change must follow. Each rule names its owner document; read that
document before changing the area it covers.

<a id="shared-renderer-controls"></a>
<a id="error-surfaces"></a>

## Where to look

| Need                                                             | Owner document                                                                         |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Commands, worktrees, approval boundaries, per-area checks        | [Coding-agent navigation](docs/development-quick-reference.md#coding-agent-navigation) |
| Test selection, Test Impact Set, module registration             | [Testing](docs/testing.md)                                                             |
| Before adding or changing renderer UI, choose a shared component | [Component guide](docs/components.md)                                                  |
| Design tokens, visual styles, and interaction rules              | [Design specification](docs/design.md)                                                 |
| Error and warning placement, lifetime, modal contract            | [Error surfaces](docs/error-surfaces.md)                                               |
| Locale catalogs, plurals, contexts, terminology, guard           | [Localization glossary](docs/i18n-glossary.md)                                         |
| Database schema changes                                          | [Database schema changes](docs/development-quick-reference.md#database-schema-changes) |
| Commit and PR conventions                                        | [Commit messages](CONTRIBUTING.md#commit-messages)                                     |

## Git hooks

Install the local hooks once per clone with `npm run hooks:install` (an alias for
`node scripts/install-git-hooks.mjs`, which sets `core.hooksPath` to `.githooks`).

- `commit-msg` rejects any subject that is not `<type>(<scope>): <description>`, per
  [Commit messages](CONTRIBUTING.md#commit-messages).
- `pre-commit` runs the i18n catalog guard when `src/shared/i18n/locales/` files are staged, and
  needs installed dependencies.

A failed hook means the commit is wrong: correct the message or the checked content and commit
again. Do not unset `core.hooksPath` or delete the hook files; reserve `git commit --no-verify` for
the transient commits described in [Commit messages](CONTRIBUTING.md#commit-messages).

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

## User interface

### Components and design

Before adding or changing a user-visible element in the renderer, you must read and follow both
the [component guide](docs/components.md) and the [design specification](docs/design.md).
Use the component guide to choose a shared component and the design specification to apply the
project's tokens, visual styles, and interaction rules.

### User-visible strings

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
