# Agent Context registry

Use [the shared Agent Context directory](../../shared/agent-context) for model-facing text owned by
Open-Science. Text modules export constants and render functions without imports from application
modules or Node. Keep conditions, formatting, escaping, and path construction at the caller.

The main-process [registry](registry.ts) records the delivery of text already in the shared
directory. This directory owns the registry, its checks, and this contribution guide. Application
code assembles provider requests through its existing owners.

| Required field | Meaning                                                   |
| -------------- | --------------------------------------------------------- |
| `id`           | Stable identifier for the segment                         |
| `slot`         | Provider request channel or channels                      |
| `lifetime`     | How long the content remains valid                        |
| `source`       | Origin of the information                                 |
| `mode`         | Whether the application pushes it or the Agent fetches it |
| `when`         | One sentence describing its inclusion and delivery        |
| `content`      | The shared text constant or render function               |

Record the channels after framework adaptation. Session instructions can reach the model through
native instruction fields or a prefix in the outgoing message, depending on the framework. Record
`tools` as well when the same text is part of a tool definition.

Record source locations for future moves in the local inventory. Specialist prompts, Project Agent
Context, Skill bodies, and connector catalogs supply their own data. The registry can track the
application-supplied text that wraps that data.

During centralization, preserve the exact text, sequence, and inclusion conditions. Update callers
to import the relocated exports directly. Record known duplication and proposed changes in the local
Agent Context issue list. When a caller parses a tag, share the tag identifier with its writer.

Run `npx vitest run src/main/agent-context/registry.test.ts` to verify the registry and check added
tagged source lines against the merge base. The PR gate supplies `BASE_SHA` and `HEAD_SHA` to
compare the PR's own commits, including when GitHub checks out a synthetic merge. Locally the test
defaults to `origin/main` against the working tree and skips the diff check when the checkout has
no merge base with that ref. Set `BASE_SHA` for a specific comparison and stage new files before
running the check locally.

For a move, freeze inputs against the base checkout, record their hash, and use the same cases to
compare exact outputs on the candidate checkout. Report branch coverage and evidence for any
uncovered paths in the PR. Keep verification inputs, generated prompt snapshots, and budgets local.
